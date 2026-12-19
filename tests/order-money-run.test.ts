import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore, type OrderMoneyRow } from '../src/tenant-store';
import { observeOrderMoney, moneyView, nextMoneyRead, storedUnitPriceUsd } from '../src/order-money-run';
import { moneyRowText } from '../src/order-money';
import { freightQuotedDetail, quotedLiveFromTrail } from '../src/freight-trail';
import { attributeAffiliateOrders } from '../src/affiliate-attribution';
import type { AdminGraphql } from '../src/shopify-admin';
import type { CjDetail } from '../src/cj';
import { DEFAULT_GATES, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_INBOX, type TenantConfig } from '../src/types';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
afterEach(() => { vi.restoreAllMocks(); });
/** Spies on console.warn and keeps the test output free of the lines it catches. */
const quietWarn = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined);
const warned = (spy: ReturnType<typeof quietWarn>) => spy.mock.calls.map((c) => c.map(String).join(' '));

// m, tx, order: copied from tests/shopify-order-money.test.ts
const m = (amount: string, currencyCode = 'GBP') => ({ shopMoney: { amount, currencyCode } });
const tx = (over: Record<string, unknown> = {}) => ({ kind: 'SALE', status: 'SUCCESS', gateway: 'shopify_payments', test: false, amountSet: m('24.99'), fees: [], ...over });
const order = (over: Record<string, unknown> = {}) => ({
  sourceName: 'web', discountCodes: ['WELCOME15'], paymentGatewayNames: ['shopify_payments'],
  risk: { recommendation: 'ACCEPT' }, shippingAddress: { countryCodeV2: 'GB' },
  currentTotalPriceSet: m('24.99'), currentTotalTaxSet: m('0.0'), currentTotalDutiesSet: null, currentTotalAdditionalFeesSet: null,
  currentTotalDiscountsSet: m('4.41'), totalShippingPriceSet: m('3.99'), totalRefundedSet: m('0.0'),
  transactions: [tx({ fees: [{ amount: { amount: '0.50', currencyCode: 'GBP' } }, { amount: { amount: '0.12', currencyCode: 'GBP' } }] })], ...over
});

const SHOP = 'money.myshopify.com';
const cfg = (): TenantConfig => ({ collectionMap: {}, gates: DEFAULT_GATES, pricing: { ...DEFAULT_PRICING, fxUsdToGbp: 0.78, fxBufferPct: 2 }, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: { mode: 'pawscout', createOnly: true }, inbox: DEFAULT_INBOX, target: 12 });
const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const opts = { clock: () => NOW, pause: async () => {} };
const at = (minutes: number) => ({ ...opts, clock: () => NOW + minutes * 60_000 });
const ADDRESS = { name: 'Jane Doe', phone: '07000000000', address1: '1 High St', address2: '', city: 'London', province: 'England', zip: 'E1 1AA', countryCode: 'GB' };
const LINE = { productId: 'gid://shopify/Product/1', variantId: 'gid://shopify/ProductVariant/1', sku: 'SKU1', quantity: 1, price: 24.99, cjPid: 'P1' };
const QUOTED = freightQuotedDetail('CN', 'GB', 1, { priceUsd: 5.94, days: '8-12', name: 'CJPacket' }, 5.94);

async function seedProduct(store: TenantStore, cjPid: string, sku: string, vid: string, sellPriceUsd: number) {
  const detail: CjDetail = { pid: cjPid, nameEn: 'X', images: [], descriptionHtml: '', variants: [{ vid, name: 'M', sellPriceUsd, sku }], listedNum: 1, categoryName: 'Pet Toys', origin: 'CN' };
  await store.putWarehouseProduct({ cjPid, category: 'pet-toys', title: 'X', detailJson: JSON.stringify(detail), priceUsd: sellPriceUsd, listedNum: 1, stock: 50 });
}
async function seedOrder(store: TenantStore, id: string, over: Record<string, unknown> = {}, createdAt = '2026-12-17T11:30:00.000Z') {
  await store.insertOrderIfNew({ shopifyOrderId: id, orderName: '#' + id, totalPrice: 24.99, currency: 'GBP', financialStatus: 'paid', riskLevel: null, status: 'queued', holdReasons: [],
    addressJson: JSON.stringify(ADDRESS), lineItemsJson: JSON.stringify([LINE]), fulfilAfter: null, ...over });
  await env.DB.prepare('UPDATE orders SET created_at = ?1 WHERE shop = ?2 AND shopify_order_id = ?3').bind(createdAt, SHOP, id).run();
}
// Task 4's order fixture with no recorded fee, so the fee is the estimate.
const shopifyOrder = (over: Record<string, unknown> = {}) => order({ transactions: [tx()], ...over });
const adminWith = (o: unknown): AdminGraphql => (async () => ({ order: o })) as unknown as AdminGraphql;
const noBill = { getOrderBill: async () => null };
const bill = (over: Record<string, unknown> = {}) => ({ getOrderBill: async (id: string) => ({ status: 'UNSHIPPED', itemsUsd: 9.8, deliveryUsd: 6.94, totalUsd: 16.74, paymentDate: null, cjOrderCode: id, numericId: '9', ...over }) });
const moneyLines = async (store: TenantStore, id: string) => (await store.listOrderEvents(id)).filter((e) => e.kind === 'money-read').map((e) => e.detail);

describe('observeOrderMoney', () => {
  it('records the facts, the quote sum and one trail line for an order with a delivery quote', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A');
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    expect(await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts)).toEqual({ read: 1, failed: 0 });
    expect(moneyView(await store.getOrderMoney('A') ?? undefined)).toMatchObject({ sum: { paid: 24.99, cjItems: 8.11, cjDelivery: 5.2, fee: 0.62, feeEstimated: true, profit: 11.06, basis: 'quote', passes: true }, why: null, verdict: 'ACCEPT' });
    expect(await moneyLines(store, 'A')).toEqual(["profit GBP 11.06: paid 24.99, tax 0.00, duties 0.00, CJ items 8.11, CJ delivery 5.20, fee 0.62 (estimated), commission 0.00; on CJ's quote; minimum 3.00; verdict ACCEPT"]);
  });
  it('multiplies by the quantity ordered', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A', { lineItemsJson: JSON.stringify([{ ...LINE, quantity: 2 }]) });
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder({ currentTotalPriceSet: m('49.98') })), noBill, cfg(), opts);
    expect(moneyView(await store.getOrderMoney('A') ?? undefined)).toMatchObject({ sum: { paid: 49.98, cjItems: 16.21, cjDelivery: 5.2, fee: 1.25, profit: 27.32 } });
  });
  it('judges on CJ\'s bill once a CJ order exists, and stores the payment date', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'awaiting-payment' });
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    await observeOrderMoney(store, adminWith(shopifyOrder()), bill({ paymentDate: '2026-12-17 11:45:00' }), cfg(), opts);
    const row = (await store.getOrderMoney('A'))!;
    expect(moneyView(row)).toMatchObject({ sum: { basis: 'bill', cjItems: 7.8, cjDelivery: 5.52, profit: 11.05 } });
    expect(JSON.parse(row.cj_bill_json!)).toMatchObject({ paymentDate: '2026-12-17 11:45:00', totalUsd: 16.74 });
  });
  it('takes CJ\'s total when the bill gives no split, or a split that does not add up to it', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'awaiting-payment' }); await store.updateOrder('A', { cj_order_id: 'SD1' });
    await seedOrder(store, 'B', { status: 'awaiting-payment' }); await store.updateOrder('B', { cj_order_id: 'SD2' });
    const cj = { getOrderBill: async (id: string) => id === 'SD1'
      ? { status: 'UNSHIPPED', itemsUsd: null, deliveryUsd: null, totalUsd: 16.74, paymentDate: null, cjOrderCode: id, numericId: '9' }
      : { status: 'UNSHIPPED', itemsUsd: 9.8, deliveryUsd: 6.94, totalUsd: 18, paymentDate: null, cjOrderCode: id, numericId: '8' } };
    await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), opts);
    expect(moneyView(await store.getOrderMoney('A') ?? undefined)).toMatchObject({ sum: { basis: 'bill', cjItems: 13.32, cjDelivery: 0, profit: 11.05 } });
    expect(moneyView(await store.getOrderMoney('B') ?? undefined)).toMatchObject({ sum: { basis: 'bill', cjItems: 14.32, cjDelivery: 0, profit: 10.05 } });
  });
  it('does not judge on the bill of a CJ order that is deleted or cancelled', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A', { status: 'cancelled' });
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder()), bill({ status: 'TRASH' }), cfg(), opts);
    const row = (await store.getOrderMoney('A'))!;
    expect(moneyView(row)).toMatchObject({ sum: { basis: 'quote', profit: 11.06 } });
    expect(JSON.parse(row.cj_bill_json!)).toMatchObject({ status: 'TRASH' });
  });
  it('one line that cannot be matched gives "no CJ cost yet", never a profit on the rest', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A', { lineItemsJson: JSON.stringify([LINE, { ...LINE, sku: 'SKU2', cjPid: 'P2' }]) });
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts);
    expect(moneyView(await store.getOrderMoney('A') ?? undefined)).toMatchObject({ sum: null, why: 'no CJ cost yet', verdict: 'ACCEPT' });
    expect(await moneyLines(store, 'A')).toEqual(['not worked out: no CJ cost yet; verdict ACCEPT']);
  });
  it('a failed Shopify read is counted, changes nothing else, and is retried after an hour', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    const admin = (async () => { throw new Error("Field 'sourceName' doesn't exist on type 'Order'"); }) as unknown as AdminGraphql;
    quietWarn();
    expect(await observeOrderMoney(store, admin, noBill, cfg(), opts)).toEqual({ read: 0, failed: 1 });
    const row = (await store.getOrderMoney('A'))!;
    expect(row).toMatchObject({ facts_json: null, done: 0, next_read_at: '2026-12-17T13:00:00.000Z' });
    expect(moneyView(row)).toEqual({ sum: null, why: 'Shopify could not be read', verdict: null, readAt: null });
    expect(await moneyLines(store, 'A')).toEqual([]);
    expect((await store.getOrder('A'))?.status).toBe('queued');
  });
  it('a CJ failure loses nothing: the facts are kept and the quote is used', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A', { status: 'awaiting-payment' });
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    const cj = { getOrderBill: async () => { throw new Error('CJ down'); } };
    quietWarn();
    expect(await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), opts)).toEqual({ read: 1, failed: 0 });
    expect(moneyView(await store.getOrderMoney('A') ?? undefined)).toMatchObject({ sum: { basis: 'quote', profit: 11.06 } });
  });
  it('a failed Shopify read leaves a log line naming the order and Shopify\'s error', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    const admin = (async () => { throw new Error("Field 'sourceName' doesn't exist on type 'Order'"); }) as unknown as AdminGraphql;
    const spy = quietWarn();
    await observeOrderMoney(store, admin, noBill, cfg(), opts);
    expect(warned(spy)).toEqual(["order money: Shopify read failed for order A: Field 'sourceName' doesn't exist on type 'Order'"]);
  });
  it('a CJ bill read that throws leaves a fixed log line naming the order, and never CJ\'s own text', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'awaiting-payment' });
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    const cj = { getOrderBill: async () => { throw new Error('CJ 1 answered: shippingCustomerName Jane Doe, 1 High St'); } };
    const spy = quietWarn();
    await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), opts);
    expect(warned(spy)).toEqual(['order money: CJ bill read failed for order A']);
    expect(warned(spy).join('\n')).not.toMatch(/Jane|High St|answered/);
  });
  it('writes one line for an unchanged order, and a new one when the sum changes', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A');
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), at(0));
    await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), at(20));
    expect(await moneyLines(store, 'A')).toHaveLength(1);
    const withFee = shopifyOrder({ transactions: [tx({ fees: [{ amount: { amount: '0.75', currencyCode: 'GBP' } }] })] });
    await observeOrderMoney(store, adminWith(withFee), noBill, cfg(), at(40));
    expect(await moneyLines(store, 'A')).toHaveLength(2);
  });
  it('a fraud verdict that arrives late gets its own line', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    await observeOrderMoney(store, adminWith(shopifyOrder({ risk: null })), noBill, cfg(), at(0));
    await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), at(20));
    expect(await moneyLines(store, 'A')).toEqual(['not worked out: no CJ cost yet; verdict none given', 'not worked out: no CJ cost yet; verdict ACCEPT']);
  });
  it('a store error, even a thrown null, is logged with what it is and never thrown', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    const spy = quietWarn();
    vi.spyOn(TenantStore.prototype, 'ordersNeedingMoneyRead').mockRejectedValueOnce(null);
    expect(await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts)).toEqual({ read: 0, failed: 0 });
    vi.spyOn(TenantStore.prototype, 'getOrderMoney').mockRejectedValueOnce(new TypeError('D1_ERROR: no such table'));
    expect(await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts)).toEqual({ read: 0, failed: 1 });
    expect(warned(spy)).toEqual([
      'order money: the orders to read could not be listed: a thrown null',
      'order money read failed for order A: TypeError: D1_ERROR: no such table',
    ]);
  });
  it('two runs in the same moment read an order once', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    const [a, b] = await Promise.all([observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts), observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts)]);
    expect(a.read + b.read).toBe(1);
    expect(await moneyLines(store, 'A')).toHaveLength(1);
  });
  it('reads at most 5 orders a run', async () => {
    const store = new TenantStore(env.DB, SHOP);
    for (const id of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) await seedOrder(store, id);
    expect((await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts)).read).toBe(5);
  });
  it('a delivered, paid order from 16 days ago (the shape of #1004) is read, and then read again a day later', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'fulfilled' }, '2026-12-01T13:40:00.000Z');
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    const cj = bill({ status: 'DELIVERED', paymentDate: '2026-12-01 14:02:11' });
    await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), opts);
    expect(await store.getOrderMoney('A')).toMatchObject({ done: 0, next_read_at: '2026-12-18T12:00:00.000Z' });
    expect((await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), at(24 * 60 - 1))).read).toBe(0);
    expect((await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), at(24 * 60))).read).toBe(1);
  });
  it('an order Shopify no longer has is done, with nothing made up', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    expect(await observeOrderMoney(store, adminWith(null), noBill, cfg(), opts)).toEqual({ read: 1, failed: 0 });
    expect(await store.getOrderMoney('A')).toMatchObject({ done: 1, facts_json: null, sum_json: '{"ok":false,"why":"Shopify has no such order"}' });
  });
  it('an order Shopify no longer has says so on its row line', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    await observeOrderMoney(store, adminWith(null), noBill, cfg(), opts);
    const row = (await store.getOrderMoney('A'))!;
    expect(row).toMatchObject({ done: 1, next_read_at: null });
    expect(moneyRowText(moneyView(row))).toMatch(/^Profit not worked out: Shopify has no such order · /);
  });
  it('a bill with no usable figure never settles a row: a fulfilled order of 16 days ago is read again in 6 hours', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'fulfilled' }, '2026-12-01T13:40:00.000Z');
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    const cj = bill({ status: 'DELIVERED', itemsUsd: null, deliveryUsd: null, totalUsd: null, paymentDate: '2026-12-01 14:02:11' });
    await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), opts);
    const row = (await store.getOrderMoney('A'))!;
    expect(row).toMatchObject({ done: 0, next_read_at: '2026-12-17T18:00:00.000Z' });
    expect(JSON.parse(row.sum_json!)).toEqual({ ok: false, why: 'no CJ cost yet' });
  });
  it('the bill of a deleted or cancelled CJ order settles the CJ side of a cancelled order: it is read again a day later', async () => {
    const store = new TenantStore(env.DB, SHOP);
    const statuses = ['TRASH', 'CANCELLED', 'trash', ' cancelled '];
    for (const i of statuses.keys()) {
      const id = `C${i}`;
      await seedOrder(store, id, { status: 'cancelled' }, '2026-12-01T13:40:00.000Z');
      await store.updateOrder(id, { cj_order_id: `SD-${id}` });
    }
    const cj = { getOrderBill: async (cjId: string) => ({ status: statuses[Number(cjId.slice(-1))]!, itemsUsd: 9.8, deliveryUsd: 6.94, totalUsd: 16.74, paymentDate: null, cjOrderCode: cjId, numericId: '9' }) };
    await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), opts);
    for (const i of statuses.keys()) {
      expect(await store.getOrderMoney(`C${i}`)).toMatchObject({ done: 0, next_read_at: '2026-12-18T12:00:00.000Z' });
    }
  });
  it('a full refund found by the daily read after a settled read changes the stored sum', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'fulfilled' }, '2026-12-01T13:40:00.000Z');
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    const cj = bill({ status: 'DELIVERED', paymentDate: '2026-12-01 14:02:11' });
    await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), opts);
    const before = (await store.getOrderMoney('A'))!;
    expect(moneyView(before)).toMatchObject({ sum: { refunded: 0, profit: 11.05 } });
    const refunded = adminWith(shopifyOrder({ currentTotalPriceSet: m('0.0'), totalRefundedSet: m('24.99') }));
    expect(await observeOrderMoney(store, refunded, cj, cfg(), at(24 * 60))).toEqual({ read: 1, failed: 0 });
    const after = (await store.getOrderMoney('A'))!;
    expect(after.sum_json).not.toBe(before.sum_json);
    expect(moneyView(after)).toMatchObject({ sum: { paid: 0, refunded: 24.99 } });
  });
  it('stores and writes nothing personal', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A');
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts);
    const written = JSON.stringify(await store.getOrderMoney('A')) + JSON.stringify(await store.listOrderEvents('A'));
    expect(written).not.toMatch(/Jane|High St|E1 1AA|07000000000/);
  });
  it('takes off the commission the real ledger writer stored under Shopify\'s global id', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await store.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 'read_orders' });
    const partnerId = await store.upsertAffiliatePartner({ contactEmail: 'jane@x.com', name: 'Jane' });
    await store.createAffiliateVoucher({ partnerId, code: 'ACTIVEPAW-JANE5', pctOff: 5, commissionPct: 10, endsAt: '2027-08-03T23:59:59Z' });
    // The ledger's only writer, fed what Shopify's GraphQL gives: a global id.
    const node = { id: 'gid://shopify/Order/1001', name: '#1001', createdAt: '2026-12-17T11:30:00Z', updatedAt: '2026-12-17T11:35:00Z', cancelledAt: null,
      displayFinancialStatus: 'PAID', discountCodes: ['ACTIVEPAW-JANE5'], currentSubtotalPriceSet: { shopMoney: { amount: '20.00' } }, currentTotalDiscountsSet: { shopMoney: { amount: '5.00' } } };
    const ledgerAdmin = (async () => ({ orders: { pageInfo: { hasNextPage: false, endCursor: 'c1' }, nodes: [node] } })) as unknown as AdminGraphql;
    expect(await attributeAffiliateOrders(store, ledgerAdmin, 'test-hmac-secret')).toEqual({ scanned: 1, matched: 1 });
    // The order as the orders/paid webhook stores it: the bare number.
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, '1001');
    await store.addOrderEvent('1001', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder({ discountCodes: ['ACTIVEPAW-JANE5'] })), noBill, cfg(), opts);
    expect(moneyView(await store.getOrderMoney('1001') ?? undefined)).toMatchObject({ sum: { commission: 2.5, profit: 8.56, basis: 'quote' } });
  });
  it('acts on nothing: the order, its holds and its status are as they were', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'held', holdReasons: ['high-risk'] });
    const before = await store.getOrder('A');
    await observeOrderMoney(store, adminWith(shopifyOrder({ risk: { recommendation: 'CANCEL' } })), noBill, cfg(), opts);
    expect(await store.getOrder('A')).toEqual(before);
  });
});

describe('a stored supplier bill', () => {
  // Order A has a CJ order and no stored product, so it has no quote: when no
  // bill is used, the answer is certain to be "no CJ cost yet".
  const NO_COST = { ok: false, why: 'no CJ cost yet' };
  const ON_BILL = { ok: true, sum: { basis: 'bill', cjItems: 7.8, cjDelivery: 5.52, profit: 11.05 } };
  const throwing = { getOrderBill: async () => { throw new Error('CJ down'); } };
  // A CJ read that throws, or answers as another order, logs a line: kept out of the test output.
  let warnSpy: ReturnType<typeof quietWarn>;
  beforeEach(() => { warnSpy = quietWarn(); });
  async function firstRun(): Promise<{ store: TenantStore; stored: OrderMoneyRow }> {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'awaiting-payment' });
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    await observeOrderMoney(store, adminWith(shopifyOrder()), bill(), cfg(), at(0));
    const stored = (await store.getOrderMoney('A'))!;
    expect(JSON.parse(stored.sum_json!)).toMatchObject(ON_BILL);
    return { store, stored };
  }
  /** A supplier line at an explicit time, so "newer" and "older" than the stored bill are certain. */
  async function supplierLine(store: TenantStore, kind: 'supplier-order-deleted' | 'supplier-order-gone', atIso: string) {
    await store.addOrderEvent('A', kind, 'CJ order SD1');
    await env.DB.prepare('UPDATE order_events SET at = ?1 WHERE shop = ?2 AND shopify_order_id = ?3 AND kind = ?4').bind(atIso, SHOP, 'A', kind).run();
  }
  /** The second run (20 minutes on, when the row is due again), then the stored sum, with the stored bill checked untouched. */
  async function secondRun(store: TenantStore, stored: OrderMoneyRow, cj: Parameters<typeof observeOrderMoney>[2]) {
    expect(await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), at(20))).toEqual({ read: 1, failed: 0 });
    const after = (await store.getOrderMoney('A'))!;
    expect(after.cj_bill_json).toBe(stored.cj_bill_json);
    expect(after.cj_bill_at).toBe(stored.cj_bill_at);
    return JSON.parse(after.sum_json!) as unknown;
  }

  it('is still used when CJ throws on a later read', async () => {
    const { store, stored } = await firstRun();
    expect(await secondRun(store, stored, throwing)).toMatchObject(ON_BILL);
  });
  it('is not used when a supplier-order-deleted line is newer than it', async () => {
    const { store, stored } = await firstRun();
    await supplierLine(store, 'supplier-order-deleted', '2026-12-17T12:10:00.000Z');
    expect(await secondRun(store, stored, throwing)).toEqual(NO_COST);
  });
  it('is not used when a supplier-order-gone line is newer than it', async () => {
    const { store, stored } = await firstRun();
    await supplierLine(store, 'supplier-order-gone', '2026-12-17T12:10:00.000Z');
    expect(await secondRun(store, stored, throwing)).toEqual(NO_COST);
  });
  it('is still used when the delete line is older than it (a re-created CJ order keeps the old line)', async () => {
    const { store, stored } = await firstRun();
    await supplierLine(store, 'supplier-order-deleted', '2026-12-17T11:50:00.000Z');
    expect(await secondRun(store, stored, throwing)).toMatchObject(ON_BILL);
  });
  it('is not used when CJ answers that it holds no such order', async () => {
    const { store, stored } = await firstRun();
    expect(await secondRun(store, stored, noBill)).toEqual(NO_COST);
  });
  it('is not used when it was read for another CJ order', async () => {
    const { store, stored } = await firstRun();
    await store.updateOrder('A', { cj_order_id: 'SD2' });
    expect(await secondRun(store, stored, throwing)).toEqual(NO_COST);
  });
  it('is not used when it does not say which CJ order it was read for', async () => {
    const { store } = await firstRun();
    const { forOrder: _gone, ...noFor } = JSON.parse((await store.getOrderMoney('A'))!.cj_bill_json!) as Record<string, unknown>;
    await env.DB.prepare('UPDATE order_money SET cj_bill_json = ?1 WHERE shop = ?2 AND shopify_order_id = ?3').bind(JSON.stringify(noFor), SHOP, 'A').run();
    const stored = (await store.getOrderMoney('A'))!;
    expect(await secondRun(store, stored, throwing)).toEqual(NO_COST);
  });
  it('is stored with the CJ order id it was read for', async () => {
    const { stored } = await firstRun();
    expect(JSON.parse(stored.cj_bill_json!)).toEqual({ status: 'UNSHIPPED', itemsUsd: 9.8, deliveryUsd: 6.94, totalUsd: 16.74, paymentDate: null, cjOrderCode: 'SD1', numericId: '9', forOrder: 'SD1' });
  });
  it('a bill CJ answers as another order is neither used nor stored, and the stored one does not stand in', async () => {
    const { store, stored } = await firstRun();
    const other = bill({ cjOrderCode: 'SD999', numericId: '999', itemsUsd: 1, deliveryUsd: 1, totalUsd: 2 });
    expect(await secondRun(store, stored, other)).toEqual(NO_COST);
    expect(warned(warnSpy)).toEqual(['order money: CJ answered as another order for order A']);
  });
  it('a bill that matches the CJ order by its numeric id only is used', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'awaiting-payment' });
    await store.updateOrder('A', { cj_order_id: '2612011345150667400' });
    await observeOrderMoney(store, adminWith(shopifyOrder()), bill({ cjOrderCode: 'SD2612011345150667400', numericId: '2612011345150667400' }), cfg(), opts);
    const row = (await store.getOrderMoney('A'))!;
    expect(JSON.parse(row.sum_json!)).toMatchObject(ON_BILL);
    expect(JSON.parse(row.cj_bill_json!)).toMatchObject({ forOrder: '2612011345150667400' });
    expect(warned(warnSpy)).toEqual([]);
  });
});

describe('moneyView', () => {
  const SUM = { paid: 24.99, tax: 0, duties: 0, cjItems: 8.11, cjDelivery: 5.2, fee: 0.62, feeEstimated: true, commission: 0, refunded: 0, profit: 11.06, minimum: 3, basis: 'quote', passes: true };
  const row = (over: Partial<OrderMoneyRow>): OrderMoneyRow => ({
    shop: SHOP, shopify_order_id: 'A', facts_json: null, facts_at: null, cj_quote_json: null, cj_bill_json: null, cj_bill_at: null,
    sum_json: null, attempts: 1, next_read_at: null, done: 0, created_at: '2026-12-17T12:00:00.000Z', updated_at: '2026-12-17T12:00:00.000Z', ...over
  });
  const withSum = (sum: unknown) => row({ sum_json: JSON.stringify({ ok: true, sum }), facts_at: '2026-12-17T12:00:00.000Z' });
  const { paid: _paid, ...noPaid } = SUM;
  const bad: [string, OrderMoneyRow][] = [
    ['sum_json that is not JSON', row({ sum_json: '{"ok":true,"sum":' })],
    ['an empty sum', withSum({})],
    ['a sum missing a numeric field', withSum(noPaid)],
    ['a numeric field given as a string', withSum({ ...SUM, fee: '0.62' })],
    ['a numeric field that was NaN (null after JSON)', withSum({ ...SUM, paid: NaN })],
    ['a basis of another word', withSum({ ...SUM, basis: 'guess' })],
  ];
  for (const [name, r] of bad) {
    it(`gives no sum, without throwing, for ${name}`, () => {
      const v = moneyView(r);
      expect(v).toMatchObject({ sum: null, why: null });
      expect(() => moneyRowText(v)).not.toThrow();
    });
  }
  it('gives no verdict, without throwing, for facts_json that is not JSON', () => {
    const v = moneyView(row({ facts_json: 'not json', facts_at: '2026-12-17T12:00:00.000Z' }));
    expect(v).toEqual({ sum: null, why: null, verdict: null, readAt: '2026-12-17T12:00:00.000Z' });
    expect(() => moneyRowText(v)).not.toThrow();
  });
  it('gives a real stored sum back whole', () => {
    expect(moneyView(withSum(SUM))).toEqual({ sum: SUM, why: null, verdict: null, readAt: '2026-12-17T12:00:00.000Z' });
  });
});

describe('nextMoneyRead', () => {
  const base = { ageHours: 1, status: 'queued' as const, hasCjOrder: false, feeRecorded: false, billRead: false, billPaid: false };
  it('reads a new order every 15 minutes, then every 6 hours', () => {
    expect(nextMoneyRead(base)).toEqual({ done: false, afterMinutes: 15 });
    expect(nextMoneyRead({ ...base, ageHours: 3 })).toEqual({ done: false, afterMinutes: 360 });
  });
  it('reads once a day when the fee and the CJ side are settled', () => {
    expect(nextMoneyRead({ ...base, status: 'fulfilled', hasCjOrder: true, feeRecorded: true, billRead: true })).toEqual({ done: false, afterMinutes: 1440 });
    expect(nextMoneyRead({ ...base, ageHours: 60, status: 'awaiting-payment', hasCjOrder: true, billRead: true, billPaid: true })).toEqual({ done: false, afterMinutes: 1440 });
    expect(nextMoneyRead({ ...base, ageHours: 60, status: 'cancelled' })).toEqual({ done: false, afterMinutes: 1440 });
  });
  it('keeps reading an unpaid CJ order, and a fee that may still arrive', () => {
    expect(nextMoneyRead({ ...base, ageHours: 60, status: 'awaiting-payment', hasCjOrder: true, billRead: true })).toEqual({ done: false, afterMinutes: 360 });
    expect(nextMoneyRead({ ...base, ageHours: 20, status: 'cancelled' })).toEqual({ done: false, afterMinutes: 360 });
  });
  it('stops after 45 days whatever else', () => {
    expect(nextMoneyRead({ ...base, ageHours: 45 * 24 + 1 })).toEqual({ done: true });
  });
  // Order flow part 1b: an order PawScout cancelled and refunded is settled as a cancelled one is.
  it('reads a declined order once a day, with or without a CJ order', () => {
    expect(nextMoneyRead({ ageHours: 72, status: 'declined', hasCjOrder: false, feeRecorded: true, billRead: false, billPaid: false })).toEqual({ done: false, afterMinutes: 1440 });
    expect(nextMoneyRead({ ageHours: 72, status: 'declined', hasCjOrder: true, feeRecorded: true, billRead: true, billPaid: false })).toEqual({ done: false, afterMinutes: 1440 });
  });
});

describe('quotedLiveFromTrail', () => {
  it('reads the newest quote line', () => {
    const line = (usd: number) => ({ kind: 'freight-quoted', detail: freightQuotedDetail('CN', 'GB', 2, { priceUsd: usd, days: '8-12', name: 'CJPacket' }, null) });
    expect(quotedLiveFromTrail([line(4), { kind: 'gate-passed', detail: null }, line(5.94)])).toEqual({ from: 'CN', to: 'GB', liveUsd: 5.94 });
    expect(quotedLiveFromTrail([{ kind: 'freight-quoted', detail: 'something else' }])).toBeNull();
    expect(quotedLiveFromTrail([])).toBeNull();
  });
});

describe('storedUnitPriceUsd', () => {
  const d = (variants: CjDetail['variants']): CjDetail => ({ pid: 'P', nameEn: 'X', images: [], descriptionHtml: '', variants, listedNum: 1, categoryName: 'c' });
  it('matches by sku, falls back to the only size, and refuses to guess between sizes', () => {
    expect(storedUnitPriceUsd(d([{ vid: 'a', name: 'S', sellPriceUsd: 4, sku: 'S1' }, { vid: 'b', name: 'M', sellPriceUsd: 6, sku: 'M1' }]), 'M1')).toBe(6);
    expect(storedUnitPriceUsd(d([{ vid: 'a', name: 'S', sellPriceUsd: 4, sku: 'S1' }]), 'OTHER')).toBe(4);
    expect(storedUnitPriceUsd(d([{ vid: 'a', name: 'S', sellPriceUsd: 4, sku: 'S1' }, { vid: 'b', name: 'M', sellPriceUsd: 6, sku: 'M1' }]), 'OTHER')).toBeNull();
    expect(storedUnitPriceUsd(d([{ vid: 'a', name: 'S', sellPriceUsd: 0, sku: 'S1' }]), 'S1')).toBeNull();
  });
  it('refuses the placeholder size and a size with no id, as matchVariant does', () => {
    expect(storedUnitPriceUsd(d([{ vid: 'default', name: 'Default', sellPriceUsd: 4, sku: 'S1' }]), 'S1')).toBeNull();
    expect(storedUnitPriceUsd(d([{ vid: 'default', name: 'Default', sellPriceUsd: 4, sku: 'S1' }]), 'OTHER')).toBeNull();
    expect(storedUnitPriceUsd(d([{ vid: '', name: 'S', sellPriceUsd: 4, sku: 'S1' }]), 'S1')).toBeNull();
  });
});
