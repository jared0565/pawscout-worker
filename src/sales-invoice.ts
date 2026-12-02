import type { AdminGraphql } from './shopify-admin';
import { sendEmail } from './email';
import { defaultFetch } from './safe-fetch';
import { PdfDoc, wrapText, type PdfPage } from './pdf';

// Sales invoice (owner 2026-12-01): one invoice per paid order, as a PDF, for
// the customer and for the shop's own records.
//
// The shop's copy is the row in sales_invoices: the invoice exactly as issued,
// frozen as JSON. The PDF is written from that record on demand and is the
// same document every time, so the customer's copy and the shop's copy cannot
// differ, and a later change to the order or to the seller details never
// rewrites an invoice that already exists.
//
// The shop is not VAT registered (owner 2026-12-01): no invoice shows VAT, and
// an order Shopify charged tax on gets no invoice at all, because an invoice
// with no tax line would misstate it. Every figure printed is Shopify's own,
// and figures that do not add up to the order total are never printed.
//
// The customer's copy is emailed only when the owner asks, and only once.

export interface InvoiceSeller { name: string; address: string; email: string }
export interface InvoiceParty { name: string; lines: string[] }
export interface InvoiceLine { title: string; variant: string; quantity: number; unitPrice: number; amount: number }
export interface InvoiceData {
  invoiceNumber: string;
  orderName: string;
  orderDate: string; // ISO, when the order was placed
  issuedAt: string; // ISO, when the invoice was made
  currency: string;
  seller: { name: string; addressLines: string[]; email: string };
  customerEmail: string; // '' when Shopify holds none
  billTo: InvoiceParty | null;
  shipTo: InvoiceParty | null;
  lines: InvoiceLine[];
  itemsTotal: number;
  discount: number;
  shipping: number;
  total: number;
}

export const SALES_INVOICE_QUERY = `query pawscoutSalesInvoice($id: ID!) {
  order(id: $id) {
    name
    createdAt
    email
    cancelledAt
    displayFinancialStatus
    currencyCode
    totalDiscountsSet { shopMoney { amount } }
    totalShippingPriceSet { shopMoney { amount } }
    totalTaxSet { shopMoney { amount } }
    totalPriceSet { shopMoney { amount } }
    billingAddress { name address1 address2 city province zip country }
    shippingAddress { name address1 address2 city province zip country }
    lineItems(first: 100) {
      nodes {
        title
        variantTitle
        quantity
        originalUnitPriceSet { shopMoney { amount } }
        originalTotalSet { shopMoney { amount } }
      }
    }
  }
}`;

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
/** The shop-currency amount of a Shopify money bag; 0 when absent or unreadable. */
function amount(bag: unknown): number {
  const n = Number(((bag as { shopMoney?: { amount?: unknown } } | null)?.shopMoney?.amount) ?? 0);
  return Number.isFinite(n) ? round2(n) : 0;
}
function party(a: unknown): InvoiceParty | null {
  if (!a || typeof a !== 'object') return null;
  const r = a as Record<string, unknown>;
  const lines = [r.address1, r.address2, r.city, r.province, r.zip, r.country].map(str).filter(Boolean);
  const name = str(r.name);
  return name || lines.length ? { name, lines } : null;
}

/** The invoice number for an order: its name with INV- in front, letters and
 *  digits only ('#1004' gives 'INV-1004'). '' when the order has no name. */
export function invoiceNumber(orderName: string): string {
  const id = orderName.replace(/[^A-Za-z0-9]/g, '');
  return id ? `INV-${id}` : '';
}

export type InvoiceRead = { ok: true; data: InvoiceData } | { ok: false; error: string };

/** Turn Shopify's order into the invoice record, or say why no invoice can be
 *  made. Pure: `order` is the `order` node of SALES_INVOICE_QUERY. */
export function buildInvoiceData(order: Record<string, unknown> | null, seller: InvoiceSeller, issuedAt: string): InvoiceRead {
  if (!order) return { ok: false, error: 'This order was not found in Shopify.' };
  const orderName = str(order.name);
  const number = invoiceNumber(orderName);
  if (!number) return { ok: false, error: 'Shopify gave no order number for this order, so no invoice was made.' };
  if (order.cancelledAt) return { ok: false, error: 'This order is cancelled in Shopify, so no invoice was made.' };
  const status = str(order.displayFinancialStatus);
  if (status !== 'PAID') {
    return { ok: false, error: `This order is not paid in Shopify (it shows ${status || 'no payment status'}), so no invoice was made.` };
  }

  const nodes = ((order.lineItems as { nodes?: Record<string, unknown>[] } | null)?.nodes) ?? [];
  const lines: InvoiceLine[] = nodes.map((n) => {
    const variant = str(n.variantTitle);
    return {
      title: str(n.title),
      variant: variant === 'Default Title' ? '' : variant,
      quantity: Number(n.quantity) || 0,
      unitPrice: amount(n.originalUnitPriceSet),
      amount: amount(n.originalTotalSet)
    };
  });
  if (!lines.length) return { ok: false, error: 'Shopify shows no items on this order, so no invoice was made.' };

  if (amount(order.totalTaxSet) > 0) {
    return { ok: false, error: 'Shopify charged tax on this order, and the invoice has no line for it, so no invoice was made.' };
  }
  const itemsTotal = round2(lines.reduce((s, l) => s + l.amount, 0));
  const discount = amount(order.totalDiscountsSet);
  const shipping = amount(order.totalShippingPriceSet);
  const total = amount(order.totalPriceSet);
  if (Math.abs(round2(itemsTotal - discount + shipping) - total) > 0.005) {
    return { ok: false, error: 'The items, discount and delivery on this order do not add up to its total, so no invoice was made.' };
  }

  return {
    ok: true,
    data: {
      invoiceNumber: number,
      orderName,
      orderDate: str(order.createdAt),
      issuedAt,
      currency: str(order.currencyCode) || 'GBP',
      seller: { name: seller.name, addressLines: seller.address.split('\n').map((l) => l.trim()).filter(Boolean), email: seller.email },
      customerEmail: str(order.email),
      billTo: party(order.billingAddress),
      shipTo: party(order.shippingAddress),
      lines,
      itemsTotal,
      discount,
      shipping,
      total
    }
  };
}

// --- the PDF ---

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** '1 December 2026' (UTC); '' for a date that cannot be read. */
function longDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
const POUND = String.fromCharCode(0xa3);
function money(n: number, currency: string): string {
  const v = Math.abs(n).toFixed(2);
  const body = currency === 'GBP' ? `${POUND}${v}` : `${currency} ${v}`;
  return n < 0 ? `-${body}` : body;
}

const LEFT = 50;
const RIGHT = 545;
const QTY_X = 385;
const UNIT_X = 465;
const DESC_WIDTH = 290;
const FOOT = 110;

function tableHead(p: PdfPage, y: number): number {
  p.text(LEFT, y, 'Description', { size: 9, font: 'bold' });
  p.text(QTY_X, y, 'Qty', { size: 9, align: 'right' });
  p.text(UNIT_X, y, 'Unit price', { size: 9, align: 'right' });
  p.text(RIGHT, y, 'Amount', { size: 9, align: 'right' });
  p.line(LEFT, y - 6, RIGHT, y - 6);
  return y - 22;
}

/** The invoice as a PDF. The same record always gives the same bytes. */
export function renderInvoicePdf(d: InvoiceData): Uint8Array {
  const doc = new PdfDoc();
  let p = doc.addPage();

  // Seller, top left.
  p.text(LEFT, 790, d.seller.name, { size: 18, font: 'bold' });
  let y = 772;
  for (const l of [...d.seller.addressLines, d.seller.email]) { p.text(LEFT, y, l, { size: 9 }); y -= 12; }
  const sellerEnd = y;

  // What this document is, top right.
  p.text(380, 790, 'INVOICE', { size: 20, font: 'bold' });
  y = 768;
  const facts: [string, string][] = [
    ['Invoice number', d.invoiceNumber],
    ['Invoice date', longDate(d.issuedAt)],
    ['Order', d.orderName],
    ['Order date', longDate(d.orderDate)],
    ['Status', 'Paid']
  ];
  for (const [label, value] of facts) {
    p.text(380, y, label, { size: 9 });
    p.text(460, y, value, { size: 9, font: 'bold' });
    y -= 13;
  }

  // Who it is for.
  y = Math.min(sellerEnd, y) - 22;
  const partyTop = y;
  const drawParty = (x: number, heading: string, who: InvoiceParty | null): number => {
    if (!who) return partyTop;
    let py = partyTop;
    p.text(x, py, heading, { size: 9, font: 'bold' });
    py -= 13;
    for (const l of [who.name, ...who.lines].filter(Boolean)) { p.text(x, py, l, { size: 9 }); py -= 12; }
    return py;
  };
  y = Math.min(drawParty(LEFT, 'Bill to', d.billTo), drawParty(320, 'Deliver to', d.shipTo)) - 20;

  // The lines.
  y = tableHead(p, y);
  for (const l of d.lines) {
    const desc = wrapText(l.variant ? `${l.title} (${l.variant})` : l.title, DESC_WIDTH, 9);
    if (y - (desc.length - 1) * 12 < FOOT) {
      p = doc.addPage();
      y = tableHead(p, 790);
    }
    p.text(QTY_X, y, String(l.quantity), { size: 9, align: 'right' });
    p.text(UNIT_X, y, money(l.unitPrice, d.currency), { size: 9, align: 'right' });
    p.text(RIGHT, y, money(l.amount, d.currency), { size: 9, align: 'right' });
    for (const part of desc) { p.text(LEFT, y, part, { size: 9 }); y -= 12; }
    y -= 6;
  }

  // The totals, kept together on one page.
  if (y - 90 < 60) { p = doc.addPage(); y = 790; }
  p.line(LEFT, y, RIGHT, y);
  y -= 18;
  const totalRow = (label: string, value: string, bold = false) => {
    p.text(380, y, label, { size: bold ? 11 : 9, font: bold ? 'bold' : 'regular' });
    p.text(RIGHT, y, value, { size: bold ? 11 : 9, font: bold ? 'bold' : 'regular', align: 'right' });
    y -= bold ? 18 : 14;
  };
  totalRow('Items', money(d.itemsTotal, d.currency));
  if (d.discount > 0) totalRow('Discount', money(-d.discount, d.currency));
  totalRow('Delivery', money(d.shipping, d.currency));
  p.line(380, y + 6, RIGHT, y + 6);
  y -= 8;
  totalRow('Total', money(d.total, d.currency), true);
  totalRow('Amount paid', money(d.total, d.currency));

  p.text(LEFT, 62, 'Thank you for your order.', { size: 9 });
  p.text(LEFT, 50, `Questions about this invoice? Email ${d.seller.email}`, { size: 9 });
  return doc.bytes();
}

/** Base64 of the PDF, in chunks: one call over a large array overflows the stack. */
export function pdfBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// --- the customer's email ---

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function invoiceEmail(d: InvoiceData): { subject: string; text: string; html: string } {
  const first = ((d.billTo?.name || d.shipTo?.name || '').split(/\s+/)[0] ?? '').trim();
  const paras = [
    first ? `Hi ${first},` : 'Hi there,',
    `Thank you for your order. Your invoice ${d.invoiceNumber} for order ${d.orderName} is attached to this email as a PDF.`,
    'If you have any questions about it, reply to this email and we will be glad to help.',
    `Best Regards,\n${d.seller.name} Customer Support`
  ];
  return {
    subject: `Your ${d.seller.name} invoice ${d.invoiceNumber}`,
    text: paras.join('\n\n'),
    html: paras.map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('')
  };
}

// --- seller details ---

export function validateSeller(body: unknown): { ok: true; seller: InvoiceSeller } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const name = str(b.name);
  const addressLines = (typeof b.address === 'string' ? b.address : '').split('\n').map((l) => l.trim()).filter(Boolean);
  const email = str(b.email);
  if (!name || name.length > 80) return { ok: false, error: 'Enter the name the invoice is from (up to 80 characters).' };
  if (!addressLines.length || addressLines.length > 6 || addressLines.some((l) => l.length > 80)) {
    return { ok: false, error: 'Enter the address the invoice is from, one to six lines of up to 80 characters.' };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) return { ok: false, error: 'Enter a valid email address for invoice questions.' };
  return { ok: true, seller: { name, address: addressLines.join('\n'), email } };
}

export async function getInvoiceSeller(db: D1Database, shop: string): Promise<InvoiceSeller | null> {
  return db.prepare('SELECT name, address, email FROM sales_invoice_seller WHERE shop = ?1').bind(shop).first<InvoiceSeller>();
}

export async function saveInvoiceSeller(db: D1Database, shop: string, seller: InvoiceSeller, nowIso: string): Promise<void> {
  await db.prepare(
    `INSERT INTO sales_invoice_seller (shop, name, address, email, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT (shop) DO UPDATE SET name = ?2, address = ?3, email = ?4, updated_at = ?5`
  ).bind(shop, seller.name, seller.address, seller.email, nowIso).run();
}

// --- the record ---

export interface SalesInvoiceRow {
  shopify_order_id: string;
  invoice_number: string;
  order_name: string;
  issued_at: string;
  total: number;
  currency: string;
  data_json: string;
  sent_at: string | null;
  sent_to: string | null;
  resend_id: string | null;
}

export async function getSalesInvoice(db: D1Database, shop: string, shopifyOrderId: string): Promise<SalesInvoiceRow | null> {
  return db.prepare(
    `SELECT shopify_order_id, invoice_number, order_name, issued_at, total, currency, data_json, sent_at, sent_to, resend_id
     FROM sales_invoices WHERE shop = ?1 AND shopify_order_id = ?2`
  ).bind(shop, shopifyOrderId).first<SalesInvoiceRow>();
}

/** Every invoice of the shop by order id, for the console's order list. */
export async function listSalesInvoices(db: D1Database, shop: string): Promise<Map<string, { number: string; sentAt: string | null; sentTo: string | null }>> {
  const res = await db.prepare('SELECT shopify_order_id, invoice_number, sent_at, sent_to FROM sales_invoices WHERE shop = ?1')
    .bind(shop).all<{ shopify_order_id: string; invoice_number: string; sent_at: string | null; sent_to: string | null }>();
  return new Map((res.results ?? []).map((r) => [r.shopify_order_id, { number: r.invoice_number, sentAt: r.sent_at, sentTo: r.sent_to }]));
}

export type IssueResult =
  | { ok: true; row: SalesInvoiceRow; data: InvoiceData; created: boolean }
  | { ok: false; code: 404 | 409 | 502; error: string };

/** The invoice for an order: the one already on record, or a new one made
 *  from Shopify's order now. Never rewrites an existing invoice. */
export async function issueSalesInvoice(db: D1Database, shop: string, admin: AdminGraphql, shopifyOrderId: string, nowIso: string): Promise<IssueResult> {
  const existing = await getSalesInvoice(db, shop, shopifyOrderId);
  if (existing) return { ok: true, row: existing, data: JSON.parse(existing.data_json) as InvoiceData, created: false };

  const seller = await getInvoiceSeller(db, shop);
  if (!seller) return { ok: false, code: 409, error: 'Enter the invoice seller details first (the name, address and email the invoice is from), then try again.' };

  let order: Record<string, unknown> | null;
  try {
    const data = await admin(SALES_INVOICE_QUERY, { id: `gid://shopify/Order/${shopifyOrderId}` });
    order = (data.order ?? null) as Record<string, unknown> | null;
  } catch (e) {
    return { ok: false, code: 502, error: `Shopify could not be read, so no invoice was made: ${e instanceof Error ? e.message : String(e)}` };
  }
  const built = buildInvoiceData(order, seller, nowIso);
  if (!built.ok) return { ok: false, code: order ? 409 : 404, error: built.error };

  const d = built.data;
  await db.prepare(
    `INSERT OR IGNORE INTO sales_invoices (shop, shopify_order_id, invoice_number, order_name, issued_at, total, currency, data_json, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?5)`
  ).bind(shop, shopifyOrderId, d.invoiceNumber, d.orderName, nowIso, d.total, d.currency, JSON.stringify(d)).run();
  const row = await getSalesInvoice(db, shop, shopifyOrderId);
  if (!row) return { ok: false, code: 409, error: `Invoice ${d.invoiceNumber} already exists for another order, so no invoice was made.` };
  // A second request that lost the race reads the first one's record.
  return { ok: true, row, data: JSON.parse(row.data_json) as InvoiceData, created: row.issued_at === nowIso };
}

export type SendResult = { ok: true; number: string; sentTo: string } | { ok: false; code: 404 | 409 | 502; error: string };

/** Email the customer their copy, once. The send is claimed in the record
 *  before the email goes, so two clicks cannot send two emails; a failed send
 *  gives the claim back so it can be tried again. */
export async function sendSalesInvoice(db: D1Database, shop: string, resendApiKey: string, shopifyOrderId: string, nowIso: string, fetchImpl: typeof fetch = defaultFetch): Promise<SendResult> {
  const row = await getSalesInvoice(db, shop, shopifyOrderId);
  if (!row) return { ok: false, code: 404, error: 'No invoice exists for this order yet. Open the invoice first.' };
  const already = (r: SalesInvoiceRow): SendResult => ({ ok: false, code: 409, error: `This invoice was already sent to ${r.sent_to ?? 'the customer'} on ${longDate(r.sent_at ?? '')}. It is not sent twice.` });
  if (row.sent_at) return already(row);
  const d = JSON.parse(row.data_json) as InvoiceData;
  if (!d.customerEmail) return { ok: false, code: 409, error: 'This order has no email address in Shopify, so the invoice cannot be emailed. Download it instead.' };

  const claim = await db.prepare('UPDATE sales_invoices SET sent_at = ?3, sent_to = ?4 WHERE shop = ?1 AND shopify_order_id = ?2 AND sent_at IS NULL')
    .bind(shop, shopifyOrderId, nowIso, d.customerEmail).run();
  if (!claim.meta.changes) return already((await getSalesInvoice(db, shop, shopifyOrderId)) ?? row);

  const mail = invoiceEmail(d);
  const r = await sendEmail(resendApiKey, {
    to: d.customerEmail,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    replyTo: d.seller.email,
    attachments: [{ filename: `${d.invoiceNumber}.pdf`, content: pdfBase64(renderInvoicePdf(d)) }],
    tags: [{ name: 'kind', value: 'sales-invoice' }]
  }, fetchImpl);
  if (!r.ok) {
    await db.prepare('UPDATE sales_invoices SET sent_at = NULL, sent_to = NULL WHERE shop = ?1 AND shopify_order_id = ?2 AND sent_at = ?3')
      .bind(shop, shopifyOrderId, nowIso).run();
    return { ok: false, code: 502, error: `The invoice email was not sent: ${r.error}` };
  }
  await db.prepare('UPDATE sales_invoices SET resend_id = ?3 WHERE shop = ?1 AND shopify_order_id = ?2').bind(shop, shopifyOrderId, r.id).run();
  return { ok: true, number: d.invoiceNumber, sentTo: d.customerEmail };
}
