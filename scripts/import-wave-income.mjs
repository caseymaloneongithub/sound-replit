// Load one of Wave's "Income By Customer" reports (Reports > Income by Customer > Export
// CSV) into wave_customer_income, where the sales reports read it.
//
//   Local copy, look only:
//     node --env-file=.env --env-file=.env.local scripts/import-wave-income.mjs "<report.csv>"
//   Local copy, store it:
//     node --env-file=.env --env-file=.env.local scripts/import-wave-income.mjs "<report.csv>" --apply
//   Production, look then store:
//     node --env-file=.env scripts/import-wave-income.mjs "<report.csv>" --prod
//     node --env-file=.env scripts/import-wave-income.mjs "<report.csv>" --prod --apply
//
// Without --apply nothing is written. The table comes from scripts/migrate-wave-income.sql.
//
//   --invoiced-through=YYYY-MM-DD   Wave issued nothing in this report after that day.
//       The 2026 report runs to the day it was exported, but invoicing moved to the app
//       on 2026-08-30, so it is loaded with --invoiced-through=2026-08-30. A period that
//       starts after that day then knows the report lies wholly before it. Loading the
//       same year again keeps the day unless --invoiced-through=none is given.
//
// A report is a date range with one total per customer. Two rules keep the totals honest:
//   - A report that starts on the same day as one already stored replaces it, so this
//     year's export can be loaded again later in the year. An export that stops earlier
//     than the stored one is refused unless --replace-newer is given.
//   - A report that overlaps a stored one any other way is refused: the same invoices
//     would be counted twice.
// Each line is tied to the app's customer by name. Wave kept every store of a multi-store
// account as its own customer ("Evergreens PDX Airport - OR03"); those lines are tied to
// the store as well. A line that matches nobody is stored under Wave's name alone.
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { Pool, neonConfig } from "@neondatabase/serverless";
import ws from "ws";

const file = process.argv.slice(2).find((a) => !a.startsWith("--"));
const PROD = process.argv.includes("--prod");
const APPLY = process.argv.includes("--apply");
const throughArg = process.argv.find((a) => a.startsWith("--invoiced-through="))?.slice("--invoiced-through=".length);
if (!file || (throughArg !== undefined && throughArg !== "none" && !/^\d{4}-\d{2}-\d{2}$/.test(throughArg))) {
  console.error('usage: import-wave-income.mjs "<Income by Customer.csv>" [--prod] [--apply] [--invoiced-through=YYYY-MM-DD|none]');
  process.exit(1);
}

// ---- The report -------------------------------------------------------------------

/** One CSV line into cells; Wave quotes any amount with a comma in it. */
function cells(line) {
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && quoted && line[i + 1] === '"') { cur += '"'; i++; }
    else if (ch === '"') quoted = !quoted;
    else if (ch === "," && !quoted) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

/** "$3,132.00", "-$50.00" or "($50.00)" in cents; null when the cell isn't money. */
function cents(cell) {
  const m = /^(\()?(-)?\$?(-)?([\d,]+)(?:\.(\d{1,2}))?\)?$/.exec(cell);
  if (!m) return null;
  const whole = Number(m[4].replace(/,/g, ""));
  const fraction = Number((m[5] ?? "0").padEnd(2, "0"));
  const negative = !!(m[1] || m[2] || m[3]);
  return (negative ? -1 : 1) * (whole * 100 + fraction);
}
const dollars = (c) => (c / 100).toFixed(2);
const shown = (c) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;

function readReport(csvPath) {
  const lines = readFileSync(csvPath, "utf8").replace(/^﻿/, "").split(/\r?\n/).map((l) => l.trim());
  if (lines[0] !== "Income By Customer") {
    throw new Error(`this isn't Wave's Income By Customer report: its first line is "${lines[0]}"`);
  }
  const range = lines.map((l) => /^Date Range: (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})$/.exec(l)).find(Boolean);
  if (!range) throw new Error("the report has no Date Range line");
  if (!lines.includes("CUSTOMERS,ALL INCOME,PAID INCOME")) {
    throw new Error("the columns aren't CUSTOMERS, ALL INCOME, PAID INCOME: Wave may have changed the export");
  }
  const rows = [];
  let total = null;
  for (const line of lines) {
    const c = cells(line);
    if (c.length !== 3) continue;
    const invoiced = cents(c[1]);
    const paid = cents(c[2]);
    if (invoiced === null || paid === null) continue; // titles, the header, the "Income" section line
    if (c[0] === "Total Income") total = { invoiced, paid };
    else rows.push({ name: c[0], invoiced, paid });
  }
  if (!rows.length) throw new Error("the report has no customer lines");
  if (!total) throw new Error("the report has no Total Income line to check the lines against");
  const sum = (key) => rows.reduce((s, r) => s + r[key], 0);
  if (sum("invoiced") !== total.invoiced || sum("paid") !== total.paid) {
    throw new Error(
      `the lines don't add up to the report's own total: lines ${shown(sum("invoiced"))} / ${shown(sum("paid"))}, ` +
      `Total Income ${shown(total.invoiced)} / ${shown(total.paid)}`,
    );
  }
  const names = new Set();
  for (const r of rows) {
    if (names.has(r.name)) throw new Error(`"${r.name}" is in the report twice`);
    names.add(r.name);
  }
  return { start: range[1], end: range[2], rows, total };
}

// ---- Whose line it is ---------------------------------------------------------------

/** A name with case, accents, "&" and punctuation taken out: "Café" and "Cafe" are one. */
const norm = (s) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ").trim();

/**
 * The app's customer for one Wave name, and the store when the name is a store's:
 * the business name itself, or the business name and a location's name either way
 * round ("Evergreens Fremont (WA-006)", "Cafe Flora" for Flora's Café).
 */
function matchLine(name, customers, locations) {
  const want = norm(name);
  const whole = customers.filter((c) => norm(c.business_name) === want);
  if (whole.length === 1) return { customer: whole[0], location: null, note: null };
  if (whole.length > 1) return { customer: null, location: null, note: `${whole.length} customers are named this` };
  const byId = new Map(customers.map((c) => [c.id, c]));
  const stores = locations.filter((l) => {
    const c = byId.get(l.customer_id);
    if (!c) return false;
    const a = norm(c.business_name);
    const b = norm(l.location_name);
    return want === `${a} ${b}` || want === `${b} ${a}`;
  });
  const owners = [...new Set(stores.map((l) => l.customer_id))];
  if (owners.length === 0) return { customer: null, location: null, note: null };
  if (owners.length > 1) return { customer: null, location: null, note: "stores of more than one customer match this" };
  const customer = byId.get(owners[0]);
  if (stores.length > 1) {
    return { customer, location: null, note: `${stores.length} of its locations are named "${stores[0].location_name}", so no store is set` };
  }
  return { customer, location: stores[0], note: null };
}

// ---- The database -------------------------------------------------------------------

const url = PROD ? (process.env.PROD_DATABASE_URL || process.env.DATABASE_URL_PROD) : process.env.DATABASE_URL;
if (!url) {
  console.error(PROD ? "no production database url in the environment" : "DATABASE_URL is not set");
  process.exit(1);
}
const isLocal = (() => { try { return ["localhost", "127.0.0.1"].includes(new URL(url).hostname); } catch { return false; } })();
const target = PROD ? "PRODUCTION" : isLocal ? "the local copy" : "the database in DATABASE_URL (not this laptop's copy)";

let db;
let close;
if (isLocal) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  db = client;
  close = () => client.end();
} else {
  // A pooled WebSocket connection: Neon's plain HTTP driver has no transactions.
  neonConfig.webSocketConstructor = ws;
  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();
  db = client;
  close = async () => { client.release(); await pool.end(); };
}

try {
  const report = readReport(file);
  const sourceFile = path.basename(file);
  console.log(`${sourceFile}`);
  console.log(`  ${report.start} to ${report.end}: ${report.rows.length} customers, invoiced ${shown(report.total.invoiced)}, paid ${shown(report.total.paid)}`);
  console.log(`  into ${target}${APPLY ? "" : "  (looking only; add --apply to store it)"}`);

  const exists = await db.query(`select to_regclass('public.wave_customer_income') as t`);
  if (!exists.rows[0].t) throw new Error("the wave_customer_income table isn't there yet: run scripts/migrate-wave-income.sql first");

  const { rows: stored } = await db.query(`
    select period_start::text as start, period_end::text as "end", min(invoiced_through)::text as through,
      min(source_file) as source_file, count(*)::int as lines
    from wave_customer_income group by 1, 2 order by 1`);
  const replaced = stored.filter((s) => s.start === report.start);
  const clash = stored.find((s) => s.start !== report.start && s.start <= report.end && report.start <= s.end);
  if (clash) {
    throw new Error(
      `this report overlaps the one already stored for ${clash.start} to ${clash.end} (${clash.source_file}). ` +
      "Storing both would count the same invoices twice.",
    );
  }
  const newer = replaced.find((s) => s.end > report.end);
  if (newer && !process.argv.includes("--replace-newer")) {
    throw new Error(
      `a later export of this period is already stored, running to ${newer.end} (${newer.source_file}); this one stops at ${report.end}. ` +
      "Add --replace-newer if the older figures really are the ones to keep.",
    );
  }
  for (const s of replaced) console.log(`  replaces the stored report ${s.start} to ${s.end} (${s.source_file}, ${s.lines} lines)`);

  // The day Wave stopped invoicing inside this report, if there is one: given now, or
  // carried over from the stored copy of the same year.
  const kept = replaced.find((s) => s.through)?.through ?? null;
  const through = throughArg === "none" ? null : throughArg ?? kept;
  if (through && (through < report.start || through > report.end)) {
    throw new Error(`--invoiced-through=${through} is outside the report's own range, ${report.start} to ${report.end}`);
  }
  if (through) console.log(`  Wave invoiced nothing after ${through}${throughArg ? "" : " (kept from the stored report)"}, so these totals count as ${report.start} to ${through}`);

  const { rows: customers } = await db.query(`select id, business_name from wholesale_customers`);
  const { rows: locations } = await db.query(`select id, customer_id, location_name from wholesale_locations`);
  const lines = report.rows.map((r) => ({ ...r, ...matchLine(r.name, customers, locations) }));

  console.log("");
  for (const l of lines) {
    const whose = l.customer ? `${l.customer.business_name}${l.location ? ` / ${l.location.location_name}` : ""}` : "(no customer in the app)";
    console.log(`  ${shown(l.invoiced).padStart(12)}  ${l.name}  ->  ${whose}${l.note ? `   [${l.note}]` : ""}`);
  }
  const unmatched = lines.filter((l) => !l.customer);
  console.log(`\n  ${lines.length - unmatched.length} of ${lines.length} lines belong to a customer in the app; ${lines.filter((l) => l.location).length} also name a store.`);
  if (unmatched.length) {
    console.log(`  Kept under Wave's name only: ${unmatched.map((l) => `${l.name} (${shown(l.invoiced)})`).join(", ")}`);
  }

  if (!APPLY) {
    console.log("\nNothing was written.");
  } else {
    await db.query("begin");
    try {
      const gone = await db.query(`delete from wave_customer_income where period_start = $1`, [report.start]);
      for (const l of lines) {
        await db.query(
          `insert into wave_customer_income (period_start, period_end, invoiced_through, customer_name, customer_id, location_id, invoiced, paid, source_file)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [report.start, report.end, through, l.name, l.customer?.id ?? null, l.location?.id ?? null, dollars(l.invoiced), dollars(l.paid), sourceFile],
        );
      }
      const check = await db.query(
        `select count(*)::int as lines, sum(invoiced)::text as invoiced, sum(paid)::text as paid from wave_customer_income where period_start = $1`,
        [report.start],
      );
      const c = check.rows[0];
      if (c.lines !== lines.length || c.invoiced !== dollars(report.total.invoiced) || c.paid !== dollars(report.total.paid)) {
        throw new Error(`what was stored (${c.lines} lines, ${c.invoiced} / ${c.paid}) doesn't match the report; nothing was kept`);
      }
      await db.query("commit");
      console.log(`\nStored ${c.lines} lines in ${target}: invoiced $${c.invoiced}, paid $${c.paid}${gone.rowCount ? `, in place of ${gone.rowCount} earlier lines` : ""}.`);
    } catch (e) {
      await db.query("rollback");
      throw e;
    }
  }
} catch (e) {
  console.error(`\nNot loaded: ${e.message}`);
  process.exitCode = 1;
} finally {
  await close();
}
