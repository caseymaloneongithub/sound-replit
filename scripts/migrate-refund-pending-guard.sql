-- The one-refund-in-flight guard covers only the app's own refund operations (review,
-- 2026-12-07). Refunds made in Stripe outside the app (kind 'stripe') are recorded pending
-- while Stripe works on them, and two of those, or one of those and a deposit or
-- difference refund from the app, may be pending on an order at the same time; the old
-- index refused the second. The app still has at most one operation of its own in flight
-- per order. See server/refund-notices.ts and server/retail-order-edits.ts. Rerunnable.
DROP INDEX IF EXISTS retail_order_refunds_one_pending_idx;
CREATE UNIQUE INDEX IF NOT EXISTS retail_order_refunds_one_app_pending_idx
  ON retail_order_refunds(order_id) WHERE status = 'pending' AND kind <> 'stripe';
