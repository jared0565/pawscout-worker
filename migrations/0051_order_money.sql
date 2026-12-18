-- "See the money" (order flow part 1a, owner 2026-12-17).
--
-- One row per order: what Shopify says about its money, what CJ quoted and
-- billed, and the profit sum worked out from them. Read and shown only:
-- nothing acts on this table yet. It holds no name, address, email or phone.
-- next_read_at is also the claim: a run that reads an order pushes it into
-- the future in the same statement that checks it is due, so two runs at
-- once cannot both read one order.
CREATE TABLE order_money (
  shop             TEXT NOT NULL,
  shopify_order_id TEXT NOT NULL,
  facts_json       TEXT,
  facts_at         TEXT,
  cj_quote_json    TEXT,
  cj_bill_json     TEXT,
  cj_bill_at       TEXT,
  sum_json         TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_read_at     TEXT,
  done             INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (shop, shopify_order_id)
);
