-- Coupon codes, second step (owner, 2026-12-07: "Can we decide which products the codes apply
-- to? Can we have an option to have it apply to the first subscription order?").
-- A code can name the products it takes money off (none named = every product), and says
-- where it works: one-time orders, a new subscription's first order, or both. A subscription
-- keeps the code its first order was charged with, so a retried signup charges the same
-- amount. See shared/retail-coupons.ts and server/retail-coupons.ts. Rerunnable.
ALTER TABLE retail_coupons ADD COLUMN IF NOT EXISTS product_ids text[];
ALTER TABLE retail_coupons ADD COLUMN IF NOT EXISTS for_one_time boolean NOT NULL DEFAULT true;
ALTER TABLE retail_coupons ADD COLUMN IF NOT EXISTS for_first_subscription boolean NOT NULL DEFAULT false;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retail_coupons_works_somewhere') THEN
    ALTER TABLE retail_coupons ADD CONSTRAINT retail_coupons_works_somewhere CHECK (for_one_time OR for_first_subscription);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retail_coupons_products_named') THEN
    ALTER TABLE retail_coupons ADD CONSTRAINT retail_coupons_products_named CHECK (product_ids IS NULL OR cardinality(product_ids) > 0);
  END IF;
END $$;

-- The products the code covered, as charged, so the webhook and later edits take it off the
-- same lines.
ALTER TABLE retail_checkout_sessions ADD COLUMN IF NOT EXISTS coupon_product_ids text[];
ALTER TABLE retail_orders ADD COLUMN IF NOT EXISTS coupon_product_ids text[];

-- The code a subscription's first order was charged with. Renewals never use it.
ALTER TABLE retail_subscriptions ADD COLUMN IF NOT EXISTS first_coupon_id varchar REFERENCES retail_coupons(id);
ALTER TABLE retail_subscriptions ADD COLUMN IF NOT EXISTS first_coupon_code text;
ALTER TABLE retail_subscriptions ADD COLUMN IF NOT EXISTS first_coupon_kind text;
ALTER TABLE retail_subscriptions ADD COLUMN IF NOT EXISTS first_coupon_value numeric(10,2);
ALTER TABLE retail_subscriptions ADD COLUMN IF NOT EXISTS first_coupon_product_ids text[];
