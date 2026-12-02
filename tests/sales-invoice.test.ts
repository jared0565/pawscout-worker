/// <reference types="@cloudflare/vitest-plugin" />
// Sales invoice (owner 2026-12-01): one invoice per paid order, as a PDF. The
// customer's copy is emailed only when the owner asks; the shop's copy is the
// frozen record in sales_invoices, from which the same PDF is written again.
// The shop is not VAT registered, so no invoice shows VAT, and an order that
// Shopify charged tax on gets no invoice at all.
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import {
  invoiceNumber, buildInvoiceData, renderInvoicePdf, invoiceEmail, validateSeller, pdfBase64,
  listSalesInvoices, issueSalesInvoice, sendSalesInvoice,
  type InvoiceSeller
} from '../src/sales-invoice';
import { TenantStore } from '../src/tenant-store';
import type { AdminGraphql } from '../src/shopify-admin';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });

const SHOP = 'inv.myshopify.com';
const NOW = '2026-12-01T16:30:00.000Z';
const POUND = String.fromCharCode(0xa3);
const SELLER: InvoiceSeller = { name: 'Test Shop', address: '1 Test Street\nTestville\nTE5 7ST\nUnited Kingdom', email: 'help@example.com' };

const money = (n: string) => ({ shopMoney: { amount: n } });
function shopifyOrder(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: '#2001',
    createdAt: '2026-11-30T23:07:26Z',
    email: 'buyer@example.com',
    cancelledAt: null,
    displayFinancialStatus: 'PAID',
    currencyCode: 'GBP',
    totalDiscountsSet: money('7.04'),
    totalShippingPriceSet: money('0.0'),
    totalTaxSet: money('0.0'),
    totalPriceSet: money('39.95'),
    billingAddress: { name: 'Pat Example', address1: '9 Sample Road', address2: '', city: 'Sampleton', province: 'England', zip: 'SA1 1MP', country: 'United Kingdom' },
    shippingAddress: { name: 'Pat Example', address1: '9 Sample Road', address2: 'Flat 2', city: 'Sampleton', province: 'England', zip: 'SA1 1MP', country: 'United Kingdom' },
    lineItems: { nodes: [{ title: 'Steel Water Fountain', variantTitle: 'Silver', quantity: 1, originalUnitPriceSet: money('46.99'), originalTotalSet: money('46.99') }] },
    ...over
  };
}
const adminReturning = (order: Record<string, unknown> | null): { admin: AdminGraphql; calls: number[] } => {
  const calls: number[] = [];
  return { calls, admin: async () => { calls.push(1); return { order }; } };
};
function ascii(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

describe('invoiceNumber', () => {
  it('is the order name with INV- in front, letters and digits only', () => {
    expect(invoiceNumber('#1004')).toBe('INV-1004');
    expect(invoiceNumber(' #AP-1004 ')).toBe('INV-AP1004');
    expect(invoiceNumber('')).toBe('');
  });
});

describe('buildInvoiceData', () => {
  it('takes the figures from the order: items, discount, delivery and total, with both addresses', () => {
    const r = buildInvoiceData(shopifyOrder(), SELLER, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toMatchObject({
      invoiceNumber: 'INV-2001', orderName: '#2001', currency: 'GBP', issuedAt: NOW, orderDate: '2026-11-30T23:07:26Z',
      customerEmail: 'buyer@example.com', itemsTotal: 46.99, discount: 7.04, shipping: 0, total: 39.95,
      seller: { name: 'Test Shop', addressLines: ['1 Test Street', 'Testville', 'TE5 7ST', 'United Kingdom'], email: 'help@example.com' }
    });
    expect(r.data.lines).toEqual([{ title: 'Steel Water Fountain', variant: 'Silver', quantity: 1, unitPrice: 46.99, amount: 46.99 }]);
    expect(r.data.billTo).toEqual({ name: 'Pat Example', lines: ['9 Sample Road', 'Sampleton', 'England', 'SA1 1MP', 'United Kingdom'] });
    expect(r.data.shipTo!.lines[1]).toBe('Flat 2');
  });

  it('refuses an order it cannot stand behind, and says why', () => {
    const refusal = (o: Record<string, unknown> | null) => { const r = buildInvoiceData(o, SELLER, NOW); return r.ok ? 'made' : r.error; };
    expect(refusal(null)).toMatch(/not found in Shopify/);
    expect(refusal(shopifyOrder({ cancelledAt: '2026-12-01T00:00:00Z' }))).toMatch(/cancelled/);
    expect(refusal(shopifyOrder({ displayFinancialStatus: 'PENDING' }))).toMatch(/not paid/);
    expect(refusal(shopifyOrder({ displayFinancialStatus: 'REFUNDED' }))).toMatch(/not paid/);
    // The shop is not VAT registered: an invoice with no VAT line would be
    // wrong for an order that was charged tax.
    expect(refusal(shopifyOrder({ totalTaxSet: money('6.66') }))).toMatch(/tax/);
    // Figures that do not add up are never printed.
    expect(refusal(shopifyOrder({ totalPriceSet: money('41.00') }))).toMatch(/do not add up/);
    expect(refusal(shopifyOrder({ lineItems: { nodes: [] } }))).toMatch(/no items/);
    expect(refusal(shopifyOrder({ name: '' }))).toMatch(/no order number/);
  });

  it('makes an invoice without an email address or a billing address (sending is what needs the email)', () => {
    const r = buildInvoiceData(shopifyOrder({ email: null, billingAddress: null }), SELLER, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.customerEmail).toBe('');
    expect(r.data.billTo).toBeNull();
  });
});

describe('renderInvoicePdf', () => {
  it('prints the seller, the number, the lines and the totals, and never mentions VAT or tax', () => {
    const r = buildInvoiceData(shopifyOrder(), SELLER, NOW);
    if (!r.ok) throw new Error(r.error);
    const out = ascii(renderInvoicePdf(r.data));
    expect(out.startsWith('%PDF-1.4')).toBe(true);
    for (const want of ['(Test Shop)', '(INVOICE)', '(INV-2001)', '(#2001)', '(1 December 2026)', '(30 November 2026)', '(Steel Water Fountain \\(Silver\\))', '(Pat Example)', '(Flat 2)', '(\\24346.99)', '(-\\2437.04)', '(\\24339.95)', '(Paid)', '(help@example.com)']) {
      expect(out, want).toContain(want);
    }
    expect(out).not.toMatch(/VAT|[Tt]ax/);
  });

  it('writes the same bytes for the same record, so the shop copy and the customer copy are one document', () => {
    const r = buildInvoiceData(shopifyOrder(), SELLER, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(ascii(renderInvoicePdf(r.data))).toBe(ascii(renderInvoicePdf(JSON.parse(JSON.stringify(r.data)))));
  });

  it('starts a new page when the lines run past the foot of the first', () => {
    const nodes = Array.from({ length: 45 }, (_, i) => ({ title: `Item ${i + 1}`, variantTitle: null, quantity: 1, originalUnitPriceSet: money('1.00'), originalTotalSet: money('1.00') }));
    const r = buildInvoiceData(shopifyOrder({ lineItems: { nodes }, totalDiscountsSet: money('0'), totalPriceSet: money('45.00') }), SELLER, NOW);
    if (!r.ok) throw new Error(r.error);
    const out = ascii(renderInvoicePdf(r.data));
    expect(out).toContain('/Count 2');
    expect(out).toContain('(Item 45)');
  });

  it('prints a currency other than pounds with its code', () => {
    const r = buildInvoiceData(shopifyOrder({ currencyCode: 'USD' }), SELLER, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(ascii(renderInvoicePdf(r.data))).toContain('(USD 39.95)');
  });
});

describe('invoiceEmail', () => {
  it('names the invoice and the order, greets by first name, and carries no long dash', () => {
    const r = buildInvoiceData(shopifyOrder(), SELLER, NOW);
    if (!r.ok) throw new Error(r.error);
    const m = invoiceEmail(r.data);
    expect(m.subject).toBe('Your Test Shop invoice INV-2001');
    expect(m.text).toContain('Hi Pat,');
    expect(m.text).toContain('INV-2001');
    expect(m.text).toContain('#2001');
    expect(m.html).toContain('INV-2001');
    const dash = new RegExp('[' + String.fromCharCode(0x2013, 0x2014) + ']');
    expect(dash.test(m.subject + m.text + m.html)).toBe(false);
    expect(m.text).not.toMatch(/VAT|[Tt]ax/);
  });
});

describe('validateSeller', () => {
  it('takes a name, an address of one to six lines and an email, trimmed', () => {
    expect(validateSeller({ name: ' Test Shop ', address: ' 1 Test Street \n\n Testville ', email: ' help@example.com ' }))
      .toEqual({ ok: true, seller: { name: 'Test Shop', address: '1 Test Street\nTestville', email: 'help@example.com' } });
    for (const bad of [null, {}, { name: '', address: 'x', email: 'a@b.co' }, { name: 'x', address: '', email: 'a@b.co' }, { name: 'x', address: 'y', email: 'nope' }, { name: 'x', address: 'a\nb\nc\nd\ne\nf\ng', email: 'a@b.co' }, { name: 'x'.repeat(81), address: 'y', email: 'a@b.co' }]) {
      expect(validateSeller(bad).ok).toBe(false);
    }
  });
});

describe('the invoice record', () => {
  it('needs the seller details first, then is made once and never changes', async () => {
    const { admin, calls } = adminReturning(shopifyOrder());
    const none = await issueSalesInvoice(new TenantStore(env.DB, SHOP), admin, '9001', NOW);
    expect(none.ok).toBe(false);
    if (!none.ok) { expect(none.code).toBe(409); expect(none.error).toMatch(/seller details/); }
    expect(calls.length).toBe(0);

    await new TenantStore(env.DB, SHOP).saveInvoiceSeller(SELLER, NOW);
    expect(await new TenantStore(env.DB, SHOP).getInvoiceSeller()).toEqual(SELLER);

    const first = await issueSalesInvoice(new TenantStore(env.DB, SHOP), admin, '9001', NOW);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.created).toBe(true);
    expect(first.row).toMatchObject({ invoice_number: 'INV-2001', order_name: '#2001', total: 39.95, currency: 'GBP', issued_at: NOW, sent_at: null });

    // A later change of seller details, or of the order, does not rewrite an
    // invoice that already exists; Shopify is not even asked.
    await new TenantStore(env.DB, SHOP).saveInvoiceSeller({ ...SELLER, name: 'Renamed Shop' }, '2026-12-02T00:00:00.000Z');
    const again = await issueSalesInvoice(new TenantStore(env.DB, SHOP), adminReturning(shopifyOrder({ totalPriceSet: money('1.00') })).admin, '9001', '2026-12-02T00:00:00.000Z');
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.created).toBe(false);
    expect(again.data.seller.name).toBe('Test Shop');
    expect(again.row.issued_at).toBe(NOW);
    expect(calls.length).toBe(1);

    expect((await listSalesInvoices(new TenantStore(env.DB, SHOP))).get('9001')).toEqual({ number: 'INV-2001', sentAt: null, sentTo: null });
    expect((await listSalesInvoices(new TenantStore(env.DB, 'other.myshopify.com'))).size).toBe(0);
  });

  it('passes on a refusal and stores nothing', async () => {
    await new TenantStore(env.DB, SHOP).saveInvoiceSeller(SELLER, NOW);
    const r = await issueSalesInvoice(new TenantStore(env.DB, SHOP), adminReturning(shopifyOrder({ displayFinancialStatus: 'PENDING' })).admin, '9002', NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe(409);
    expect(await new TenantStore(env.DB, SHOP).getSalesInvoice('9002')).toBeNull();
  });

  it('says so when Shopify cannot be read, and stores nothing', async () => {
    await new TenantStore(env.DB, SHOP).saveInvoiceSeller(SELLER, NOW);
    const r = await issueSalesInvoice(new TenantStore(env.DB, SHOP), async () => { throw new Error('throttled'); }, '9003', NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.code).toBe(502); expect(r.error).toMatch(/throttled/); }
    expect(await new TenantStore(env.DB, SHOP).getSalesInvoice('9003')).toBeNull();
  });

  it('is erased with its order on a customer redact, and with the shop on a shop redact', async () => {
    await new TenantStore(env.DB, SHOP).saveInvoiceSeller(SELLER, NOW);
    await issueSalesInvoice(new TenantStore(env.DB, SHOP), adminReturning(shopifyOrder()).admin, '9001', NOW);
    await issueSalesInvoice(new TenantStore(env.DB, SHOP), adminReturning(shopifyOrder({ name: '#2002' })).admin, '9004', NOW);
    const store = new TenantStore(env.DB, SHOP);
    await store.redactOrders(['9001']);
    expect(await new TenantStore(env.DB, SHOP).getSalesInvoice('9001')).toBeNull();
    expect(await new TenantStore(env.DB, SHOP).getSalesInvoice('9004')).not.toBeNull();
    await store.redactShop();
    expect(await new TenantStore(env.DB, SHOP).getSalesInvoice('9004')).toBeNull();
    expect(await new TenantStore(env.DB, SHOP).getInvoiceSeller()).toBeNull();
  });
});

describe('sending the invoice', () => {
  const sent: Record<string, unknown>[] = [];
  const resendOk = (async (_u: RequestInfo | URL, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: 're_123' }), { status: 200 });
  }) as typeof fetch;
  beforeEach(() => { sent.length = 0; });

  it('emails the customer the PDF once, records it, and refuses a second send', async () => {
    await new TenantStore(env.DB, SHOP).saveInvoiceSeller(SELLER, NOW);
    await issueSalesInvoice(new TenantStore(env.DB, SHOP), adminReturning(shopifyOrder()).admin, '9001', NOW);

    const r = await sendSalesInvoice(new TenantStore(env.DB, SHOP), 'key', '9001', '2026-12-01T17:00:00.000Z', resendOk);
    expect(r).toEqual({ ok: true, number: 'INV-2001', sentTo: 'buyer@example.com' });
    expect(sent.length).toBe(1);
    expect(sent[0].to).toEqual(['buyer@example.com']);
    expect(sent[0].subject).toBe('Your Test Shop invoice INV-2001');
    expect(sent[0].reply_to).toBe('help@example.com');
    const att = (sent[0].attachments as { filename: string; content: string }[])[0];
    expect(att.filename).toBe('INV-2001.pdf');
    expect(atob(att.content).startsWith('%PDF-1.4')).toBe(true);

    const row = (await new TenantStore(env.DB, SHOP).getSalesInvoice('9001'))!;
    expect(row).toMatchObject({ sent_at: '2026-12-01T17:00:00.000Z', sent_to: 'buyer@example.com', resend_id: 're_123' });

    const second = await sendSalesInvoice(new TenantStore(env.DB, SHOP), 'key', '9001', '2026-12-01T18:00:00.000Z', resendOk);
    expect(second.ok).toBe(false);
    if (!second.ok) { expect(second.code).toBe(409); expect(second.error).toMatch(/already sent/); }
    expect(sent.length).toBe(1);
  });

  it('refuses when there is no invoice yet, or the order has no email address', async () => {
    const none = await sendSalesInvoice(new TenantStore(env.DB, SHOP), 'key', '9001', NOW, resendOk);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.code).toBe(404);

    await new TenantStore(env.DB, SHOP).saveInvoiceSeller(SELLER, NOW);
    await issueSalesInvoice(new TenantStore(env.DB, SHOP), adminReturning(shopifyOrder({ email: null })).admin, '9005', NOW);
    const noEmail = await sendSalesInvoice(new TenantStore(env.DB, SHOP), 'key', '9005', NOW, resendOk);
    expect(noEmail.ok).toBe(false);
    if (!noEmail.ok) { expect(noEmail.code).toBe(409); expect(noEmail.error).toMatch(/no email address/); }
    expect(sent.length).toBe(0);
  });

  it('leaves the invoice unsent when the email fails, so it can be sent again', async () => {
    await new TenantStore(env.DB, SHOP).saveInvoiceSeller(SELLER, NOW);
    await issueSalesInvoice(new TenantStore(env.DB, SHOP), adminReturning(shopifyOrder()).admin, '9001', NOW);
    const failing = (async () => new Response(JSON.stringify({ message: 'domain not verified' }), { status: 403 })) as typeof fetch;
    const r = await sendSalesInvoice(new TenantStore(env.DB, SHOP), 'key', '9001', NOW, failing);
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.code).toBe(502); expect(r.error).toMatch(/domain not verified/); }
    expect((await new TenantStore(env.DB, SHOP).getSalesInvoice('9001'))!.sent_at).toBeNull();
  });
});

describe('pdfBase64', () => {
  it('encodes bytes of any length without overflowing the call stack', () => {
    const big = new Uint8Array(200_000).fill(65);
    const b64 = pdfBase64(big);
    expect(atob(b64).length).toBe(200_000);
    expect(pdfBase64(new Uint8Array([37, 80, 68, 70]))).toBe('JVBERg==');
  });
});

describe('the pound sign', () => {
  it('is what a GBP total is printed with', () => {
    const r = buildInvoiceData(shopifyOrder(), SELLER, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(POUND.charCodeAt(0)).toBe(163);
    expect(ascii(renderInvoicePdf(r.data))).toContain('\\24339.95');
  });
});
