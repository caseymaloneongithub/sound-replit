-- Coupon codes for one-time retail orders (owner, 2026-12-07: "Can we add a coupon code for
-- retail sales? Only visible when a code is active."). A code takes a percent or a dollar
-- amount off the products in a one-time web order: never keg deposits, shipping or a
-- subscription. Sales tax is charged on the price after the discount. The checkout keeps
-- the code and the discount on its snapshot, and the order keeps them for good, so an edit,
-- a refund or a report works from what was charged. See shared/retail-coupons.ts and
-- server/retail-coupons.ts. Rerunnable.
CREATE TABLE IF NOT EXISTS retail_coupons (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL,
  kind text NOT NULL,
  value numeric(10,2) NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  starts_on date,
  ends_on date,
  max_uses integer,
  once_per_customer boolean NOT NULL DEFAULT false,
  min_subtotal numeric(10,2),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by_user_id varchar REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT retail_coupons_kind CHECK (kind IN ('percent', 'amount')),
  CONSTRAINT retail_coupons_value CHECK (value > 0 AND (kind <> 'percent' OR value <= 100)),
  CONSTRAINT retail_coupons_code CHECK (code ~ '^[A-Z0-9_-]{3,32}$'),
  CONSTRAINT retail_coupons_max_uses CHECK (max_uses IS NULL OR max_uses > 0),
  CONSTRAINT retail_coupons_min_subtotal CHECK (min_subtotal IS NULL OR min_subtotal >= 0),
  CONSTRAINT retail_coupons_dates CHECK (starts_on IS NULL OR ends_on IS NULL OR ends_on >= starts_on)
);
CREATE UNIQUE INDEX IF NOT EXISTS retail_coupons_code_uq ON retail_coupons (code);

-- The order keeps the code as charged: its kind and value, so an edit can work the discount
-- out again on a new subtotal, and the dollar amount taken off.
ALTER TABLE retail_orders ADD COLUMN IF NOT EXISTS coupon_id varchar REFERENCES retail_coupons(id);
ALTER TABLE retail_orders ADD COLUMN IF NOT EXISTS coupon_code text;
ALTER TABLE retail_orders ADD COLUMN IF NOT EXISTS coupon_kind text;
ALTER TABLE retail_orders ADD COLUMN IF NOT EXISTS coupon_value numeric(10,2);
ALTER TABLE retail_orders ADD COLUMN IF NOT EXISTS discount_amount numeric(10,2) NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS retail_orders_coupon_idx ON retail_orders (coupon_id) WHERE coupon_id IS NOT NULL;

-- The checkout snapshot carries the code the customer applied, the way it carries shipping.
ALTER TABLE retail_checkout_sessions ADD COLUMN IF NOT EXISTS coupon_id varchar;
ALTER TABLE retail_checkout_sessions ADD COLUMN IF NOT EXISTS coupon_code text;
ALTER TABLE retail_checkout_sessions ADD COLUMN IF NOT EXISTS coupon_kind text;
ALTER TABLE retail_checkout_sessions ADD COLUMN IF NOT EXISTS coupon_value numeric(10,2);
ALTER TABLE retail_checkout_sessions ADD COLUMN IF NOT EXISTS discount_cents integer NOT NULL DEFAULT 0;
