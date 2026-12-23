/**
 * The one place that decides how the app reaches Postgres.
 *
 * Production and the hosted dev database are Neon, reached with Neon's serverless
 * driver over WebSockets. A LOCAL Postgres (owner, 2026-10-16: "Can you create a dev
 * database locally?", after the hosted dev endpoint was disabled; scripts/local-db.mjs)
 * speaks plain Postgres, which that driver can't, so a localhost DATABASE_URL gets
 * node-postgres instead. Both pools expose the same pg API (query / connect /
 * release) and both drizzle drivers return pg-shaped results, so nothing above
 * this file knows the difference; the exported types stay Neon's so the rest of
 * the server compiles unchanged.
 *
 * Naive timestamps are read as UTC under BOTH drivers, as the Neon fixes in db.ts
 * always did. Left to itself node-postgres reads them as laptop-local time, and
 * every pickup date would shift by the Pacific offset on the local database.
 */
import { Pool as NeonPool, neonConfig, types as neonTypes } from "@neondatabase/serverless";
import { drizzle as drizzleNeon, type NeonDatabase } from "drizzle-orm/neon-serverless";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import pg from "pg";
import ws from "ws";
import * as schema from "../shared/schema";

// Configure WebSocket for Neon serverless driver in Node.js environment
neonConfig.webSocketConstructor = ws;

/** True when DATABASE_URL points at this machine: plain Postgres, not Neon. */
export const DB_IS_LOCAL = (() => {
  try {
    const host = new URL(process.env.DATABASE_URL ?? "").hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
})();

// Fix 1: Neon driver bug — boolean values (OID 16) are incorrectly deserialized.
// The driver passes raw values that need explicit coercion to boolean.
const parseBoolean = (val: unknown) => val === true || val === 't' || val === 'true' || val === 1;

// Fix 2: Neon HTTP driver bug — timestamp values (OID 1114) returned as ISO strings
// with a 'Z' suffix (e.g., "2026-01-04T23:59:35.761423Z") are not handled by the
// default parser which expects PostgreSQL format ("2026-01-04 23:59:35.761423").
// This fix normalizes both formats and truncates microseconds to milliseconds.
// Fix 3: the same for timestamptz (OID 1184).
const parseTimestampAsUtc = (val: string | null) => {
  if (val === null || val === undefined) return null;
  const d = new Date(val.includes("T") ? val : val.replace(" ", "T") + "Z");
  return isNaN(d.getTime()) ? null : d;
};

// Neon bundles its own copy of pg-types, so both registries get the parsers.
type TypeRegistry = { setTypeParser: (oid: number, parser: (value: any) => unknown) => void };
for (const registry of [neonTypes, pg.types] as TypeRegistry[]) {
  registry.setTypeParser(16, parseBoolean);
  registry.setTypeParser(1114, parseTimestampAsUtc);
  registry.setTypeParser(1184, parseTimestampAsUtc);
}

/** What a pool and its connections share with Node's event emitters, under either driver. */
type Emits = { on(event: string, listener: (...args: any[]) => void): unknown };

/**
 * A connection the database ends must not end the server with it.
 *
 * The database can close a connection at any time: Neon does when a compute restarts or
 * is suspended ("terminating connection due to administrator command"), and so does a
 * network drop. The driver reports that as an 'error' event, and an 'error' event with
 * nobody listening stops the whole Node process. It is raised in two places, and each
 * needs a listener:
 *
 * - on the POOL, for a connection that was sitting idle in it. The pool has already
 *   thrown the connection away and opens another when it is next needed.
 * - on the CONNECTION itself, for one that was checked out: a transaction between two
 *   of its statements, or with a statement running (the statement is rejected, and the
 *   event still follows). Whatever held it fails on its next statement and gives the
 *   connection back; the pool drops it then.
 *
 * Until 2026-12-23 only one of the server's three pools listened, and only for the first
 * case, so ending one idle connection of the session store's pool stopped the server.
 * Every pool is made here so that none can be made without both.
 *
 * This covers the connection, not the code that was using it. That code gets a rejected
 * statement and has to catch it: nothing waits for a route's, a middleware's or a timer's
 * async function, so an error one of them let go stopped the process just the same. Four
 * places did until the same day (three in auth.ts, one in claim-flow.ts); every other
 * route and job had its try/catch. For the next one there is safety-net.ts.
 */
function keepServerUp(pool: Emits, name: string) {
  // One dropped connection raises up to three errors in a row (the database's message,
  // the socket's, the driver's): each connection is spoken for once.
  const reported = new WeakSet<object>();
  pool.on("error", (err: Error, client?: object) => {
    if (client) reported.add(client);
    console.warn(`[DB] ${name} pool: an idle connection was dropped (recovered): ${err.message}`);
  });
  pool.on("connect", (client: Emits) => {
    client.on("error", (err: Error) => {
      // An idle connection's error reaches the pool as well, in this same turn, and is
      // reported there. Wait for that before speaking.
      queueMicrotask(() => {
        if (reported.has(client)) return;
        reported.add(client);
        console.warn(`[DB] ${name} pool: a connection was dropped while in use (what was using it fails, the server stays up): ${err.message}`);
      });
    });
  });
}

/**
 * A connection pool for DATABASE_URL, typed as Neon's: the two share pg's API. `name`
 * says whose pool it is in the log when one of its connections is dropped.
 */
export function createPool(name: string): NeonPool {
  const connectionString = process.env.DATABASE_URL!;
  // The session runs in UTC, as Neon's do. A column's DEFAULT now(), and any now() in
  // SQL, then land on the clock the app reads naive timestamps by. Left to the laptop's
  // zone they were hours apart: a created_at written at local wall time read back as
  // UTC, so a batch logged a minute ago looked seven hours old (found 2026-12-03, when
  // a count needed to know what was logged after it).
  const pool = DB_IS_LOCAL
    ? (new pg.Pool({ connectionString, options: "-c timezone=UTC" }) as unknown as NeonPool)
    : new NeonPool({ connectionString });
  keepServerUp(pool, name);
  return pool;
}

/** Drizzle over that pool, with the driver the pool was made for. */
export function createDb(pool: NeonPool): NeonDatabase<typeof schema> {
  if (DB_IS_LOCAL) {
    return drizzleNodePg(pool as unknown as pg.Pool, { schema }) as unknown as NeonDatabase<typeof schema>;
  }
  return drizzleNeon(pool, { schema });
}
