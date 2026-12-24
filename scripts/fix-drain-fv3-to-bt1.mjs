// One-time correction of one drain on the tank map (owner's yes, 2026-12-24: "Can you fix
// the history? On 12/22 Lauren drained 190 from FV3 to BT1.").
//
// On 2026-12-22, 190 gal of Island Hop were drained out of FV3 into BT1, which still held
// 47.38 gal of the same flavor. The drain was checked off on 2026-12-24, three minutes
// after a deploy, on a page that had been loaded before it. That page was the screen as it
// was before brites could take more of a flavor they hold (0d2dced): it offered empty
// brites only, and with the task's own brite not on offer it picked the empty BT2 by
// itself. So the map has the 190 gal as a fill in BT2, and BT1 still at 47.38 gal.
//
// What this does, as ONE statement that either does all of it or none of it. It leaves the
// rows as the check-off would have written them had it gone into BT1 (server/tank-map.ts
// joinBrite: three rows say that more of a flavor went into a brite that held it):
//   the 190 gal    the fill in BT2 becomes the gallons that arrived in BT1: the same row,
//                  in BT1, opened and closed at that moment ("added"), still out of
//                  FV3's batch
//   what BT1 held  its fill of 47.38 gal ends at that moment ("carried")
//   BT1 now        a fill with both amounts, 237.38 gal, and the first lot's dates, which
//                  comes out of the "added" row
//   the check-off  the task says "190 gal to BT1, in with the 47.4 gal it held" and points
//                  at BT1's fill. Who checked it off, and when, stay as they are
//   site events    one 'info' line saying what was done, since the tank map keeps no
//                  history of corrections
// FV3 (20 gal left) and BT2's status (clean) are as they should be and are not touched.
// No stock, production or money is involved in a drain.
//
// It refuses unless the three tanks and the task are exactly as they were read on
// 2026-12-24, so a second run, or a run after anyone has touched them, changes nothing.
//   node --env-file=.env scripts/fix-drain-fv3-to-bt1.mjs dev|prod [--apply]
// Without --apply the whole statement runs and is then thrown away (a dry run).
// Kept in the repo as the record of what ran.
import { neon } from '@neondatabase/serverless';
import pg from 'pg';

const env = process.argv[2];
const apply = process.argv.includes('--apply');
if (env !== 'dev' && env !== 'prod') {
  console.error('usage: node --env-file=.env scripts/fix-drain-fv3-to-bt1.mjs dev|prod [--apply]');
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

const FROM = 'FV3';
const TO = 'BT1';
const WRONG = 'BT2';
const FLAVOR = 'Island Hop';
// As read on 2026-12-24.
const MOVED_GAL = '190.00';
const MOVED_AT = '2026-12-22 19:00:00+00';
const HELD_GAL = '47.38';
const LEFT_GAL = '20.00';
// The brewery's clock, which the app reads a tank's days by (shared/pickup-policy.ts).
const BREWERY_TZ = 'America/Los_Angeles';

const correction = (dry) => `
DO $do$
DECLARE
  dry boolean := ${dry ? 'true' : 'false'};
  src vessels%ROWTYPE;        -- ${FROM}
  dest vessels%ROWTYPE;       -- ${TO}, where it went
  wrong vessels%ROWTYPE;      -- ${WRONG}, where it was recorded
  batch vessel_fills%ROWTYPE; -- the batch in ${FROM} the gallons came out of
  moved vessel_fills%ROWTYPE; -- the gallons, recorded as a fill in ${WRONG}
  held vessel_fills%ROWTYPE;  -- what ${TO} held when they went in, still open on the map
  task floor_tasks%ROWTYPE;   -- the check-off that recorded it
  flavor_name text;
  at_ timestamptz;
  on_id varchar;
  joined_gal numeric;
  total_before numeric;
  total_after numeric;
  n int;
BEGIN
  -- The lock every change to the tank map takes (server/tank-map.ts lockTankMap).
  PERFORM pg_advisory_xact_lock(hashtext('tank_map'));

  SELECT count(*) INTO n FROM vessels WHERE name IN ('${FROM}', '${TO}', '${WRONG}') AND is_active;
  IF n <> 3 THEN RAISE EXCEPTION 'REFUSED: expected ${FROM}, ${TO} and ${WRONG} once each on the map, found % rows', n; END IF;
  SELECT * INTO src FROM vessels WHERE name = '${FROM}' AND is_active;
  SELECT * INTO dest FROM vessels WHERE name = '${TO}' AND is_active;
  SELECT * INTO wrong FROM vessels WHERE name = '${WRONG}' AND is_active;
  IF src.kind <> 'fermenter' OR dest.kind <> 'brite' OR wrong.kind <> 'brite' THEN RAISE EXCEPTION 'REFUSED: the tanks are not a fermenter and two brites'; END IF;

  -- ${WRONG}: one fill, the gallons as the check-off wrote them, with nothing done to them since.
  SELECT count(*) INTO n FROM vessel_fills WHERE vessel_id = wrong.id AND emptied_at IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: ${WRONG} holds % fills, not the one that is to be moved', n; END IF;
  SELECT * INTO moved FROM vessel_fills WHERE vessel_id = wrong.id AND emptied_at IS NULL;
  IF moved.volume_gal IS DISTINCT FROM ${MOVED_GAL} OR moved.volume_gal_in IS DISTINCT FROM ${MOVED_GAL} OR moved.kegs IS NOT NULL
     OR moved.filled_at IS DISTINCT FROM timestamptz '${MOVED_AT}' OR moved.outcome IS NOT NULL OR moved.from_fill_id IS NULL THEN
    RAISE EXCEPTION 'REFUSED: the fill in ${WRONG} is not ${MOVED_GAL} gal in since ${MOVED_AT} out of another batch (it holds % of % gal, in since %)', moved.volume_gal, moved.volume_gal_in, moved.filled_at;
  END IF;
  SELECT name INTO flavor_name FROM flavors WHERE id = moved.flavor_id;
  IF flavor_name IS DISTINCT FROM '${FLAVOR}' THEN RAISE EXCEPTION 'REFUSED: ${WRONG} holds %, not ${FLAVOR}', flavor_name; END IF;
  SELECT count(*) INTO n FROM vessel_fills WHERE from_fill_id = moved.id;
  IF n <> 0 THEN RAISE EXCEPTION 'REFUSED: % part(s) have already been taken out of the fill in ${WRONG}', n; END IF;
  SELECT count(*) INTO n FROM vessel_fill_readings WHERE fill_id = moved.id;
  IF n <> 0 THEN RAISE EXCEPTION 'REFUSED: % reading(s) have been taken on the fill in ${WRONG}', n; END IF;

  -- ${FROM}: the batch it came out of, still there with what was left.
  SELECT * INTO batch FROM vessel_fills WHERE id = moved.from_fill_id;
  IF NOT FOUND OR batch.vessel_id <> src.id OR batch.emptied_at IS NOT NULL OR batch.flavor_id <> moved.flavor_id OR batch.volume_gal IS DISTINCT FROM ${LEFT_GAL} THEN
    RAISE EXCEPTION 'REFUSED: the fill in ${WRONG} did not come out of the batch that ${FROM} still holds ${LEFT_GAL} gal of';
  END IF;
  SELECT count(*) INTO n FROM vessel_fills WHERE vessel_id = src.id AND emptied_at IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: ${FROM} holds % fills', n; END IF;

  -- ${TO}: one fill of the same flavor, as it stood when the gallons went in.
  SELECT count(*) INTO n FROM vessel_fills WHERE vessel_id = dest.id AND emptied_at IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: ${TO} holds % fills, not the one the gallons went in with', n; END IF;
  SELECT * INTO held FROM vessel_fills WHERE vessel_id = dest.id AND emptied_at IS NULL;
  IF held.flavor_id <> moved.flavor_id OR held.volume_gal IS DISTINCT FROM ${HELD_GAL} OR held.kegs IS NOT NULL THEN
    RAISE EXCEPTION 'REFUSED: ${TO} does not hold ${HELD_GAL} gal of ${FLAVOR} (it holds % gal)', held.volume_gal;
  END IF;
  -- The checks the app makes before more goes into a brite (moveFill, joinBrite).
  joined_gal := held.volume_gal + moved.volume_gal;
  IF dest.capacity_gal IS NOT NULL AND joined_gal > dest.capacity_gal THEN RAISE EXCEPTION 'REFUSED: % gal does not fit in ${TO}, which holds % gal', joined_gal, dest.capacity_gal; END IF;
  IF (moved.filled_at AT TIME ZONE '${BREWERY_TZ}')::date < (held.filled_at AT TIME ZONE '${BREWERY_TZ}')::date THEN
    RAISE EXCEPTION 'REFUSED: what is in ${TO} went in on %, after the day of the drain', held.filled_at;
  END IF;

  -- The check-off: one done drain of ${FROM} to ${TO} that recorded the fill in ${WRONG}.
  SELECT count(*) INTO n FROM floor_tasks WHERE fill_id = moved.id;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: % tasks point at the fill in ${WRONG}, not the one check-off', n; END IF;
  SELECT * INTO task FROM floor_tasks WHERE fill_id = moved.id FOR UPDATE;
  IF task.kind <> 'drain' OR task.vessel_id IS DISTINCT FROM src.id OR task.to_vessel_id IS DISTINCT FROM dest.id OR task.done_at IS NULL OR task.production_id IS NOT NULL
     OR task.result->>'toVesselName' IS DISTINCT FROM '${WRONG}' OR (task.result->>'gallons')::numeric IS DISTINCT FROM ${MOVED_GAL} OR task.result ? 'toHeldGallons' THEN
    RAISE EXCEPTION 'REFUSED: the task is not the done drain of ${FROM} to ${TO} that recorded ${MOVED_GAL} gal into ${WRONG} (result %)', task.result;
  END IF;

  SELECT coalesce(sum(volume_gal), 0) INTO total_before FROM vessel_fills WHERE vessel_id IN (src.id, dest.id, wrong.id) AND emptied_at IS NULL;

  -- The moment the gallons went in: the time on the fill, after what was there went in, and
  -- one no other pair of "added" and "carried" rows in ${TO} closed at (joinBrite).
  at_ := greatest(moved.filled_at, held.filled_at + interval '1 millisecond');
  WHILE EXISTS (SELECT 1 FROM vessel_fills WHERE vessel_id = dest.id AND emptied_at = at_ AND outcome IN ('added', 'carried')) LOOP
    at_ := at_ + interval '1 millisecond';
  END LOOP;

  -- The gallons that arrived: the same row, in ${TO}, opened and closed at that moment.
  UPDATE vessel_fills SET vessel_id = dest.id, filled_at = at_, emptied_at = at_, outcome = 'added', updated_at = now() WHERE id = moved.id;
  -- What ${TO} held ends at that moment, keeping what it held.
  UPDATE vessel_fills SET emptied_at = at_, outcome = 'carried', updated_at = now() WHERE id = held.id;
  -- The fill that carries on: both amounts, the first lot's dates, out of the "added" row.
  INSERT INTO vessel_fills (vessel_id, flavor_id, filled_at, brewed_at, volume_gal, volume_gal_in, notes, from_fill_id, created_by_user_id)
  VALUES (dest.id, held.flavor_id, held.filled_at, held.brewed_at, joined_gal, joined_gal,
          nullif(concat_ws(E'\\n', nullif(held.notes, ''), nullif(moved.notes, '')), ''), moved.id, moved.created_by_user_id)
  RETURNING id INTO on_id;
  -- The check-off says where it went and what it went in with, as completeTask writes it.
  UPDATE floor_tasks
  SET fill_id = on_id,
      result = (result - 'toVesselName') || jsonb_build_object('toVesselName', dest.name, 'toHeldGallons', round(held.volume_gal, 1))
  WHERE id = task.id;

  -- After: ${WRONG} empty, ${TO} holding both, ${FROM} as it was, and not a gallon more or less.
  SELECT count(*) INTO n FROM vessel_fills WHERE vessel_id = wrong.id AND emptied_at IS NULL;
  IF n <> 0 THEN RAISE EXCEPTION 'REFUSED: ${WRONG} would still hold % fill(s)', n; END IF;
  SELECT count(*) INTO n FROM vessel_fills WHERE vessel_id = dest.id AND emptied_at IS NULL AND id = on_id AND volume_gal = joined_gal;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: ${TO} would not hold the one fill of % gal', joined_gal; END IF;
  SELECT count(*) INTO n FROM vessel_fills WHERE vessel_id = dest.id AND emptied_at IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: ${TO} would hold % fills', n; END IF;
  SELECT count(*) INTO n FROM vessel_fills WHERE vessel_id = src.id AND emptied_at IS NULL AND id = batch.id AND volume_gal = ${LEFT_GAL};
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: ${FROM} would not hold its ${LEFT_GAL} gal'; END IF;
  SELECT coalesce(sum(volume_gal), 0) INTO total_after FROM vessel_fills WHERE vessel_id IN (src.id, dest.id, wrong.id) AND emptied_at IS NULL;
  IF total_after <> total_before THEN RAISE EXCEPTION 'REFUSED: the three tanks held % gal and would hold %', total_before, total_after; END IF;
  -- The pair the app finds an addition by: one "added" and one "carried" row in ${TO} closed at that instant.
  SELECT count(*) INTO n FROM vessel_fills WHERE vessel_id = dest.id AND emptied_at = at_ AND outcome = 'added' AND id = moved.id;
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: the added row is not in place'; END IF;
  SELECT count(*) INTO n FROM vessel_fills WHERE vessel_id = dest.id AND emptied_at = at_ AND outcome = 'carried';
  IF n <> 1 THEN RAISE EXCEPTION 'REFUSED: % carried rows in ${TO} closed at that instant', n; END IF;

  INSERT INTO ops_events (severity, kind, message, detail, ref_type, ref_id) VALUES (
    'info', 'tank_map.drain_corrected',
    'The drain of ${MOVED_GAL} gal of ${FLAVOR} out of ${FROM} on 2026-12-22 was checked off on 2026-12-24 on a page that had not been reloaded after a deploy, and that page recorded it into ${WRONG}. '
      || 'It went into ${TO}, on top of the ${HELD_GAL} gal there. The tank map now says so: ${TO} holds ' || joined_gal || ' gal, ${WRONG} is empty, ${FROM} holds ${LEFT_GAL} gal as before. '
      || 'Done at the owner''s request on 2026-12-24 by scripts/fix-drain-fv3-to-bt1.mjs.',
    jsonb_build_object('from', '${FROM}', 'to', '${TO}', 'recordedInto', '${WRONG}', 'gallons', moved.volume_gal, 'heldGallons', held.volume_gal,
                       'at', at_, 'addedFillId', moved.id, 'carriedFillId', held.id, 'fillId', on_id),
    'floor_task', task.id);

  IF dry THEN
    RAISE EXCEPTION 'DRY RUN, nothing was changed. It would leave ${FROM} at % gal, ${TO} at % gal and ${WRONG} empty, with the % gal dated %.', batch.volume_gal, joined_gal, moved.volume_gal, at_;
  END IF;
END
$do$;`;

async function report(title) {
  console.log(`\n${title}`);
  const tanks = await run(`
    SELECT v.id, v.name, v.status FROM vessels v WHERE v.name IN ('${FROM}', '${TO}', '${WRONG}') AND v.is_active ORDER BY v.name`);
  for (const t of tanks) {
    const fills = await run(`
      SELECT fl.name AS flavor, f.volume_gal::text AS gal, f.volume_gal_in::text AS gal_in, f.filled_at::text AS filled, f.emptied_at::text AS emptied, f.outcome,
             pv.name AS parent_tank, p.outcome AS parent_outcome, f.updated_at::text AS updated
      FROM vessel_fills f JOIN flavors fl ON fl.id = f.flavor_id LEFT JOIN vessel_fills p ON p.id = f.from_fill_id LEFT JOIN vessels pv ON pv.id = p.vessel_id
      WHERE f.vessel_id = '${t.id}' AND (f.emptied_at IS NULL OR f.emptied_at >= timestamptz '2026-12-17 00:00:00+00')
      ORDER BY f.emptied_at IS NULL, f.emptied_at, f.filled_at, f.outcome`);
    const open = fills.filter((f) => !f.emptied);
    console.log(`  ${t.name}  status ${t.status ?? 'none'}  ${open.length ? open.map((f) => `holds ${f.gal} gal of ${f.flavor}, in since ${f.filled}`).join(' / ') : 'empty'}`);
    for (const f of fills) {
      console.log(`      ${f.emptied ? `${f.outcome}` : 'open'}: ${f.gal} of ${f.gal_in} gal ${f.flavor}, in ${f.filled}${f.emptied ? `, closed ${f.emptied}` : ''}`
        + `${f.parent_tank ? `, out of a fill in ${f.parent_tank}${f.parent_outcome ? ` (${f.parent_outcome})` : ''}` : ''}`);
    }
  }
  const tasks = await run(`
    SELECT t.due_date::text AS due, t.gallons::text AS goal, t.created_at::text AS added, t.done_at::text AS done, t.result, v.name AS tank, tv.name AS to_tank, fv.name AS fill_tank, f.volume_gal::text AS fill_gal
    FROM floor_tasks t JOIN vessels v ON v.id = t.vessel_id LEFT JOIN vessels tv ON tv.id = t.to_vessel_id LEFT JOIN vessel_fills f ON f.id = t.fill_id LEFT JOIN vessels fv ON fv.id = f.vessel_id
    WHERE t.kind = 'drain' AND v.name = '${FROM}' AND t.done_at >= timestamptz '2026-12-24 00:00:00+00' ORDER BY t.done_at`);
  for (const t of tasks) {
    console.log(`  task: drain ${t.tank} to ${t.to_tank ?? 'no brite named'}, goal ${t.goal ?? 'all'} gal, due ${t.due}, done ${t.done}, recorded ${JSON.stringify(t.result)}, points at a fill of ${t.fill_gal ?? '?'} gal in ${t.fill_tank ?? 'no tank'}`);
  }
  if (!tasks.length) console.log('  task: none done since 2026-12-24');
  const events = await run(`SELECT created_at::text AS at, message FROM ops_events WHERE kind = 'tank_map.drain_corrected' ORDER BY created_at`);
  for (const e of events) console.log(`  site event (${e.at}): ${e.message}`);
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
