-- When a tank was last cleaned (owner, 2026-12-11: "cleaning a fermenter probably takes an
-- hour, maybe 90 minutes, so we want to minimize that. We should do it anyway every 4th batch
-- or so. We might want to display how many batches have gone in since cleaning"). A tank's
-- status says "clean" only until the next status replaces it, so the day it was cleaned is
-- kept in a column of its own, set from now on whenever a tank is marked clean: on the
-- checklist, in its dialog, or as what a batch leaves it as. The count of batches since is
-- worked out from the fills (shared/tank-map.ts countSinceCleaning).
--
-- Filled in here from what is on record: a tank marked clean now was cleaned when it was
-- marked, and a Clean task checked off says when. A tank with neither stays empty, and its
-- count runs from its last change of flavor, or from its first batch on the map. An admin
-- can type the day in the tank's settings. Rerunnable: a day already there is left alone.
--   node --env-file=.env --env-file=.env.local scripts/run-sql.mjs scripts/migrate-vessel-cleaned-at.sql
--   node --env-file=.env scripts/run-sql.mjs scripts/migrate-vessel-cleaned-at.sql --prod
-- On prod, run it BEFORE the build that reads the column goes live: every read of the tanks
-- names it. The build running before that never looks at it.
ALTER TABLE vessels ADD COLUMN IF NOT EXISTS cleaned_at TIMESTAMPTZ;

UPDATE vessels v
SET cleaned_at = x.at
FROM (
  SELECT v2.id,
    greatest(
      CASE WHEN v2.status = 'clean' THEN v2.status_at END,
      (SELECT max(t.done_at) FROM floor_tasks t WHERE t.kind = 'clean' AND t.vessel_id = v2.id AND t.done_at IS NOT NULL)
    ) AS at
  FROM vessels v2
) x
WHERE x.id = v.id AND v.cleaned_at IS NULL AND x.at IS NOT NULL;
