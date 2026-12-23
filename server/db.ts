import { createPool, createDb } from "./db-pool";

// Which driver carries DATABASE_URL (Neon's serverless driver, or node-postgres for
// a local database) and the type parsers both share live in db-pool.ts.
// A connection the database drops (routine on serverless Postgres: "terminating
// connection due to administrator command") must not stop the server. createPool() sees
// to that for every pool it makes; the listener that used to sit here guarded this pool
// alone, and only while a connection was idle.
const pool = createPool("db");
export const db = createDb(pool);
