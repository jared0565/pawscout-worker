-- Sales invoices (owner 2026-12-01): one invoice per paid order, as a PDF,
-- for the customer and for the shop's own records.
--
-- sales_invoices is the shop's copy. data_json is the whole invoice as it was
-- issued (seller details, addresses, lines, totals), frozen: the PDF is
-- written from it on demand and is the same document every time, so a later
-- change to the order or to the seller details never rewrites an invoice that
-- already exists. One invoice per order; the number is the order name with
-- INV- in front.
--
-- sent_at / sent_to / resend_id record the one email that carried the
-- customer's copy. They stay NULL until the owner sends it from the console.
--
-- It holds the customer's name, address and email, so it is erased with its
-- order on customers/redact and with the shop on shop/redact
-- (TenantStore.redactOrders / redactShop).
CREATE TABLE sales_invoices (
  shop             TEXT NOT NULL,
  shopify_order_id TEXT NOT NULL,
  invoice_number   TEXT NOT NULL,
  order_name       TEXT NOT NULL,
  issued_at        TEXT NOT NULL,
  total            REAL NOT NULL,
  currency         TEXT NOT NULL,
  data_json        TEXT NOT NULL,
  sent_at          TEXT,
  sent_to          TEXT,
  resend_id        TEXT,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (shop, shopify_order_id)
);
CREATE UNIQUE INDEX idx_sales_invoices_number ON sales_invoices (shop, invoice_number);

-- Who the invoice is from. The owner enters this in the console; it is never
-- read from Shopify, whose billing address is the owner's private one.
CREATE TABLE sales_invoice_seller (
  shop       TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  address    TEXT NOT NULL,
  email      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
