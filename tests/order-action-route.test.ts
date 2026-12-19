/// <reference types="@cloudflare/vitest-plugin" />
// Order flow part 1b: POST /api/order-action refuses a button the order's
// state does not allow, and moves an order with one conditional write, so a
// press and the 15 minute order run cannot both act on one order.
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { SignJWT } from 'jose';
import { TenantStore, type OrderRow } from '../src/tenant-store';
import { NOT_ALLOWED_TEXT, BUSY_TEXT } from '../src/order-actions';
import { app } from '../src/index';
import type { Env } from '../src/types';

const SHOP = 'act.myshopify.com';
let store: TenantStore;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  store = new TenantStore(env.DB, SHOP);
  await store.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
});

async function seed(id: string, status: OrderRow['status']): Promise<void> {
  await store.insertOrderIfNew({
    shopifyOrderId: id, orderName: '#' + id, totalPrice: 20, currency: 'GBP', financialStatus: 'paid', riskLevel: 'low',
    status, holdReasons: [], addressJson: null, lineItemsJson: null, fulfilAfter: null
  });
}

const OP_SECRET = 'test-shopify-secret';
async function bearer(shop: string): Promise<string> {
  return new SignJWT({ dest: `https://${shop}`, sub: '1' })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience((env as unknown as Env).SHOPIFY_API_KEY)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(OP_SECRET));
}
async function post(path: string, body: unknown) {
  const e = { ...env, SHOPIFY_API_SECRET: OP_SECRET } as unknown as Env;
  const res = await app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await bearer(SHOP)}`, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }, e);
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

describe('POST /api/order-action', () => {
  it('refuses a button the order\'s state does not allow, and changes nothing', async () => {
    for (const [status, action] of [['submitted', 'release'], ['fulfilled', 'stop'], ['held', 'hold'], ['queued', 'release'], ['awaiting-payment', 'stop'], ['cancelled', 'release'], ['held', 'cancel-refund'], ['held', 'cj-delete-cancel-refund']] as const) {
      await seed(`${status}-${action}`, status);
      const r = await post('/api/order-action', { id: `${status}-${action}`, action });
      expect([r.status, r.json]).toEqual([409, { ok: false, error: NOT_ALLOWED_TEXT }]);
      expect((await store.getOrder(`${status}-${action}`))!.status).toBe(status);
      expect(await store.listOrderEvents(`${status}-${action}`)).toEqual([]);
    }
  });

  it('release, hold and stop each move the order with one conditional write and leave a trail line', async () => {
    await seed('H1', 'held');
    expect((await post('/api/order-action', { id: 'H1', action: 'release' })).json).toEqual({ ok: true, status: 'queued' });
    expect((await store.listOrderEvents('H1')).map((e) => [e.kind, e.detail])).toEqual([['operator-action', 'release'], ['released', null]]);
    expect((await post('/api/order-action', { id: 'H1', action: 'hold' })).json).toEqual({ ok: true, status: 'held' });
    expect((await post('/api/order-action', { id: 'H1', action: 'stop' })).json).toEqual({ ok: true, status: 'cancelled' });
  });

  it('refuses a press on a queued order the order run holds', async () => {
    await seed('Q1', 'queued');
    await store.claimDueOrder('Q1', new Date().toISOString(), new Date(Date.now() + 600_000).toISOString());
    const r = await post('/api/order-action', { id: 'Q1', action: 'stop' });
    expect([r.status, r.json]).toEqual([409, { ok: false, error: BUSY_TEXT }]);
  });

  it('no longer knows the old name of stop, and refuses an unknown action', async () => {
    await seed('Q2', 'queued');
    expect((await post('/api/order-action', { id: 'Q2', action: 'cancel' })).status).toBe(400);
    expect((await post('/api/order-action', { id: 'Q2', action: 'approve' })).status).toBe(400);
  });

  // The real route against the real store: an order whose CJ order is known
  // to be deleted or gone has no Release, in the list and at the press. The
  // second order is the control: the same state without that trail line.
  it('a held order whose CJ order is known gone has no Release, in the list and when one is sent anyway', async () => {
    await seed('G1', 'held');
    await seed('G2', 'held');
    await store.addOrderEvent('G1', 'supplier-order-gone', 'SD-G1 TRASH');
    const listed = (await post('/api/orders', {})).json.orders as { id: string; actions: unknown }[];
    expect(listed.find((o) => o.id === 'G1')!.actions).toEqual([{ act: 'stop', label: 'Stop in PawScout only' }]);
    expect(listed.find((o) => o.id === 'G2')!.actions).toEqual([{ act: 'release', label: 'Release' }, { act: 'stop', label: 'Stop in PawScout only' }]);
    const r = await post('/api/order-action', { id: 'G1', action: 'release' });
    expect([r.status, r.json]).toEqual([409, { ok: false, error: NOT_ALLOWED_TEXT }]);
    expect((await store.getOrder('G1'))!.status).toBe('held');
    expect((await post('/api/order-action', { id: 'G2', action: 'release' })).json).toEqual({ ok: true, status: 'queued' });
  });

  it('the orders list names each order\'s buttons with their labels', async () => {
    await seed('Q3', 'queued');
    const r = await post('/api/orders', {});
    expect((r.json.orders as { id: string; actions: unknown }[]).find((o) => o.id === 'Q3')!.actions)
      .toEqual([{ act: 'hold', label: 'Hold' }, { act: 'stop', label: 'Stop in PawScout only' }]);
  });
});
