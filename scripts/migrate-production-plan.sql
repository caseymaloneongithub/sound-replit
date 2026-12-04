-- The production plan (owner, 2026-12-03: "I want the planning page to be a separate admin
-- only page with the option to tweak it and deploy to the tank map"). The settings are one
-- row; each weekly cycle keeps its lines as last saved; deploying a cycle turns its lines
-- into floor tasks marked with the cycle's brew day, so deploying it again replaces the
-- ones that aren't done. See shared/production-plan.ts. Rerunnable.
CREATE TABLE IF NOT EXISTS production_plan_settings (
  id text PRIMARY KEY,
  settings jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by_user_id varchar REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS production_plan_cycles (
  brew_date date PRIMARY KEY,
  lines jsonb NOT NULL,
  deployed_at timestamptz,
  deployed_by_user_id varchar REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by_user_id varchar REFERENCES users(id)
);

ALTER TABLE floor_tasks ADD COLUMN IF NOT EXISTS plan_brew_date date;
CREATE INDEX IF NOT EXISTS floor_tasks_plan_brew_date_idx ON floor_tasks (plan_brew_date) WHERE plan_brew_date IS NOT NULL;
