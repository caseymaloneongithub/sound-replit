-- The refunds of the four retail orders that were cancelled before the site kept a record
-- of a cancellation's refund (170f50e, 2026-12-22). Each was cancelled with "Cancel Order
-- with Refund" and Stripe refunded it in full a second later. The site wrote nothing down,
-- so the customer's page says it has no refund on record for the order.
--
-- Read in the Stripe dashboard on 2026-12-23, with the owner signed in: one refund on each
-- payment, for the whole payment. The ids and the moments below are Stripe's. The owner,
-- asked whether to put them on record: "Record them".
--
-- Each row is the one cancellationRefundMade (server/refund-failures.ts) writes today:
-- kind 'cancellation', done, key cancel-refund:<refund id>, completed_at the moment Stripe
-- made the refund, and nobody named as having cancelled, since that was never recorded.
-- The orders themselves are left alone: none was ever edited, so none carries a stored
-- paid amount, and each already reads as nothing kept.
--
-- Safe to run twice: a refund that has its row is skipped. An order that isn't there, isn't
-- cancelled, was paid by another payment or doesn't come to the refund gets no row.
--
-- Run on the live database on 2026-12-24, once the build that has 170f50e was live (the
-- first build that lists these rows): four rows, $309.86. Running it again changes nothing.
--   node --env-file=.env scripts/run-sql.mjs scripts/record-old-cancellation-refunds.sql --prod
INSERT INTO retail_order_refunds (order_id, kind, amount, idempotency_key, stripe_refund_id, status, completed_at)
SELECT o.id, 'cancellation', v.amount, 'cancel-refund:' || v.refund_id, v.refund_id, 'done', v.refunded_at
FROM (VALUES
  ('0e915fb6-e505-4c57-a636-72790ac45822', 'RO-000073',    'pi_3UAXYdJWg1FJHFdu1NbYwo7B', 're_3UAXYdJWg1FJHFdu1FiqHEgD', 198.63, '2026-08-31 17:07:02+00'::timestamptz),
  ('7df0d2d6-8fad-463d-9026-d8a257ae377b', 'RO-2026-0008', 'pi_3UTRJSJWg1FJHFdu1IKJzoG8', 're_3UTRJSJWg1FJHFdu1hd6cvUA',  39.73, '2026-10-22 22:34:47+00'::timestamptz),
  ('a61837fa-ddcf-4535-9b3b-feb61c602e0e', 'RO-000102',    'pi_3UViRrJWg1FJHFdu0JfMiD6V', 're_3UViRrJWg1FJHFdu0whqqB9n',  35.75, '2026-10-29 15:35:15+00'::timestamptz),
  ('8b8da12b-f2f9-4d8f-8d01-fa9961ff75f8', 'RO-000110',    'pi_3UbQrFJWg1FJHFdu1SgQkLv6', 're_3UbQrFJWg1FJHFdu1w7YF6L2',  35.75, '2026-12-04 16:26:36+00'::timestamptz)
) AS v(order_id, order_number, payment_intent, refund_id, amount, refunded_at)
JOIN retail_orders o ON o.id = v.order_id
WHERE o.order_number = v.order_number
  AND o.status = 'cancelled'
  AND o.stripe_payment_intent_id = v.payment_intent
  AND o.total_amount = v.amount
  AND NOT EXISTS (
    SELECT 1 FROM retail_order_refunds r
    WHERE r.order_id = o.id AND r.kind = 'cancellation' AND r.stripe_refund_id = v.refund_id
  )
ON CONFLICT (idempotency_key) DO NOTHING;
