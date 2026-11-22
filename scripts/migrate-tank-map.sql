-- Tank map (2026-11-16): the brewhouse's vessels and what is in them. See
-- shared/schema.ts (vessels, vessel_fills) and shared/tank-map.ts. Rerunnable:
--   node --env-file=.env --env-file=.env.local scripts/run-sql.mjs scripts/migrate-tank-map.sql
--   node --env-file=.env scripts/run-sql.mjs scripts/migrate-tank-map.sql --prod
CREATE TABLE IF NOT EXISTS vessels (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  kind text NOT NULL,
  capacity_gal numeric(6,2),
  shape text,
  display_order integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- How a vessel is drawn: 'conical' | 'pot' | 'tote' (owner, 2026-11-16: "Our brite tanks are
-- conical. Our small fermenters are pots. The large fermenter is an IBC tote.").
ALTER TABLE vessels ADD COLUMN IF NOT EXISTS shape text;
-- What an empty tank is good for (owner, 2026-11-22: "Clean, with {{flavor}} starter, Needs
-- cleaning"): 'clean' | 'starter' (with its flavor) | 'needs_cleaning', null until someone says.
ALTER TABLE vessels ADD COLUMN IF NOT EXISTS status text;
ALTER TABLE vessels ADD COLUMN IF NOT EXISTS starter_flavor_id varchar REFERENCES flavors(id);
ALTER TABLE vessels ADD COLUMN IF NOT EXISTS status_at timestamptz;
CREATE TABLE IF NOT EXISTS vessel_fills (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  vessel_id varchar NOT NULL REFERENCES vessels(id),
  flavor_id varchar NOT NULL REFERENCES flavors(id),
  filled_at timestamptz NOT NULL DEFAULT now(),
  brewed_at timestamptz,
  volume_gal numeric(6,2),
  kegs integer,
  volume_gal_in numeric(6,2),
  kegs_in integer,
  notes text,
  emptied_at timestamptz,
  outcome text,
  from_fill_id varchar REFERENCES vessel_fills(id),
  created_by_user_id varchar REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vessel_fills_open_idx ON vessel_fills(vessel_id) WHERE emptied_at IS NULL;
CREATE INDEX IF NOT EXISTS vessel_fills_activity_idx ON vessel_fills(greatest(filled_at, coalesce(emptied_at, filled_at)) DESC);
-- Gallons, not barrels (owner, 2026-11-16: "Let's go with gallons"). The first cut kept
-- barrels in capacity_bbl / volume_bbl / volume_bbl_in; a database that still has those
-- columns gets them renamed and converted once, at 31 gallons to the barrel.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'vessels' AND column_name = 'capacity_bbl') THEN
    ALTER TABLE vessels RENAME COLUMN capacity_bbl TO capacity_gal;
    UPDATE vessels SET capacity_gal = round(capacity_gal * 31, 2);
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'vessel_fills' AND column_name = 'volume_bbl') THEN
    ALTER TABLE vessel_fills RENAME COLUMN volume_bbl TO volume_gal;
    UPDATE vessel_fills SET volume_gal = round(volume_gal * 31, 2);
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'vessel_fills' AND column_name = 'volume_bbl_in') THEN
    ALTER TABLE vessel_fills RENAME COLUMN volume_bbl_in TO volume_gal_in;
    UPDATE vessel_fills SET volume_gal_in = round(volume_gal_in * 31, 2);
  END IF;
END $$;
-- The amount as it went in, kept while volume_gal / kegs shrink as parts move on or leave.
ALTER TABLE vessel_fills ADD COLUMN IF NOT EXISTS volume_gal_in numeric(6,2);
ALTER TABLE vessel_fills ADD COLUMN IF NOT EXISTS kegs_in integer;
UPDATE vessel_fills SET volume_gal_in = volume_gal, kegs_in = kegs WHERE volume_gal_in IS NULL AND kegs_in IS NULL;
-- The brewhouse as the owner described it (2026-11-16): four fermenters in a square, the
-- 10 bbl IBC tote top-left (FV1) and three 7 bbl pots; three 10 bbl conical brite tanks
-- in an L to their left; the keg fridge to the right. Sizes are what counts as full, in
-- gallons, as the owner gave them (2026-11-16): the tote 500 to the top, the pots 260, the
-- brites 310 (10 bbl, their max fill with headspace). Names, sizes and shapes can be
-- changed on the page by an admin.
INSERT INTO vessels (id, name, kind, capacity_gal, shape, display_order) VALUES
  ('fv1', 'FV1', 'fermenter', 500, 'tote', 1),
  ('fv2', 'FV2', 'fermenter', 260, 'pot', 2),
  ('fv3', 'FV3', 'fermenter', 260, 'pot', 3),
  ('fv4', 'FV4', 'fermenter', 260, 'pot', 4),
  ('bt1', 'BT1', 'brite', 310, 'conical', 1),
  ('bt2', 'BT2', 'brite', 310, 'conical', 2),
  ('bt3', 'BT3', 'brite', 310, 'conical', 3),
  ('fridge', 'Fridge', 'fridge', NULL, NULL, 1)
ON CONFLICT (id) DO NOTHING;
UPDATE vessels SET shape = CASE WHEN kind = 'brite' THEN 'conical' WHEN capacity_gal >= 300 THEN 'tote' ELSE 'pot' END
  WHERE shape IS NULL AND kind <> 'fridge';
-- Earlier seeds had the tote at 310 and then 330, and the pots at 217 (7 bbl at 31). Corrected
-- once each, while a vessel still carries an old figure.
UPDATE vessels SET capacity_gal = 500 WHERE id = 'fv1' AND shape = 'tote' AND capacity_gal IN (310, 330);
UPDATE vessels SET capacity_gal = 260 WHERE kind = 'fermenter' AND shape = 'pot' AND capacity_gal = 217;

-- The Brewing and Production tabs (owner, 2026-11-22).
-- How much starter a tank holds, when a batch left a known amount behind.
ALTER TABLE vessels ADD COLUMN IF NOT EXISTS starter_gal numeric(6,2);
-- The fridge holds half-barrels and sixtels: 'half' | 'sixth'; null reads as half.
ALTER TABLE vessel_fills ADD COLUMN IF NOT EXISTS keg_size text;
-- Readings taken on a batch: pH, and total sugar in grams per litre.
CREATE TABLE IF NOT EXISTS vessel_fill_readings (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  fill_id varchar NOT NULL REFERENCES vessel_fills(id) ON DELETE CASCADE,
  taken_at timestamptz NOT NULL DEFAULT now(),
  ph numeric(4,2),
  sugar_gl numeric(6,2),
  note text,
  created_by_user_id varchar REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vessel_fill_readings_fill_idx ON vessel_fill_readings(fill_id, taken_at);
-- The week's work on the floor: brew, drain, can, keg, clean, and anything else the owner
-- lists. Checking one off records the tank event and the inventory production it stands for.
CREATE TABLE IF NOT EXISTS floor_tasks (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  due_date date NOT NULL,
  kind text NOT NULL,
  area text NOT NULL,
  vessel_id varchar REFERENCES vessels(id),
  to_vessel_id varchar REFERENCES vessels(id),
  flavor_id varchar REFERENCES flavors(id),
  gallons numeric(7,2),
  cases integer,
  half_barrels integer,
  sixtels integer,
  title text,
  notes text,
  display_order integer NOT NULL DEFAULT 0,
  done_at timestamptz,
  done_by_user_id varchar REFERENCES users(id),
  result jsonb,
  fill_id varchar REFERENCES vessel_fills(id) ON DELETE SET NULL,
  production_id varchar REFERENCES productions(id) ON DELETE SET NULL,
  created_by_user_id varchar REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS floor_tasks_due_idx ON floor_tasks(due_date);
-- A Keg recipe per flavor, feeding its sixth-barrel keg stock, so that kegging is a production
-- the way canning is (there was none: keg stock only ever went down). No materials yet; the
-- owner can add caps or tags on the Recipes page. Skipped where a recipe already feeds the keg.
INSERT INTO processes (title, unit, standard_batch, flavor_id, finished_product_id, is_active)
SELECT 'Keg:' || f.name, 'keg', 1, f.id, p.id, true
FROM products p
JOIN flavors f ON f.id = p.flavor_id
WHERE p.container = 'keg-sixth' AND p.is_active AND f.is_active AND f.name <> 'Mixed'
  AND NOT EXISTS (
    SELECT 1 FROM processes x
    WHERE x.deleted_at IS NULL AND (x.finished_product_id = p.id OR (x.flavor_id = f.id AND x.title ILIKE 'keg%'))
  );
