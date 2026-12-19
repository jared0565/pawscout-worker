-- Order flow part 1b (owner 2026-12-18). Adds only: the version before runs
-- unchanged on this table.
-- claimed_until: one actor at a time on an order. The 15 minute order run
-- writes it when it takes a queued order; a cancel-and-refund step writes it
-- while it works, and must still hold it to write anything else.
ALTER TABLE orders ADD COLUMN claimed_until TEXT;
-- When the owner's cancel and refund began, and when the cancel was sent to
-- Shopify. The ending's own state: kept on the row, not in the trail, because
-- a trail write can be refused.
ALTER TABLE orders ADD COLUMN decline_started_at TEXT;
ALTER TABLE orders ADD COLUMN cancel_sent_at TEXT;
