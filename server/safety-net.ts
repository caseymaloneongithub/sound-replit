/**
 * The safety net: an error nobody caught must not stop the server.
 *
 * Node ends the whole process when a promise fails and nothing handles the failure, and
 * Express 4 never looks at what a handler returns. So one `await` outside a try/catch, in
 * a route or in a callback inside one, was enough to take the site down for everybody.
 * Four such places were found and closed on 2026-12-23 (see db-pool.ts); this file is for
 * the next one. It is a net, not a licence: a route still catches its own errors, because
 * only the route knows what to tell the person. Whatever lands here is put in Site Events
 * as a gap to close.
 *
 * Two nets, for the two ways such a failure travels:
 *
 * 1. catchFailedHandlers(): a route's or a middleware's own async function. Express is
 *    made to look at what a handler returns, and a promise that fails goes to the error
 *    handler as if the handler had called next(err). The person gets an answer (500).
 *    Express 5 does this by itself.
 * 2. keepRunningWhenNothingCaught(): everything else that fails in a promise: an async
 *    callback inside a route (the lookup after a failed sign-in was one), a timer's async
 *    function. Nothing there says which request it belonged to, so none can be answered:
 *    the failure is written down and the server carries on. A request that was waiting
 *    on it gets no answer.
 *
 * Not caught, on purpose: an error thrown outside any promise, in a timer's or a stream's
 * plain callback. Node's own advice is that carrying on after one of those is not safe,
 * so the process still stops there and the host starts it again.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { inspect } from "util";
import { recordEvent } from "./ops-events";

type Handler = (...args: any[]) => unknown;
type Layer = { handle: Handler };
type Outcome = "answered" | "cut-short" | "already-answered" | "no-request";

/** The object Express 4 makes for each registered handler, reached through its public API. */
function layerPrototype(): any {
  const probe = express.Router();
  probe.use((_req, _res, next) => next());
  const layer = (probe as unknown as { stack?: object[] }).stack?.[0];
  return layer ? Object.getPrototypeOf(layer) : null;
}

let handlersCaught = false;

/**
 * From here on a handler whose promise fails is answered by the error handler. Returns
 * false, and changes nothing, if this Express does not call handlers the way 4 does.
 */
export function catchFailedHandlers(): boolean {
  if (handlersCaught) return true;
  const proto = layerPrototype();
  if (typeof proto?.handle_request !== "function" || typeof proto?.handle_error !== "function") {
    console.warn("[SAFETY NET] This Express does not call its handlers the way version 4 does, so a failed handler is not caught here. (Version 5 catches it by itself.)");
    return false;
  }
  // Express's own two functions (lib/router/layer.js in 4.21), with one thing added: what
  // the handler returns is looked at.
  proto.handle_request = function handle(this: Layer, req: Request, res: Response, next: NextFunction) {
    const fn = this.handle;
    if (fn.length > 3) return next(); // an error handler: not for a plain request
    try {
      watch(fn(req, res, next), req, res, next);
    } catch (err) {
      next(err);
    }
  };
  proto.handle_error = function handle_error(this: Layer, error: unknown, req: Request, res: Response, next: NextFunction) {
    const fn = this.handle;
    if (fn.length !== 4) return next(error); // not an error handler
    try {
      watch(fn(error, req, res, next), req, res, next);
    } catch (err) {
      next(err);
    }
  };
  handlersCaught = true;
  return true;
}

function watch(returned: unknown, req: Request, res: Response, next: NextFunction): void {
  // Only a real promise, which is what an async function returns. Something that merely
  // has a `then` (a database query not yet run, say) is left alone: asking it would run it.
  if (!(returned instanceof Promise)) return;
  returned.then(undefined, (reason: unknown) => {
    try {
      const error = reason ?? new Error("A handler failed without giving a reason");
      // An answer that has gone out in full is left as it is. Otherwise this is Express's
      // usual road for an error: the error handler answers, and a reply that had already
      // begun is cut short, since nothing can be added to it that would make it right.
      const outcome: Outcome = res.writableEnded ? "already-answered" : res.headersSent ? "cut-short" : "answered";
      note(whereOf(req), error, outcome);
      if (outcome !== "already-answered") next(error);
    } catch (e) {
      console.error("[SAFETY NET] Could not pass on a failed handler's error:", e);
    }
  });
}

let keepingRunning = false;

/**
 * From here on a promise that fails with nothing handling it is written down instead of
 * ending the process. Called once the server is serving, not before: a server that could
 * not start has to stop, so that the host sees it and tries again.
 */
export function keepRunningWhenNothingCaught(): void {
  if (keepingRunning) return;
  keepingRunning = true;
  process.on("unhandledRejection", (reason: unknown) => {
    try {
      note("outside a request's own code", reason ?? new Error("A promise failed without giving a reason"), "no-request");
    } catch (e) {
      console.error("[SAFETY NET] Could not write down a failure nothing caught:", e);
    }
  });
}

/**
 * What was being asked for, with nothing personal in it: the route's pattern when one
 * had matched, else the address with every piece left out that is not a plain word of
 * the kind this site's addresses are made of. Never what follows the question mark.
 */
function whereOf(req: Request): string {
  const pattern = req.route?.path;
  const path = typeof pattern === "string"
    ? `${req.baseUrl ?? ""}${pattern}`
    : (req.originalUrl ?? req.url ?? "")
        .split("?")[0]
        .split("/")
        .map((piece) => (piece === "" || /^[a-z][a-z-]{0,23}$/.test(piece) ? piece : "…"))
        .join("/");
  return `${req.method} ${path}`;
}

const HOUR = 60 * 60 * 1000;
const MOST_PER_HOUR = 10;
let hourBegan = 0;
const saidThisHour = new Set<string>();

function note(where: string, error: unknown, outcome: Outcome): void {
  const text = (error instanceof Error ? error.message : typeof error === "string" ? error : inspect(error, { depth: 1 })).slice(0, 500);
  // Every one goes to the log. One that is being answered is logged in full, a moment
  // later, by the error handler that answers it.
  if (outcome === "answered" || outcome === "cut-short") {
    console.error(`[SAFETY NET] ${where}: an error its own code did not catch. ${outcome === "answered" ? "It is answered with an error" : "Its reply had begun and is cut short"}; the server stays up.`);
  } else {
    console.error(`[SAFETY NET] ${where}: an error nothing caught. The server stays up.`, error);
  }

  // Site Events hears of each one once an hour, and of ten different ones an hour at
  // most: a page that fails on every load must not bury everything else there.
  const now = Date.now();
  if (now - hourBegan > HOUR) {
    hourBegan = now;
    saidThisHour.clear();
  }
  const key = `${where}|${text}`;
  if (saidThisHour.has(key) || saidThisHour.size >= MOST_PER_HOUR) return;
  saidThisHour.add(key);

  const what = {
    "answered": `An error in a request was not handled by its own code (${where}): ${text}. The person was shown an error and the server kept running.`,
    "cut-short": `An error in a request was not handled by its own code (${where}): ${text}. The reply had already begun, so it was cut short; the server kept running.`,
    "already-answered": `An error in a request was not handled by its own code (${where}): ${text}. It came after the answer had gone out; the server kept running.`,
    "no-request": `An error was not handled by any code: ${text}. The server kept running. If a request was waiting on it, that request got no answer.`,
  }[outcome];
  // recordEvent never throws and never rejects.
  void recordEvent({
    severity: "warn",
    kind: "server.uncaught_error",
    message: what,
    detail: {
      where,
      error: text,
      outcome,
      stack: error instanceof Error && error.stack ? error.stack.split("\n").slice(0, 12).join("\n") : null,
    },
  });
}
