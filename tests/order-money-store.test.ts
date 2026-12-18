import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });

const SHOP = 'a.myshopify.com';
const SHOP2 = 'b.myshopify.com';
const NOW = '2026-12-17T12:00:00.000Z';
const LATER = '2026-12-17T12:10:00.000Z';
const SINCE = '2026-11-02T12:00:00.000Z';

async function seedOrder(store: TenantStore, shop: string, id: string, createdAt = '2026-12-17T11:00:00.000Z') {
  await store.insertOrderIfNew({ shopifyOrderId: id, orderName: '#' + id, totalPrice: 15, currency: 'GBP', financialStatus: 'paid', riskLevel: null, status: 'queued', holdReasons: [], addressJson: null, lineItemsJson: null, fulfilAfter: null });
  await env.DB.prepare('UPDATE orders SET created_at = ?1 WHERE shop = ?2 AND shopify_order_id = ?3').bind(createdAt, shop, id).run();
}

describe('order money store', () => {
  it('an order with no money row needs a read; a done one and a not yet due one do not', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, SHOP, 'A', '2026-12-17T11:01:00.000Z');
    await seedOrder(store, SHOP, 'B', '2026-12-17T11:02:00.000Z');
    await seedOrder(store, SHOP, 'C', '2026-12-17T11:03:00.000Z');
    expect(await store.claimOrderMoneyRead('B', NOW, LATER)).toBe(true);
    await store.saveOrderMoney('B', { nextReadAt: null, done: true }, NOW);
    expect(await store.claimOrderMoneyRead('C', NOW, LATER)).toBe(true); // due again only at LATER
    expect((await store.ordersNeedingMoneyRead(NOW, SINCE, 10)).map((o) => o.shopify_order_id)).toEqual(['A']);
    expect((await store.ordersNeedingMoneyRead(LATER, SINCE, 10)).map((o) => o.shopify_order_id)).toEqual(['A', 'C']);
  });
  it('leaves out an order made before the look-back, respects the limit, oldest first', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, SHOP, 'OLD', '2026-10-08T12:00:00.000Z');
    await seedOrder(store, SHOP, 'N1', '2026-12-01T12:00:00.000Z');
    await seedOrder(store, SHOP, 'N2', '2026-12-02T12:00:00.000Z');
    expect((await store.ordersNeedingMoneyRead(NOW, SINCE, 1)).map((o) => o.shopify_order_id)).toEqual(['N1']);
    expect((await store.ordersNeedingMoneyRead(NOW, SINCE, 10)).map((o) => o.shopify_order_id)).toEqual(['N1', 'N2']);
  });
  it('a second claim in the same moment is refused, and a done row is never claimed', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, SHOP, 'A');
    expect(await store.claimOrderMoneyRead('A', NOW, LATER)).toBe(true);
    expect(await store.claimOrderMoneyRead('A', NOW, LATER)).toBe(false);
    expect((await store.getOrderMoney('A'))?.attempts).toBe(1);
    await store.saveOrderMoney('A', { nextReadAt: null, done: true }, NOW);
    expect(await store.claimOrderMoneyRead('A', LATER, LATER)).toBe(false);
  });
  it('saving one field keeps the others, and stamps the time of the field given', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, SHOP, 'A');
    await store.claimOrderMoneyRead('A', NOW, LATER);
    await store.saveOrderMoney('A', { factsJson: '{"paid":24.99}', sumJson: '{"ok":false}', nextReadAt: LATER, done: false }, NOW);
    await store.saveOrderMoney('A', { cjBillJson: '{"totalUsd":16.74}', nextReadAt: null, done: true }, LATER);
    expect(await store.getOrderMoney('A')).toMatchObject({ facts_json: '{"paid":24.99}', facts_at: NOW, cj_bill_json: '{"totalUsd":16.74}', cj_bill_at: LATER, sum_json: '{"ok":false}', next_read_at: null, done: 1 });
  });
  it('lists rows by order id, for this shop only', async () => {
    const a = new TenantStore(env.DB, SHOP); const b = new TenantStore(env.DB, SHOP2);
    await seedOrder(a, SHOP, 'A'); await seedOrder(b, SHOP2, 'A');
    await a.claimOrderMoneyRead('A', NOW, LATER);
    expect([...(await a.listOrderMoney(['A', 'Z'])).keys()]).toEqual(['A']);
    expect((await b.listOrderMoney(['A'])).size).toBe(0);
    expect((await a.listOrderMoney([])).size).toBe(0);
  });
  it('adds up an order\'s eligible affiliate commission, and is 0 when there is none', async () => {
    const store = new TenantStore(env.DB, SHOP);
    const ins = `INSERT INTO affiliate_orders (shop, shopify_order_id, voucher_id, gross_gbp, discount_gbp, commission_gbp, eligible, created_at, updated_at) VALUES (?1, 'A', ?2, 30, 3, ?3, ?4, ?5, ?5)`;
    await env.DB.prepare(ins).bind(SHOP, 'V1', 1.25, 1, NOW).run();
    await env.DB.prepare(ins).bind(SHOP, 'V2', 9.99, 0, NOW).run();
    expect(await store.affiliateCommissionForOrder('A')).toBe(1.25);
    expect(await store.affiliateCommissionForOrder('NONE')).toBe(0);
  });
  it('finds the commission the ledger stored under Shopify\'s global id by the bare order number, and not another order\'s', async () => {
    const store = new TenantStore(env.DB, SHOP);
    const ins = `INSERT INTO affiliate_orders (shop, shopify_order_id, voucher_id, gross_gbp, discount_gbp, commission_gbp, eligible, created_at, updated_at) VALUES (?1, ?2, ?3, 30, 3, ?4, 1, ?5, ?5)`;
    await env.DB.prepare(ins).bind(SHOP, 'gid://shopify/Order/1001', 'V1', 2.5, NOW).run();
    await env.DB.prepare(ins).bind(SHOP, '1002', 'V1', 1.75, NOW).run();
    await env.DB.prepare(ins).bind(SHOP, 'gid://shopify/Order/10010', 'V1', 9.99, NOW).run();
    expect(await store.affiliateCommissionForOrder('1001')).toBe(2.5);
    expect(await store.affiliateCommissionForOrder('1002')).toBe(1.75);
    expect(await store.affiliateCommissionForOrder('1003')).toBe(0);
  });
  it('erasing an order, and erasing the shop, removes its money row', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, SHOP, 'A'); await seedOrder(store, SHOP, 'B');
    await store.claimOrderMoneyRead('A', NOW, LATER); await store.claimOrderMoneyRead('B', NOW, LATER);
    await store.redactOrders(['A']);
    expect(await store.getOrderMoney('A')).toBeNull();
    expect(await store.getOrderMoney('B')).not.toBeNull();
    await store.redactShop();
    expect(await store.getOrderMoney('B')).toBeNull();
  });
});
