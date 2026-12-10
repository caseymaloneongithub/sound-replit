-- The small pots (owner, 2026-12-10: "We also have 3 45 gallon pots used mostly for brewing
-- Hummingbrew for 1/6 barrels and used as starter for other flavors"). Three more fermenters
-- on the tank map, 45 gal each, drawn as pots, listed after FV1 to FV4. No new column: a
-- fermenter under 100 gal is a small pot (shared/tank-map.ts isSmallPot), which gives it its
-- own row on the Brewing tab and keeps it out of the production plan. Names and sizes can be
-- changed on the page by an admin. Rerunnable.
--   node --env-file=.env --env-file=.env.local scripts/run-sql.mjs scripts/migrate-small-pots.sql
--   node --env-file=.env scripts/run-sql.mjs scripts/migrate-small-pots.sql --prod
-- On prod, run it once the build that knows small pots is live. An older build takes them
-- for three more of the plan's fermenters and proposes 45 gal batches into the brites.
INSERT INTO vessels (id, name, kind, capacity_gal, shape, display_order) VALUES
  ('pot1', 'Pot 1', 'fermenter', 45, 'pot', 5),
  ('pot2', 'Pot 2', 'fermenter', 45, 'pot', 6),
  ('pot3', 'Pot 3', 'fermenter', 45, 'pot', 7)
ON CONFLICT (id) DO NOTHING;
