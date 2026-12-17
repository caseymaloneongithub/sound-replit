// One-time repair of retail pickup days stored as a bare date (owner's task, 2026-12-16).
// A staff-made order's pickup day used to be written as midnight UTC of the day typed
// (time 00:00:00), which is the afternoon before in Seattle. Every other dated retail
// order keeps midnight in Seattle on its day (07:00 or 08:00 UTC), and so do staff-made
// ones from now on (pickupDayFromYMD in shared/pickup-policy.ts). This moves each
// bare-date row to midnight in Seattle on the same calendar day. A row at any other
// time of day is left alone, so running it again changes nothing.
//   node --env-file=.env scripts/repair-staff-pickup-days.mjs dev|prod [--apply]
// Without --apply it only reports. Kept in the repo as the record of what ran.
import pg from 'pg';
import { neon } from '@neondatabase/serverless';

const env = process.argv[2];
const apply = process.argv.includes('--apply');
if (env !== 'dev' && env !== 'prod') {
  console.error('usage: node --env-file=.env scripts/repair-staff-pickup-days.mjs dev|prod [--apply]');
  process.exit(1);
}
const url = env === 'prod' ? (process.env.PROD_DATABASE_URL || process.env.DATABASE_URL_PROD) : process.env.DATABASE_URL;
if (!url) { console.error('no db url for', env); process.exit(1); }

// Neon is asked over HTTP (a shell's TCP connection to the live database has been
// reset before); a local Postgres over TCP.
let run, close;
if (/neon\.tech/.test(url)) {
  const sql = neon(url);
  run = (text) => sql(text);
  close = async () => {};
} else {
  const pool = new pg.Pool({ connectionString: url });
  run = async (text) => (await pool.query(text)).rows;
  close = () => pool.end();
}

// Midnight UTC is never midnight in Seattle, so the time of day alone tells a bare date.
const BARE = `pickup_date IS NOT NULL AND pickup_date::time = '00:00:00'`;
// The same calendar day, read as Seattle's clock, written back as UTC.
const REPAIRED = `(pickup_date::date::timestamp AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'UTC'`;

try {
  const [{ db }] = await run('SELECT current_database() AS db');
  console.log(`${env} (${db}): ${apply ? 'APPLYING' : 'report only, nothing is changed'}`);
  const rows = await run(`
    SELECT order_number, status, (deleted_at IS NOT NULL) AS deleted,
           pickup_date::text AS stored, (${REPAIRED})::text AS repaired
    FROM retail_orders WHERE ${BARE} ORDER BY pickup_date, order_number`);
  console.log(`${rows.length} order(s) with a bare-date pickup day`);
  for (const r of rows) {
    console.log(`  ${r.order_number}  ${r.status}${r.deleted ? ' (deleted)' : ''}  ${r.stored} -> ${r.repaired}`);
  }
  if (apply && rows.length > 0) {
    const done = await run(`UPDATE retail_orders SET pickup_date = ${REPAIRED} WHERE ${BARE} RETURNING order_number`);
    console.log(`updated ${done.length} order(s)`);
    const left = await run(`SELECT count(*)::int AS n FROM retail_orders WHERE ${BARE}`);
    console.log(`bare-date pickup days left: ${left[0].n}`);
  }
} finally {
  await close();
}
