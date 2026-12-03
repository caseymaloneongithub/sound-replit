-- Wave's "Income By Customer" report, kept so sales reports can count what was
-- invoiced in Wave before the app took over invoicing on 2026-08-30 (owner,
-- 2026-12-03: "Please store this in our database for integration into sales reports.
-- We don't have the product mix, but it does have dollar amounts"). One row is one
-- customer line of one report; a report is a date range, and Wave gives a total for
-- the range, with no dates and no products. Filled by scripts/import-wave-income.mjs.
-- invoiced_through is the last day any of a report's invoices can carry when that is
-- earlier than the range's end: the 2026 report runs to its export day, but Wave
-- issued nothing after 2026-08-30. Rerunnable.
CREATE TABLE IF NOT EXISTS wave_customer_income (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  period_start date NOT NULL,
  period_end date NOT NULL,
  invoiced_through date,
  customer_name text NOT NULL,
  customer_id varchar REFERENCES wholesale_customers(id) ON DELETE SET NULL,
  location_id varchar REFERENCES wholesale_locations(id) ON DELETE SET NULL,
  invoiced numeric(12,2) NOT NULL,
  paid numeric(12,2) NOT NULL,
  source_file text NOT NULL,
  imported_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT wave_customer_income_period_customer UNIQUE (period_start, customer_name),
  CONSTRAINT wave_customer_income_period_order CHECK (period_end >= period_start),
  CONSTRAINT wave_customer_income_through_in_period CHECK (invoiced_through IS NULL OR (invoiced_through >= period_start AND invoiced_through <= period_end))
);
