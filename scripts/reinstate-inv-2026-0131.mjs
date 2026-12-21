// One-time correction of two Pearl invoices (owner's yes, 2026-12-21).
//
// INV-2026-0131 (30 Bonfire and 60 Island Hop can cases, $1,890) was entered on
// 2026-11-19 for the part of Pearl's order the shelf could not fill, and deleted on
// 2026-12-01, a minute after INV-2026-0137 was made with those cases on it. Pearl then
// paid invoice 131 by check: $2,000 before a promotion they took off, which is the 90
// cases, two Sunbreak sixtels at $80 and a $50 pallet fee. The canning record shows
// those cases did not exist before 2026-12-02, so the goods are the ones that left with
// INV-2026-0137 on 2026-12-03, and that invoice billed them a second time.
//
// What this does, as ONE statement that either does all of it or none of it:
//   INV-2026-0131  put back (no longer deleted), delivered on INV-2026-0137's day with
//                  its due date, gains the two sixtels and a $50 pallet fee: $2,000.00
//   INV-2026-0137  loses the two sixtels, the 30 Bonfire, 60 of its 120 Island Hop and
//                  $50 of its $100 pallet fee: $6,360.00 becomes $4,360.00
//   stock ledger   the same goods are moved from 0137's rows to 0131's, so each
//                  invoice's ledger matches its lines (the app puts stock back from the
//                  ledger when a delivery is walked back). Shelf counts are not touched.
//   site events    one 'info' line saying what was done, since the app keeps no history
//                  of edits to an invoice.
// It leaves INV-2026-0131 unpaid: the check's amount and the promotion are the owner's
// to enter, and "Mark as paid" in the app also emails the customer a receipt.
//
// It refuses unless both invoices are exactly as they were read on 2026-12-21, so a
// second run, or a run after anyone has touched either invoice, changes nothing.
//   node --env-file=.env scripts/reinstate-inv-2026-0131.mjs dev|prod [--apply]
// Without --apply the whole statement runs and is then thrown away (a dry run).
// Kept in the repo as the record of what ran.
import pg from 'pg';
import { neon } from '@neondatabase/serverless';

const env = process.argv[2];
const apply = process.argv.includes('--apply');
if (env !== 'dev' && env !== 'prod') {
  console.error('usage: node --env-file=.env scripts/reinstate-inv-2026-0131.mjs dev|prod [--apply]');
  process.exit(1);
}
const url = env === 'prod' ? (process.env.PROD_DATABASE_URL || process.env.DATABASE_URL_PROD) : process.env.DATABASE_URL;
if (!url) { console.error('no db url for', env); process.exit(1); }

// Neon is asked over HTTP (a shell's TCP connection to the live database has been
// reset before); a local Postgres over TCP. Either way the correction is a single
// statement, so it needs no transaction held open across calls.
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

const A = 'INV-2026-0131';
const B = 'INV-2026-0137';

// What each invoice must hold before, and what it holds after. A line reads
// "container flavor xQuantity @price"; what left the shelf reads "product quantity".
const BEFORE = {
  aLines: 'can-case Bonfire x30 @21.00; can-case Island Hop x60 @21.00',
  bLines: 'can-case Bonfire x30 @21.00; can-case Island Hop x120 @21.00; can-case Northzest x30 @21.00; can-case Sunbreak x120 @21.00; keg-sixth Sunbreak x2 @80.00',
  aFees: 'none',
  bFees: 'pallet pick up fee -100.00',
};
const AFTER = {
  aLines: 'can-case Bonfire x30 @21.00; can-case Island Hop x60 @21.00; keg-sixth Sunbreak x2 @80.00',
  bLines: 'can-case Island Hop x60 @21.00; can-case Northzest x30 @21.00; can-case Sunbreak x120 @21.00',
  aFees: 'pallet pick up fee -50.00',
  bFees: 'pallet pick up fee -50.00',
};

const correction = (dry) => `
DO $do$
DECLARE
  dry      constant boolean := ${dry ? 'true' : 'false'};
  stamp    constant timestamp := (now() AT TIME ZONE 'UTC');
  fee      constant text := 'pallet pick up fee';
  a        wholesale_orders%ROWTYPE;  -- ${A}, the deleted one
  b        wholesale_orders%ROWTYPE;  -- ${B}
  a_id     varchar;
  b_id     varchar;
  n        integer;
  got      text;
  got2     text;
  total_a  numeric;
  total_b  numeric;
  moved    record;
  pid      varchar;
  summary  text;
  q_lines  constant text := $q$
    SELECT coalesce(string_agg(coalesce(ut.container, '?') || ' ' || coalesce(f.name, '?') || ' x' || oi.quantity || ' @' || oi.unit_price, '; '
             ORDER BY coalesce(ut.container, '?') COLLATE "C", coalesce(f.name, '?') COLLATE "C", oi.quantity, oi.id), 'none')
    FROM wholesale_order_items oi
    LEFT JOIN wholesale_unit_types ut ON ut.id = oi.unit_type_id
    LEFT JOIN flavors f ON f.id = oi.flavor_id
    WHERE oi.order_id = $1 $q$;
  q_fees   constant text := $q$
    SELECT coalesce(string_agg(label || ' ' || amount, '; ' ORDER BY label COLLATE "C", amount, id), 'none')
    FROM wholesale_order_adjustments WHERE order_id = $1 $q$;
  -- What the invoice's lines take off the shelf, by the stock product the app itself
  -- resolves a line to (applyWholesaleOrderStock in server/storage.ts).
  q_billed constant text := $q$
    SELECT coalesce(string_agg(name || ' ' || qty, '; ' ORDER BY name COLLATE "C"), 'none') FROM (
      SELECT coalesce(p2.name, '?') AS name, SUM(oi.quantity)::int AS qty
      FROM wholesale_order_items oi
      LEFT JOIN wholesale_unit_types ut ON ut.id = oi.unit_type_id
      LEFT JOIN products p ON p.flavor_id = oi.flavor_id AND p.container = ut.container
      LEFT JOIN products p2 ON p2.id = COALESCE(oi.product_id, p.id)
      WHERE oi.order_id = $1
      GROUP BY 1) t $q$;
  -- What the stock ledger says left the shelf for the invoice.
  q_taken  constant text := $q$
    SELECT coalesce(string_agg(name || ' ' || qty, '; ' ORDER BY name COLLATE "C"), 'none') FROM (
      SELECT p.name, (-SUM(ia.quantity))::int AS qty
      FROM inventory_adjustments ia JOIN products p ON p.id = ia.product_id
      WHERE ia.order_id = $1 AND ia.order_type = 'wholesale' AND ia.reason IN ('fulfillment', 'fulfillment-restore')
      GROUP BY p.name HAVING SUM(ia.quantity) <> 0) t $q$;
  -- The app's own sum for an invoice total (recomputeWholesaleOrderTotal).
  q_total  constant text := $q$
    SELECT COALESCE((SELECT SUM(quantity * unit_price) FROM wholesale_order_items WHERE order_id = $1), 0)
         + COALESCE((SELECT SUM(amount) FROM wholesale_order_adjustments WHERE order_id = $1), 0) $q$;
BEGIN
  SELECT id INTO a_id FROM wholesale_orders WHERE invoice_number = '${A}';
  SELECT id INTO b_id FROM wholesale_orders WHERE invoice_number = '${B}';
  IF a_id IS NULL OR b_id IS NULL THEN
    RAISE EXCEPTION 'REFUSED: ${A} or ${B} is not in this database';
  END IF;

  -- The locks the app's own line editor and stock moves take, so neither can run
  -- halfway through this.
  PERFORM pg_advisory_xact_lock(hashtext('wholesale_order_items:' || a_id));
  PERFORM pg_advisory_xact_lock(hashtext('wholesale_order_items:' || b_id));
  SELECT * INTO STRICT a FROM wholesale_orders WHERE id = a_id FOR UPDATE;
  SELECT * INTO STRICT b FROM wholesale_orders WHERE id = b_id FOR UPDATE;

  -- Before: both invoices exactly as read on 2026-12-21, or nothing is done.
  IF a.deleted_at IS NULL THEN
    RAISE EXCEPTION 'REFUSED: ${A} is not deleted (already put back?)';
  END IF;
  IF a.status <> 'pending' OR a.paid_at IS NOT NULL OR a.payment_initiated_at IS NOT NULL
     OR a.checkout_session_id IS NOT NULL OR a.total_amount <> 1890.00 THEN
    RAISE EXCEPTION 'REFUSED: ${A} is not as expected (status %, total %, paid %)', a.status, a.total_amount, a.paid_at;
  END IF;
  IF b.deleted_at IS NOT NULL OR b.status <> 'delivered' OR b.paid_at IS NOT NULL OR b.payment_initiated_at IS NOT NULL
     OR b.checkout_session_id IS NOT NULL OR b.total_amount <> 6360.00 OR b.delivery_date IS NULL OR b.due_date IS NULL THEN
    RAISE EXCEPTION 'REFUSED: ${B} is not as expected (status %, total %, paid %, deleted %)', b.status, b.total_amount, b.paid_at, b.deleted_at;
  END IF;
  IF a.customer_id <> b.customer_id OR a.location_id IS DISTINCT FROM b.location_id THEN
    RAISE EXCEPTION 'REFUSED: the two invoices are not for the same customer and location';
  END IF;
  EXECUTE q_lines INTO got USING a_id;
  IF got <> '${BEFORE.aLines}' THEN RAISE EXCEPTION 'REFUSED: lines on ${A} are not as expected: %', got; END IF;
  EXECUTE q_lines INTO got USING b_id;
  IF got <> '${BEFORE.bLines}' THEN RAISE EXCEPTION 'REFUSED: lines on ${B} are not as expected: %', got; END IF;
  EXECUTE q_fees INTO got USING a_id;
  IF got <> '${BEFORE.aFees}' THEN RAISE EXCEPTION 'REFUSED: fees on ${A} are not as expected: %', got; END IF;
  EXECUTE q_fees INTO got USING b_id;
  IF got <> '${BEFORE.bFees}' THEN RAISE EXCEPTION 'REFUSED: fees on ${B} are not as expected: %', got; END IF;
  SELECT count(*) INTO n FROM inventory_adjustments WHERE order_id = a_id;
  IF n <> 0 THEN RAISE EXCEPTION 'REFUSED: ${A} already has % stock ledger row(s)', n; END IF;
  EXECUTE q_billed INTO got USING b_id;
  EXECUTE q_taken INTO got2 USING b_id;
  IF got <> got2 THEN RAISE EXCEPTION 'REFUSED: the ledger for ${B} does not match its lines: lines %, ledger %', got, got2; END IF;

  -- ${B} gives up the goods. The sixtels' line moves over as it is; ${A} already
  -- carries its own Bonfire and Island Hop lines for the same cases.
  UPDATE wholesale_order_items SET order_id = a_id
   WHERE order_id = b_id AND quantity = 2 AND unit_price = 80.00
     AND unit_type_id IN (SELECT id FROM wholesale_unit_types WHERE container = 'keg-sixth')
     AND flavor_id IN (SELECT id FROM flavors WHERE name = 'Sunbreak');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: expected one Sunbreak sixtel line on ${B}, found %', n; END IF;

  DELETE FROM wholesale_order_items
   WHERE order_id = b_id AND quantity = 30 AND unit_price = 21.00
     AND unit_type_id IN (SELECT id FROM wholesale_unit_types WHERE container = 'can-case')
     AND flavor_id IN (SELECT id FROM flavors WHERE name = 'Bonfire');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: expected one Bonfire line on ${B}, found %', n; END IF;

  UPDATE wholesale_order_items SET quantity = 60
   WHERE order_id = b_id AND quantity = 120 AND unit_price = 21.00
     AND unit_type_id IN (SELECT id FROM wholesale_unit_types WHERE container = 'can-case')
     AND flavor_id IN (SELECT id FROM flavors WHERE name = 'Island Hop');
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: expected one Island Hop line on ${B}, found %', n; END IF;

  -- One pallet each: ${B}'s fee drops from $100 to $50, ${A} gets its own $50.
  UPDATE wholesale_order_adjustments SET amount = -50.00
   WHERE order_id = b_id AND label = fee AND amount = -100.00;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: expected one $100 pallet fee on ${B}, found %', n; END IF;
  INSERT INTO wholesale_order_adjustments (order_id, label, amount, created_at) VALUES (a_id, fee, -50.00, stamp);

  -- Totals by the app's own sum; they must come to the agreed figures.
  EXECUTE q_total INTO total_a USING a_id;
  EXECUTE q_total INTO total_b USING b_id;
  IF total_a <> 2000.00 OR total_b <> 4360.00 OR total_a + total_b <> b.total_amount THEN
    RAISE EXCEPTION 'REFUSED: totals came to % and %, expected 2000.00 and 4360.00', total_a, total_b;
  END IF;

  UPDATE wholesale_orders
     SET deleted_at = NULL, status = 'delivered', delivery_date = b.delivery_date, due_date = b.due_date,
         total_amount = total_a, updated_at = stamp
   WHERE id = a_id;
  UPDATE wholesale_orders SET total_amount = total_b, updated_at = stamp WHERE id = b_id;

  -- The stock ledger follows the lines. Each product gets +n on ${B} and -n on ${A},
  -- so no shelf count changes and products is not written to.
  FOR moved IN
    SELECT * FROM (VALUES ('keg-sixth', 'Sunbreak', 2), ('can-case', 'Bonfire', 30), ('can-case', 'Island Hop', 60)) AS v(container, flavor, qty)
  LOOP
    SELECT p.id INTO STRICT pid FROM products p JOIN flavors f ON f.id = p.flavor_id
     WHERE p.container = moved.container AND f.name = moved.flavor;
    INSERT INTO inventory_adjustments (product_id, quantity, reason, order_id, order_type, notes, created_at) VALUES
      (pid, moved.qty, 'fulfillment-restore', b_id, 'wholesale',
       'Billed on ${A} instead, which was put back on 2026-12-21. Paper only: nothing came back to the shelf.', stamp),
      (pid, -moved.qty, 'fulfillment', a_id, 'wholesale',
       'Left the shelf on 2026-12-03 with ${B}. Recorded here when ${A} was put back on 2026-12-21. Paper only: the shelf count did not change.', stamp);
  END LOOP;

  -- After: every figure is checked before anything is kept.
  EXECUTE q_lines INTO got USING a_id;
  IF got <> '${AFTER.aLines}' THEN RAISE EXCEPTION 'REFUSED: ${A} would hold: %', got; END IF;
  EXECUTE q_lines INTO got USING b_id;
  IF got <> '${AFTER.bLines}' THEN RAISE EXCEPTION 'REFUSED: ${B} would hold: %', got; END IF;
  EXECUTE q_fees INTO got USING a_id;
  IF got <> '${AFTER.aFees}' THEN RAISE EXCEPTION 'REFUSED: ${A} would carry fees: %', got; END IF;
  EXECUTE q_fees INTO got USING b_id;
  IF got <> '${AFTER.bFees}' THEN RAISE EXCEPTION 'REFUSED: ${B} would carry fees: %', got; END IF;
  EXECUTE q_billed INTO got USING a_id;
  EXECUTE q_taken INTO got2 USING a_id;
  IF got <> got2 THEN RAISE EXCEPTION 'REFUSED: the ledger for ${A} would not match its lines: lines %, ledger %', got, got2; END IF;
  summary := '${A} takes off the shelf [' || got || ']';
  EXECUTE q_billed INTO got USING b_id;
  EXECUTE q_taken INTO got2 USING b_id;
  IF got <> got2 THEN RAISE EXCEPTION 'REFUSED: the ledger for ${B} would not match its lines: lines %, ledger %', got, got2; END IF;
  summary := summary || ', ${B} takes [' || got || ']';
  SELECT count(*) INTO n FROM (
    SELECT product_id FROM inventory_adjustments
     WHERE order_id IN (a_id, b_id) AND created_at = stamp GROUP BY product_id HAVING SUM(quantity) <> 0) t;
  IF n <> 0 THEN RAISE EXCEPTION 'REFUSED: the new ledger rows would change % shelf count(s)', n; END IF;

  INSERT INTO ops_events (severity, kind, message, detail, ref_type, ref_id) VALUES (
    'info', 'wholesale.invoice_reinstated',
    '${A} (Pearl) was put back. It had been deleted on 2026-12-01 when its cases were entered again on ${B}, and Pearl paid it by check. '
      || 'It now holds 2 Sunbreak sixtels, 30 Bonfire, 60 Island Hop and a $50 pallet fee, $2,000.00, delivered 2026-12-03, not yet marked paid. '
      || 'The same goods and $50 of the pallet fee came off ${B}: $6,360.00 is now $4,360.00. Shelf counts did not change. '
      || 'Done at the owner''s request on 2026-12-21 by scripts/reinstate-inv-2026-0131.mjs.',
    jsonb_build_object('reinstated', '${A}', 'adjusted', '${B}', 'totalsBefore', jsonb_build_object('${A}', a.total_amount, '${B}', b.total_amount),
                       'totalsAfter', jsonb_build_object('${A}', total_a, '${B}', total_b), 'deletedAtWas', a.deleted_at),
    'wholesale_order', a_id);

  IF dry THEN
    RAISE EXCEPTION 'DRY RUN, nothing was changed. It would leave ${A} at % and ${B} at %; %.', total_a, total_b, summary;
  END IF;
END
$do$;`;

async function report(title) {
  console.log(`\n${title}`);
  const orders = await run(`
    SELECT o.id, o.invoice_number, o.status, o.total_amount::text AS total, o.order_date::text AS ordered, o.delivery_date::text AS delivery,
           o.due_date::text AS due, o.paid_at::text AS paid, o.invoice_sent_at::text AS emailed, o.deleted_at::text AS deleted, o.updated_at::text AS updated
    FROM wholesale_orders o WHERE o.invoice_number IN ('${A}', '${B}') ORDER BY o.invoice_number`);
  for (const o of orders) {
    console.log(`  ${o.invoice_number}  ${o.status}  $${o.total}  ordered ${o.ordered}  delivery ${o.delivery}  due ${o.due}  paid ${o.paid ?? 'no'}  emailed ${o.emailed ?? 'no'}  deleted ${o.deleted ?? 'no'}  updated ${o.updated}`);
    const lines = await run(`
      SELECT oi.quantity, coalesce(ut.name, '?') AS unit, coalesce(f.name, '?') AS flavor, oi.unit_price::text AS price, (oi.quantity * oi.unit_price)::text AS amount
      FROM wholesale_order_items oi LEFT JOIN wholesale_unit_types ut ON ut.id = oi.unit_type_id LEFT JOIN flavors f ON f.id = oi.flavor_id
      WHERE oi.order_id = '${o.id}' ORDER BY ut.name, f.name`);
    for (const l of lines) console.log(`      ${l.quantity} x ${l.unit}, ${l.flavor} @ ${l.price} = ${l.amount}`);
    const fees = await run(`SELECT label, amount::text AS amount, created_at::text AS at FROM wholesale_order_adjustments WHERE order_id = '${o.id}' ORDER BY created_at`);
    for (const f of fees) console.log(`      ${f.label} ${f.amount}  (${f.at})`);
    const ledger = await run(`
      SELECT p.name, ia.quantity, ia.reason, ia.created_at::text AS at FROM inventory_adjustments ia JOIN products p ON p.id = ia.product_id
      WHERE ia.order_id = '${o.id}' ORDER BY ia.created_at, p.name, ia.reason`);
    for (const l of ledger) console.log(`      ledger: ${l.name} ${l.quantity > 0 ? '+' : ''}${l.quantity} ${l.reason}  (${l.at})`);
    if (!ledger.length) console.log('      ledger: no rows');
  }
  const shelf = await run(`
    SELECT p.name, p.stock_quantity FROM products p JOIN flavors f ON f.id = p.flavor_id
    WHERE (p.container = 'can-case' AND f.name IN ('Bonfire', 'Island Hop')) OR (p.container = 'keg-sixth' AND f.name = 'Sunbreak') ORDER BY p.name`);
  console.log(`  shelf: ${shelf.map((s) => `${s.name} ${s.stock_quantity}`).join(', ')}`);
  return orders;
}

try {
  const [{ db, now }] = await run('SELECT current_database() AS db, now()::text AS now');
  console.log(`${env} (${db}) at ${now}: ${apply ? 'APPLYING' : 'dry run, nothing is kept'}`);
  await report('Before');
  try {
    await run(correction(!apply));
  } catch (e) {
    const message = String(e?.message ?? e);
    if (!apply && message.startsWith('DRY RUN')) {
      console.log(`\n${message}`);
    } else {
      console.error(`\nNOTHING WAS CHANGED: ${message}`);
      process.exitCode = 1;
    }
  }
  await report(apply && !process.exitCode ? 'After' : 'After (unchanged)');
} finally {
  await close();
}
