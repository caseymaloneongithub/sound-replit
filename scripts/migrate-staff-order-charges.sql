-- A retail order placed by staff and charged to the customer's card on file (owner,
-- 2026-12-03: "We want to be able to place it on their behalf and have it charge").
-- Each attempt is written here BEFORE Stripe is asked, with the order exactly as it
-- will be created, and the order row is made only once the charge has succeeded. The
-- attempt's id is also the stem of the Stripe idempotency key, so asking again about
-- the same attempt can never charge twice. See server/staff-order-charge.ts. Rerunnable.
CREATE TABLE IF NOT EXISTS retail_staff_charges (
  id varchar PRIMARY KEY,
  user_id varchar NOT NULL REFERENCES users(id),
  staff_user_id varchar REFERENCES users(id),
  stripe_customer_id text NOT NULL,
  stripe_payment_method_id text NOT NULL,
  card_label text NOT NULL,
  amount_cents integer NOT NULL,
  snapshot jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  stripe_payment_intent_id text,
  order_id varchar REFERENCES retail_orders(id),
  failure text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT retail_staff_charges_status CHECK (status IN ('pending', 'succeeded', 'failed', 'uncertain'))
);
CREATE INDEX IF NOT EXISTS retail_staff_charges_user_idx ON retail_staff_charges (user_id, created_at DESC);
