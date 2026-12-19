/// <reference types="@cloudflare/vitest-plugin" />
// Order flow part 1b: POST /api/order-action refuses a button the order's
// state does not allow, and moves an order with one conditional write, so a
// press and the 15 minute order run cannot both act on one order.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { SignJWT } from 'jose';
import { TenantStore, type OrderRow } from '../src/tenant-store';
import { NOT_ALLOWED_TEXT, BUSY_TEXT, CANCEL_SCOPE_MISSING_TEXT } from '../src/order-actions';
import { STOP_CJ_UNPAID } from '../src/order-decline';
import { Vault } from '../src/vault';
import { app } from '../src/index';
import { DEFAULT_GATES, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, type TenantConfig, type Env } from '../src/types';

const SHOP = 'act.myshopify.com';
let store: TenantStore;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  store = new TenantStore(env.DB, SHOP);
  await store.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
});

afterEach(() => { vi.restoreAllMocks(); });

async function seed(id: string, status: OrderRow['status'], holdReasons: string[] = []): Promise<void> {
  await store.insertOrderIfNew({
    shopifyOrderId: id, orderName: '#' + id, totalPrice: 20, currency: 'GBP', financialStatus: 'paid', riskLevel: 'low',
    status, holdReasons, addressJson: null, lineItemsJson: null, fulfilAfter: null
  });
}

// For the cancel and refund press: a shop whose Shopify token the vault can
// really open, with a CJ credential and a config, and a network that answers
// as Shopify and CJ do. The route, the vault and both clients are the real
// ones; only fetch is faked.
const MIN_CFG = { collectionMap: {}, gates: DEFAULT_GATES, pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, target: 12 } as TenantConfig;
async function connectShop(o: { cj?: boolean } = {}): Promise<void> {
  const vault = await Vault.fromMasterKey(env.PAWSCOUT_MASTER_KEY);
  const dek = await vault.newTenantDek();
  await store.upsertTenant({ accessTokenEnc: await vault.seal(dek, 'shpat_test'), dekWrapped: dek, scopes: 's' });
  if (o.cj !== false) await store.putSupplierCredential('cj', await vault.seal(dek, 'cj-api-key'), 'cj');
  await store.seedConfig(MIN_CFG);
}
const orderNode = (o: { cancelledAt?: string | null; fin?: string; net?: string; refunded?: string } = {}) => ({ order: {
  cancelledAt: o.cancelledAt ?? null, displayFinancialStatus: o.fin ?? 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
  netPaymentSet: { shopMoney: { amount: o.net ?? '24.99', currencyCode: 'GBP' } },
  totalReceivedSet: { shopMoney: { amount: '24.99' } }, totalRefundedSet: { shopMoney: { amount: o.refunded ?? '0.00' } } } });
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** Fakes fetch. `scopes` is Shopify's whole answer to "which permissions does
 *  PawScout hold". The order reads open first, then cancelled and refunded;
 *  CJ answers "order not found", as it did live on 2026-12-18. */
function network(scopes: unknown): string[] {
  const calls: string[] = [];
  let reads = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/admin/api/')) {
      const query = String((JSON.parse(String(init?.body)) as { query?: unknown }).query);
      if (query.includes('currentAppInstallation')) { calls.push('scopes'); return answer(scopes); }
      if (query.includes('orderCancel(')) { calls.push('cancel'); return answer({ data: { orderCancel: { job: { id: 'gid://shopify/Job/1', done: false }, orderCancelUserErrors: [] } } }); }
      calls.push('read');
      return answer({ data: reads++ === 0 ? orderNode() : orderNode({ cancelledAt: '2026-12-20T10:00:05Z', fin: 'REFUNDED', net: '0.00', refunded: '24.99' }) });
    }
    if (url.includes('/authentication/getAccessToken')) {
      return answer({ result: true, data: { accessToken: 'cj-token', accessTokenExpiryDate: new Date(Date.now() + 14 * 86400_000).toISOString() } });
    }
    if (url.includes('/shopping/order/getOrderDetail')) {
      calls.push('cj');
      return answer({ code: 1600300, result: false, message: 'order not found', data: null, success: false }, 400);
    }
    throw new Error('a request this test does not expect');
  }) as typeof fetch);
  return calls;
}
const GRANTED = (...handles: string[]) => ({ data: { currentAppInstallation: { accessScopes: handles.map((handle) => ({ handle })) } } });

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
    for (const [status, action] of [['submitted', 'release'], ['fulfilled', 'stop'], ['held', 'hold'], ['queued', 'release'], ['awaiting-payment', 'stop'], ['cancelled', 'release']] as const) {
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
    const CANCEL_REFUND = { act: 'cancel-refund', label: 'Cancel and refund' };
    expect(listed.find((o) => o.id === 'G1')!.actions).toEqual([{ act: 'stop', label: 'Stop in PawScout only' }, CANCEL_REFUND]);
    expect(listed.find((o) => o.id === 'G2')!.actions).toEqual([{ act: 'release', label: 'Release' }, { act: 'stop', label: 'Stop in PawScout only' }, CANCEL_REFUND]);
    const r = await post('/api/order-action', { id: 'G1', action: 'release' });
    expect([r.status, r.json]).toEqual([409, { ok: false, error: NOT_ALLOWED_TEXT }]);
    expect((await store.getOrder('G1'))!.status).toBe('held');
    expect((await post('/api/order-action', { id: 'G2', action: 'release' })).json).toEqual({ ok: true, status: 'queued' });
  });

  it('the orders list names each order\'s buttons with their labels', async () => {
    await seed('Q3', 'queued');
    const r = await post('/api/orders', {});
    expect((r.json.orders as { id: string; actions: unknown }[]).find((o) => o.id === 'Q3')!.actions)
      .toEqual([{ act: 'hold', label: 'Hold' }, { act: 'stop', label: 'Stop in PawScout only' }, { act: 'cancel-refund', label: 'Cancel and refund' }]);
  });
});

describe('POST /api/order-action: Cancel and refund', () => {
  it('refuses Cancel and refund where the table does not allow it, and marks nothing', async () => {
    for (const status of ['awaiting-payment', 'submitted', 'fulfilled', 'cancelled', 'declining', 'declined'] as const) {
      await seed(`CR-${status}`, status);
      const r = await post('/api/order-action', { id: `CR-${status}`, action: 'cancel-refund' });
      expect([r.status, r.json]).toEqual([409, { ok: false, error: NOT_ALLOWED_TEXT }]);
      expect((await store.getOrder(`CR-${status}`))!.status).toBe(status);
    }
  });

  it('refuses the combined button until a cancel and refund has worked on this shop', async () => {
    await seed('CB1', 'held', [STOP_CJ_UNPAID]);
    const r = await post('/api/order-action', { id: 'CB1', action: 'cj-delete-cancel-refund' });
    expect([r.status, r.json]).toEqual([409, { ok: false, error: NOT_ALLOWED_TEXT }]);
    expect(await store.listOrderEvents('CB1')).toEqual([]);
  });

  it('the combined button is listed for an order stopped by an unpaid CJ order only once an order of this shop is declined', async () => {
    await seed('CB2', 'held', [STOP_CJ_UNPAID]);
    const buttons = async () => ((await post('/api/orders', {})).json.orders as { id: string; actions: { act: string }[] }[]).find((o) => o.id === 'CB2')!.actions.map((a) => a.act);
    expect(await buttons()).toEqual(['release', 'stop', 'cancel-refund']);
    await seed('CB3', 'declined');
    expect(await buttons()).toEqual(['release', 'stop', 'cj-delete-cancel-refund', 'cancel-refund']);
  });

  it('refuses before marking anything when Shopify cannot be reached', async () => {
    await seed('CR1', 'held');   // the test tenant's token ('tok' under the key 'd') is not one the vault can open
    const r = await post('/api/order-action', { id: 'CR1', action: 'cancel-refund' });
    expect([r.status, r.json]).toEqual([409, { ok: false, error: 'Shopify connection unavailable' }]);
    expect((await store.getOrder('CR1'))!.status).toBe('held');
    expect(await store.listOrderEvents('CR1')).toEqual([]);
  });

  it('refuses before marking anything when PawScout does not hold the permission to cancel orders', async () => {
    await connectShop();
    const calls = network(GRANTED('read_orders', 'write_products'));
    await seed('CR2', 'held');
    const r = await post('/api/order-action', { id: 'CR2', action: 'cancel-refund' });
    expect([r.status, r.json]).toEqual([409, { ok: false, error: CANCEL_SCOPE_MISSING_TEXT }]);
    expect(calls).toEqual(['scopes']);   // nothing was asked of CJ, and nothing was sent to Shopify
    expect((await store.getOrder('CR2'))!.status).toBe('held');
    expect(await store.listOrderEvents('CR2')).toEqual([]);
  });

  it('does not read "Shopify could not be asked" as "the permission is missing"', async () => {
    await connectShop();
    const calls = network({ errors: [{ message: 'Internal error' }] });
    await seed('CR3', 'held');
    const r = await post('/api/order-action', { id: 'CR3', action: 'cancel-refund' });
    expect([r.status, r.json]).toEqual([502, { ok: false, error: 'Shopify could not be asked which permissions PawScout holds (Internal error). Nothing was changed. Try again.' }]);
    expect(calls).toEqual(['scopes']);
    expect((await store.getOrder('CR3'))!.status).toBe('held');
    expect(await store.listOrderEvents('CR3')).toEqual([]);
  });

  it('refuses before marking anything when CJ is not connected', async () => {
    await connectShop({ cj: false });
    const calls = network(GRANTED('write_orders'));
    await seed('CR4', 'held');
    const r = await post('/api/order-action', { id: 'CR4', action: 'cancel-refund' });
    expect([r.status, r.json]).toEqual([409, { ok: false, error: 'CJ not connected' }]);
    expect(calls).toEqual(['scopes']);
    expect((await store.getOrder('CR4'))!.status).toBe('held');
    expect(await store.listOrderEvents('CR4')).toEqual([]);
  });

  // The whole press through the real route: the table, the vault, the
  // permission check, the real Shopify and CJ clients, the ending and the
  // owner's email door. CJ is asked before Shopify is touched, the cancel
  // goes out once, and the order is declined only on what Shopify shows.
  it('cancels and refunds an order CJ does not hold, and answers with what Shopify confirmed', async () => {
    await connectShop();
    const calls = network(GRANTED('read_orders', 'write_orders'));
    await seed('1004', 'held', ['high-risk']);
    const r = await post('/api/order-action', { id: '1004', action: 'cancel-refund' });
    expect([r.status, r.json]).toEqual([200, { ok: true, state: 'declined', text: 'Order #1004 is cancelled and GBP 24.99 was refunded in full. Shopify confirmed both.', status: 'declined' }]);
    expect(calls).toEqual(['scopes', 'cj', 'read', 'cancel', 'read']);
    const row = (await store.getOrder('1004'))!;
    expect([row.status, row.hold_reasons]).toEqual(['declined', '[]']);
    // No owner address is configured in this test, so the email ends as "nobody to tell".
    expect((await store.listOrderEvents('1004')).map((e) => [e.kind, e.detail])).toEqual([
      ['decline-started', 'was held'], ['operator-action', 'cancel-refund'], ['decline-cj-clear', 'none'], ['decline-cancel-sent', 'sent'],
      ['owner-alert-due', 'Order #1004 was cancelled and refunded in full'],
      ['decline-confirmed', 'cancelled 2026-12-20; refunded GBP 24.99'],
      ['owner-alert-unconfigured', 'Order #1004 was cancelled and refunded in full']]);
    // A second press finds nothing to do: the order has no such button any more.
    const again = await post('/api/order-action', { id: '1004', action: 'cancel-refund' });
    expect([again.status, again.json]).toEqual([409, { ok: false, error: NOT_ALLOWED_TEXT }]);
    expect(calls.filter((c) => c === 'cancel')).toHaveLength(1);
  });
});
