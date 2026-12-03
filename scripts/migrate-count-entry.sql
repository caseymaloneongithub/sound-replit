-- Entering a whole materials count on one screen (owner, 2026-12-03; see
-- shared/material-count.ts). A count is typed in after it was taken, so two things
-- need a time they didn't have. Rerunnable.

-- When a purchase-order line was marked received, so the deliveries marked since a
-- count can be listed and kept on top of it or left to it. Lines received before this
-- column existed have no time and are never listed.
ALTER TABLE order_materials ADD COLUMN IF NOT EXISTS delivered_at timestamp;

-- When the shelves were counted, for a count recorded afterwards. Null means the moment
-- it was recorded, which is what every earlier row is.
ALTER TABLE material_stock_adjustments ADD COLUMN IF NOT EXISTS counted_at timestamp;
