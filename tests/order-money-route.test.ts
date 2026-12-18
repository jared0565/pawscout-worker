/// <reference types="@cloudflare/vitest-plugin" />
// POST /api/orders carries each order's stored money view and the ready-made
// line of text the console prints (order flow part 1a, shown only).
import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { SignJWT } from 'jose';
import { TenantStore } from '../src/tenant-store';
import { app } from '../src/index';
import { DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL, DEFAULT_INBOX, type Env } from '../src/types';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
afterEach(() => { vi.restoreAllMocks(); });

const SHOP = 'fs.myshopify.com';
const SECRET = 'test-shopify-secret';

async function bearer(): Promise<string> {
  return new SignJWT({ dest: `https://${SHOP}`, sub: '1' })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience((env as unknown as Env).SHOPIFY_API_KEY)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(SECRET));
}

async function seed(): Promise<TenantStore> {
  const store = new TenantStore(env.DB, SHOP);
  await store.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
  await store.seedConfig({
    collectionMap: {},
    gates: { popularityFloor: 50, priceMin: 5, priceMax: 80, relevance: 'title' },
    pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM,
    addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX,
    target: 16,
  });
  return store;
}

async function post(path: string, body: unknown): Promise<Response> {
  return app.request(path, { method: 'POST', headers: { Authorization: `Bearer ${await bearer()}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }, { ...env, SHOPIFY_API_SECRET: SECRET } as unknown as Env);
}

it('the orders list carries each order\'s money view and its text, and nothing where none was read', async () => {
  const store = await seed();
  for (const id of ['A', 'B']) await store.insertOrderIfNew({ shopifyOrderId: id, orderName: '#' + id, totalPrice: 24.99, currency: 'GBP', financialStatus: 'paid', riskLevel: null, status: 'queued', holdReasons: [], addressJson: null, lineItemsJson: null, fulfilAfter: null });
  await store.claimOrderMoneyRead('A', '2026-12-17T12:00:00.000Z', '2026-12-17T12:10:00.000Z');
  const sum = { paid: 24.99, tax: 0, duties: 0, cjItems: 8.11, cjDelivery: 5.2, fee: 0.62, feeEstimated: true, commission: 0, refunded: 0, profit: 11.06, minimum: 3, basis: 'quote', passes: true };
  await store.saveOrderMoney('A', { factsJson: JSON.stringify({ verdict: 'ACCEPT' }), sumJson: JSON.stringify({ ok: true, sum }), nextReadAt: null, done: false }, '2026-12-17T12:00:00.000Z');
  const body = await (await post('/api/orders', {})).json() as { orders: { id: string; money: unknown; moneyText: string }[] };
  const a = body.orders.find((o) => o.id === 'A')!;
  expect(a.money).toEqual({ sum, why: null, verdict: 'ACCEPT', readAt: '2026-12-17T12:00:00.000Z' });
  expect(a.moneyText).toBe("Profit GBP 11.06 (paid 24.99, tax 0.00, CJ 13.31, fee 0.62 estimated) on CJ's quote · Shopify fraud verdict: ACCEPT · read 2026-12-17 12:00 UTC · shown only, nothing acts on this yet");
  const b = body.orders.find((o) => o.id === 'B')!;
  expect(b.money).toBeNull();
  expect(b.moneyText).toBe('');
});

it('the orders list still answers, with no money on any order, when the money rows cannot be read', async () => {
  const store = await seed();
  for (const id of ['A', 'B']) await store.insertOrderIfNew({ shopifyOrderId: id, orderName: '#' + id, totalPrice: 24.99, currency: 'GBP', financialStatus: 'paid', riskLevel: null, status: 'queued', holdReasons: [], addressJson: null, lineItemsJson: null, fulfilAfter: null });
  vi.spyOn(TenantStore.prototype, 'listOrderMoney').mockRejectedValue(new TypeError('D1_ERROR: no such table: order_money'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const res = await post('/api/orders', {});
  expect(res.status).toBe(200);
  const body = await res.json() as { ok: boolean; orders: { id: string; money: unknown; moneyText: string }[] };
  expect(body.ok).toBe(true);
  expect(body.orders.map((o) => [o.id, o.money, o.moneyText]).sort()).toEqual([['A', null, ''], ['B', null, '']]);
  expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(['order money: the list could not read the money rows: TypeError']);
});
