import { PAGE_BUILD_HEADER } from "@shared/page-build";

/**
 * What an open page knows about builds (shared/page-build.ts says what a build is and
 * what went wrong without this): the build it runs, the build the server last named, what
 * the person has in hand on it, and how often this tab has reloaded itself.
 * components/layout/stays-current.tsx decides with these.
 *
 * Nothing here imports the query client: the query client reads the server's answers
 * through this file.
 */

/** The script this page was started from. Null in development, where nothing is built. */
export function ownPageBuild(): string | null {
  return document.querySelector('script[type="module"][src^="/assets/"]')?.getAttribute("src") ?? null;
}

/** A value a component can watch with useSyncExternalStore. */
function watched<T>(value: T) {
  const watchers = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      if (next === value) return;
      value = next;
      watchers.forEach((tell) => tell());
    },
    watch(tell: () => void) {
      watchers.add(tell);
      return () => {
        watchers.delete(tell);
      };
    },
  };
}

// ── The build the server is serving ─────────────────────────────────────────────────

/** The build the server last named. Null until it has, and always in development. */
export const servedBuild = watched<string | null>(null);

/** Read the build named on an answer from the API. Called wherever the app reads one. */
export function noteServedBuild(res: Response): void {
  const named = res.headers.get(PAGE_BUILD_HEADER);
  if (named) servedBuild.set(named);
}

// ── What the person has in hand ─────────────────────────────────────────────────────

// The saves the app has sent by hand (apiRequest) that are on their way, and when the last
// save set out. A save is any of those requests that is not a read, and any mutation
// (StaysCurrent tells of those, since some send their request another way).
let savesOut = 0;
let saveBegunAt = 0;

/** A save has set out. */
export function noteSaveBegun(): void {
  saveBegunAt = Date.now();
}

/**
 * Run a request the app sends by hand. A save is counted for as long as it is on its way.
 * `save` is false for a read: the read that brings word of a newer build must not itself
 * hold the page back.
 */
export async function whileOnItsWay<T>(save: boolean, run: () => Promise<T>): Promise<T> {
  if (!save) return run();
  noteSaveBegun();
  savesOut++;
  try {
    return await run();
  } finally {
    savesOut--;
  }
}

/**
 * A field a person writes in. What is in it took typing, and only they know whether it
 * has been saved. A box that is ticked, a choice from a list or a date picked costs one
 * tap to make again, and on these pages those are mostly filters, so they do not count.
 */
function isWritingField(target: EventTarget | null): target is HTMLElement {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) return ["text", "number", "email", "tel", "url", "password"].includes(target.type);
  return target instanceof HTMLElement && target.isContentEditable;
}

const holdsWriting = (field: HTMLElement) =>
  (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : field.textContent ?? "").trim() !== "";

// A dialog, a prompt, a sheet, or a menu, list or picker that is open.
const OPEN_OVER_THE_PAGE = '[role="dialog"], [role="alertdialog"], dialog[open], [data-radix-popper-content-wrapper]';

// The fields written in since this tab loaded: when each was last written in, and whether
// it sat in something open over the page. Then when the writing was done that has since
// left the page with nothing saved after it, and when the person last pressed a key or
// touched the page. All watched from the first moment, wherever the app is.
const typedInto = new Map<HTMLElement, { at: number; over: boolean }>();
let leftUnsavedAt = 0;
let touchedAt = 0;

/**
 * Let go of the fields that have left the page. Writing that left with a dialog was saved
 * or given up there. Writing that left the page itself, with no save since it was written,
 * may be kept for a tab or a step that is not on screen now: that stays in hand until the
 * next save.
 */
function sweep(): void {
  typedInto.forEach((typed, field) => {
    if (field.isConnected) return;
    typedInto.delete(field);
    if (!typed.over && typed.at > saveBegunAt && holdsWriting(field)) leftUnsavedAt = Math.max(leftUnsavedAt, typed.at);
  });
}

if (typeof document !== "undefined") {
  document.addEventListener(
    "input",
    (event) => {
      const field = event.target;
      if (!isWritingField(field)) return;
      if (!typedInto.has(field)) sweep();
      typedInto.set(field, { at: Date.now(), over: !!field.closest(OPEN_OVER_THE_PAGE) });
    },
    true,
  );
  const touched = () => {
    touchedAt = Date.now();
  };
  for (const kind of ["pointerdown", "keydown", "wheel", "touchstart"]) {
    document.addEventListener(kind, touched, { capture: true, passive: true });
  }
}

/** How long a page must be left alone before it may reload under someone who was using it. */
const LEFT_ALONE_MS = 10 * 60 * 1000;

/**
 * What a reload would take from the person right now. Null when it would take nothing.
 *
 *   "typed"  something typed is still on the page, or was typed on it and went out of
 *            sight with nothing saved since. Only they know whether it is saved, so this
 *            holds for as long as it is there, however long the page sits.
 *   "busy"   a save is on its way; or they have used this page and something is still
 *            open over it, or they used it in the last ten minutes: whatever they built
 *            by tapping, they may still be in the middle of.
 *
 * `shownAt` is when the page was arrived at. A page nobody has touched since then has
 * nothing of theirs on it (the menu that brought them here may still be closing over
 * it), so moving from one page to another is always a moment to reload. `saves` is how
 * many saves the query client has on their way.
 */
export function inHand(shownAt: number, saves: number): "typed" | "busy" | null {
  sweep();
  let typed = leftUnsavedAt > shownAt && leftUnsavedAt > saveBegunAt;
  typedInto.forEach((_, field) => {
    if (holdsWriting(field)) typed = true;
  });
  if (typed) return "typed";
  if (saves > 0 || savesOut > 0) return "busy";
  if (touchedAt <= shownAt) return null;
  if (document.querySelector(OPEN_OVER_THE_PAGE)) return "busy";
  if (Date.now() - touchedAt < LEFT_ALONE_MS) return "busy";
  return null;
}

// ── Reloading ───────────────────────────────────────────────────────────────────────

// How many times this tab has reloaded itself for one build. Kept for the tab, so it is
// still there after the reload it counts.
const RELOADS = "page-build:reloads";
const MOST_RELOADS = 2;

/** Count one more reload for a build. False when it has had its tries, or they can't be counted. */
export function mayReloadFor(build: string): boolean {
  try {
    const kept = JSON.parse(sessionStorage.getItem(RELOADS) || "null");
    const tries = kept && kept.build === build && Number.isInteger(kept.tries) ? kept.tries : 0;
    if (tries >= MOST_RELOADS) return false;
    sessionStorage.setItem(RELOADS, JSON.stringify({ build, tries: tries + 1 }));
    return true;
  } catch {
    // Nowhere to keep count: a page that reloads without counting could reload for ever.
    return false;
  }
}

/**
 * What the header bar says while a staff page is behind and has not reloaded itself:
 * "typed" when something typed may be lost, "ready" for every other reason.
 */
export const behindNotice = watched<"typed" | "ready" | null>(null);
