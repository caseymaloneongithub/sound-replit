-- Receiving part of a purchase order (owner, 2026-12-08: "need to be able to mark purchase
-- orders partially received"). Each delivery against a line is a receipt with its own
-- amount and time, and added that amount to stock. A line closes when its receipts cover
-- what was ordered, or when someone says the rest isn't coming. Rerunnable.

CREATE TABLE IF NOT EXISTS order_material_receipts (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  line_id varchar NOT NULL REFERENCES order_materials(id) ON DELETE CASCADE,
  units numeric(16, 6) NOT NULL CHECK (units > 0),
  received_at timestamptz NOT NULL DEFAULT now(),
  received_by_user_id varchar REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS order_material_receipts_line_idx ON order_material_receipts (line_id);
CREATE INDEX IF NOT EXISTS order_material_receipts_received_at_idx ON order_material_receipts (received_at);

-- When a line was closed with less received than ordered: the rest isn't coming.
ALTER TABLE order_materials ADD COLUMN IF NOT EXISTS closed_short_at timestamptz;

-- Lines marked received before receipts existed get one receipt for the whole line, under
-- the line's own id, so a count typed in afterwards knows it by the same key as before. It
-- is dated when the line was marked, else when its order was delivered, else ordered.
-- The server repeats these two statements when it starts (storage.adoptWholeLineReceipts),
-- for lines the previous version marked or unmarked between this migration and the deploy.
INSERT INTO order_material_receipts (id, line_id, units, received_at)
SELECT om.id, om.id, om.units,
  coalesce(om.delivered_at, mo.date_delivered, mo.date_ordered) AT TIME ZONE 'UTC'
FROM order_materials om
JOIN material_orders mo ON mo.id = om.order_id
WHERE om.delivered AND om.closed_short_at IS NULL AND om.units > 0
  AND NOT EXISTS (SELECT 1 FROM order_material_receipts r WHERE r.line_id = om.id)
ON CONFLICT (id) DO NOTHING;

-- A whole-line receipt whose line the previous version has since marked not received.
DELETE FROM order_material_receipts r
USING order_materials om
WHERE r.id = r.line_id AND om.id = r.line_id AND NOT om.delivered;
