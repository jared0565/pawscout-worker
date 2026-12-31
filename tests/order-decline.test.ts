/// <reference types="@cloudflare/vitest-plugin" />
// Order flow part 1b: the ending "Cancel and refund" (spec 7.8, steps 2 to 8).
// CJ is asked first, Shopify is read, the cancel is sent once, the order is
// read back until Shopify shows it cancelled and refunded in full, and the
// owner is told. The store, the alert door, the Shopify module and (in the
// last test) the CJ client are the real ones; only the network is faked.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore, type OrderRow } from '../src/tenant-store';
import { CjClient, type CjOrderAnswer, type CjHeldOrder } from '../src/cj';
import { AdminGraphqlError, AdminHttpError, type AdminGraphql } from '../src/shopify-admin';
import { ORDER_CANCEL_MUTATION } from '../src/shopify-order-cancel';
import {
  startDecline, continueDecline, pressDecline, resumeDeclines,
  STOP_CJ_UNPAID, STOP_CJ_LIVE, STOP_NO_ANSWER, STOP_SHOPIFY_REFUSED, STOP_NOT_CONFIRMED, STARTED_TEXT,
  type DeclineDeps, type DeclineOutcome
} from '../src/order-decline';

const SHOP = 'dec.myshopify.com';
const T0 = Date.parse('2026-12-20T10:00:00.000Z');
const node = (o: { cancelledAt?: string | null; fin?: string; ful?: string; net?: string; received?: string; refunded?: string; refunds?: [string, string][] } = {}) => ({ order: {
  cancelledAt: o.cancelledAt ?? null, displayFinancialStatus: o.fin ?? 'PAID', displayFulfillmentStatus: o.ful ?? 'UNFULFILLED',
  netPaymentSet: { shopMoney: { amount: o.net ?? '24.99', currencyCode: 'GBP' } },
  totalReceivedSet: { shopMoney: { amount: o.received ?? '24.99' } }, totalRefundedSet: { shopMoney: { amount: o.refunded ?? '0.00' } },
  transactions: [{ kind: 'SALE', status: 'SUCCESS', amountSet: { shopMoney: { amount: '24.99' } } },
    ...(o.refunds ?? []).map(([status, amount]) => ({ kind: 'REFUND', status, amountSet: { shopMoney: { amount } } }))] } });
const OPEN = node();
const DONE = node({ cancelledAt: '2026-12-20T10:00:05Z', fin: 'REFUNDED', net: '0.00', refunded: '24.99' });
/** Cancelled, with its refund still on its way: Shopify goes on reading it PAID with the full net payment (#1005, 2026-12-30). */
const PENDING = node({ cancelledAt: '2026-12-20T10:00:05Z', refunds: [['PENDING', '24.99']] });
const ACCEPTED = { orderCancel: { job: { id: 'gid://shopify/Job/1', done: false }, orderCancelUserErrors: [] } };
const userError = (message: string, code?: string) => ({ orderCancel: { job: null, orderCancelUserErrors: [{ field: ['orderId'], message, ...(code ? { code } : {}) }] } });
const NONE = { held: 'none' } as const;
const live = (id: string, status: string, extra: Partial<CjHeldOrder> = {}): CjOrderAnswer =>
  ({ held: 'order', order: { cjOrderId: `SD-${id}`, numericId: `N-${id}`, orderNum: id, status, paymentDate: null, ...extra } });
const held = (id: string, status: string): CjHeldOrder => ({ cjOrderId: `SD-${id}`, numericId: `N-${id}`, orderNum: id, status, paymentDate: null });   // what findOrderByNumber answers

let store: TenantStore;
let sent: { subject: string; text: string }[];
const clock = { t: T0 };

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  store = new TenantStore(env.DB, SHOP);
  sent = [];
  clock.t = T0;
});

type Reply = Record<string, unknown> | Error;
/** A fake Shopify. Reads answer in turn (the last repeats; an Error is thrown);
 *  the cancel answers `cancel` or throws it; `calls` gets 'read' or 'cancel'. */
function fakeAdmin(reads: Reply[], cancel: Reply = ACCEPTED, onCancel?: () => Promise<void>) {
  const calls: string[] = [];
  let n = 0;
  const admin: AdminGraphql = async (q) => {
    if (q === ORDER_CANCEL_MUTATION) {
      calls.push('cancel');
      if (onCancel) await onCancel();
      if (cancel instanceof Error) throw cancel;
      return cancel;
    }
    calls.push('read');
    const a = reads[Math.min(n++, reads.length - 1)];
    if (a instanceof Error) throw a;
    return a;
  };
  return { admin, calls };
}
/** A fake CJ. askOrderByNumber answers `asks` in turn (the last repeats; an
 *  Error is thrown) and records the number; findOrderByNumber answers `finds`
 *  the same way; deleteOrder records its id. */
function fakeCj(o: { asks: (CjOrderAnswer | Error)[]; finds?: (CjHeldOrder | null)[] }) {
  const asked: string[] = [];
  const deletes: string[] = [];
  let f = 0;
  const cj: NonNullable<DeclineDeps['cj']> = {
    async askOrderByNumber(n: string) {
      asked.push(n);
      const a = o.asks[Math.min(asked.length - 1, o.asks.length - 1)];
      if (a instanceof Error) throw a;
      return a;
    },
    async findOrderByNumber() {
      const finds = o.finds ?? [null];
      return finds[Math.min(f++, finds.length - 1)];
    },
    async deleteOrder(id: string) { deletes.push(id); }
  };
  return { cj, asked, deletes };
}
function deps(over: Partial<DeclineDeps>): DeclineDeps {
  return {
    store, admin: fakeAdmin([OPEN]).admin, cj: null, shop: SHOP, now: () => clock.t, pause: async () => {},
    send: async (subject, text) => { sent.push({ subject, text }); return 'sent'; },
    ...over
  };
}
async function seed(id: string, status: OrderRow['status'], holdReasons: string[] = [], cj: string | null = null): Promise<OrderRow> {
  await store.insertOrderIfNew({
    shopifyOrderId: id, orderName: '#' + id, totalPrice: 24.99, currency: 'GBP', financialStatus: 'paid', riskLevel: 'low',
    status, holdReasons, addressJson: null, lineItemsJson: null, fulfilAfter: null
  });
  if (cj) await store.updateOrder(id, { cj_order_id: cj });
  return (await store.getOrder(id))!;
}
const reasons = async (id: string) => JSON.parse((await store.getOrder(id))!.hold_reasons!) as string[];
const trail = async (id: string) => (await store.listOrderEvents(id)).map((e) => [e.kind, e.detail]);
const cancels = (calls: string[]) => calls.filter((c) => c === 'cancel').length;
/** What every answer and email carries once this cancel and refund has deleted the order at CJ. */
const DELETED = (cjId: string) => ` The unpaid order at CJ, ${cjId}, was deleted at your press and stays deleted.`;
const SENT_TEXT = 'The cancel was sent to Shopify, which has not confirmed it yet. PawScout reads the order again on each 15 minute run and emails you when Shopify shows it, or after an hour if it does not.';

describe('the cancel and refund ending', () => {
  it('an order CJ has never held is cancelled, refunded, read back and declined, and the owner is told once', async () => {
    const o = await seed('D1', 'queued');
    const sh = fakeAdmin([OPEN, DONE]); const cj = fakeCj({ asks: [NONE] }); const d = deps({ admin: sh.admin, cj: cj.cj });
    expect(await startDecline(d, o)).toBe('begun');
    const r = await continueDecline(d, 'D1', { attended: true });
    expect(r).toEqual({ state: 'declined', text: 'Order #D1 is cancelled and GBP 24.99 was refunded in full. Shopify confirmed both.' });
    expect(sh.calls).toEqual(['read', 'cancel', 'read']);
    expect(cj.asked).toEqual(['D1']);
    const row = (await store.getOrder('D1'))!;
    expect([row.status, row.hold_reasons, row.cancel_sent_at]).toEqual(['declined', '[]', new Date(T0).toISOString()]);
    expect((await store.listOrderEvents('D1')).map((e) => [e.kind, e.detail])).toEqual([
      ['decline-started', 'was queued'], ['decline-cj-clear', 'none'], ['decline-cancel-sent', 'sent'],
      ['owner-alert-due', 'Order #D1 was cancelled and refunded in full'],
      ['decline-confirmed', 'cancelled 2026-12-20; refunded GBP 24.99'],
      ['owner-alerted', 'Order #D1 was cancelled and refunded in full']]);
    expect(sent.map((s) => s.subject)).toEqual(['Order #D1 was cancelled and refunded in full']);
    expect(sent[0].text).toContain('CJ was asked first: it holds no order for this purchase.');
    expect(sent[0].text).toContain('https://dec.myshopify.com/admin/orders/D1');
  });

  it('CJ is asked before Shopify is touched, and a live unpaid order there stops everything', async () => {
    const o = await seed('D2', 'error', ['failed at pay'], 'SD-D2');
    const sh = fakeAdmin([OPEN]); const cj = fakeCj({ asks: [live('D2', 'CREATED')] }); const d = deps({ admin: sh.admin, cj: cj.cj });
    await startDecline(d, o);
    const r = await continueDecline(d, 'D2', { attended: true });
    expect(r).toEqual({ state: 'stopped', text: 'CJ holds an unpaid order for this purchase (SD-D2, CREATED). Nothing was cancelled or refunded. Remove it at CJ first: press Delete at CJ, cancel and refund if this order shows that button, or cancel it inside CJ, then press Cancel and refund again.' });
    expect([sh.calls, cj.deletes]).toEqual([[], []]);
    const row = (await store.getOrder('D2'))!;
    expect([row.status, row.hold_reasons]).toEqual(['held', JSON.stringify(['failed at pay', STOP_CJ_UNPAID])]);
    expect(sent).toEqual([]);   // the owner is reading the answer
  });

  it('a CJ order PawScout never recorded stops it too', async () => {
    const o = await seed('D3', 'held');   // no cj_order_id on the row
    const sh = fakeAdmin([OPEN]); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [live('D3', 'IN_CART')] }).cj });
    await startDecline(d, o);
    expect((await continueDecline(d, 'D3', { attended: true })).state).toBe('stopped');
    expect(JSON.parse((await store.getOrder('D3'))!.hold_reasons!)).toContain(STOP_CJ_UNPAID);
    expect(sh.calls).toEqual([]);
  });

  it('an empty or unreadable answer from CJ means wait, never "CJ holds none"', async () => {
    const o = await seed('D4', 'held');
    const sh = fakeAdmin([OPEN]); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [{ held: 'unreadable' }] }).cj });
    await startDecline(d, o);
    const r = await continueDecline(d, 'D4', { attended: true });
    expect(r.state).toBe('waiting');
    expect([(await store.getOrder('D4'))!.status, sh.calls]).toEqual(['declining', []]);
    expect((await store.listOrderEvents('D4')).map((e) => [e.kind, e.detail])).toContainEqual(['decline-waiting', 'CJ gave an answer PawScout cannot read']);
  });

  it('the owner\'s email is recorded as due before the order is ended', async () => {
    const o = await seed('D5', 'held');
    const d = deps({ admin: fakeAdmin([OPEN, DONE]).admin, cj: fakeCj({ asks: [NONE] }).cj });
    const seen: string[] = [];
    const end = store.endDecline.bind(store);
    store.endDecline = async (...a: Parameters<typeof end>) => { seen.push(...(await store.listOrderEvents('D5')).map((e) => e.kind)); return end(...a); };
    await startDecline(d, o);
    await continueDecline(d, 'D5', { attended: true });
    expect(seen).toContain('owner-alert-due');
    expect(seen).not.toContain('owner-alerted');
  });

  it('a confirmed or paid CJ order stops it with the settle-at-CJ wording', async () => {
    const cases: [string, CjOrderAnswer][] = [['L1', live('L1', 'UNPAID')], ['L2', live('L2', 'UNSHIPPED')], ['L3', live('L3', 'CREATED', { paymentDate: '2026-12-19 10:00:00' })]];
    for (const [id, answer] of cases) {
      const o = await seed(id, 'held');
      const sh = fakeAdmin([OPEN]); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [answer] }).cj });
      await startDecline(d, o);
      const r = await continueDecline(d, id, { attended: true });
      expect(r.state).toBe('stopped');
      if (id === 'L1') expect(r).toMatchObject({ text: 'CJ holds an order for this purchase that may be paid (SD-L1, UNPAID). Nothing was cancelled or refunded. Settle it at CJ first, then press Cancel and refund again.' });
      expect(await reasons(id)).toContain(STOP_CJ_LIVE);
      expect(sh.calls).toEqual([]);
    }
  });

  it('a CJ order shown as TRASH or CANCELLED does not stop it', async () => {
    const o = await seed('X', 'held');
    const d = deps({ admin: fakeAdmin([OPEN, DONE]).admin, cj: fakeCj({ asks: [live('X', 'trash')] }).cj });
    await startDecline(d, o);
    expect((await continueDecline(d, 'X', { attended: true })).state).toBe('declined');
    const t = await trail('X');
    expect(t).toContainEqual(['decline-cj-clear', 'SD-X TRASH']);
    expect(t).toContainEqual(['supplier-order-gone', 'SD-X TRASH']);
    expect(sent[0].text).toContain('CJ was asked first: it shows its order SD-X as TRASH.');
  });

  it('CJ not connected, not answering, or answering as another order means wait', async () => {
    const cases: [string, DeclineDeps['cj'], string][] = [
      ['W1', null, 'CJ is not connected'],
      ['W2', fakeCj({ asks: [new Error('boom')] }).cj, 'CJ did not answer'],
      ['W3', fakeCj({ asks: [live('OTHER', 'CREATED')] }).cj, 'CJ answered as another order']
    ];
    for (const [id, cj, phrase] of cases) {
      const o = await seed(id, 'held');
      const sh = fakeAdmin([OPEN]); const d = deps({ admin: sh.admin, cj });
      await startDecline(d, o);
      const r = await continueDecline(d, id, { attended: true });
      expect(r).toEqual({ state: 'waiting', text: `Not finished: ${phrase}. Nothing has been cancelled or refunded. PawScout tries again on each 15 minute run for up to an hour, and emails you the result.` });
      expect([(await store.getOrder(id))!.status, sh.calls]).toEqual(['declining', []]);
      const waits = async () => (await trail(id)).filter(([k]) => k === 'decline-waiting');
      expect(await waits()).toEqual([['decline-waiting', phrase]]);
      clock.t += 3 * 60_000;
      expect((await continueDecline(d, id, { attended: true })).state).toBe('waiting');
      expect(await waits()).toHaveLength(1);   // the same phrase is not written twice in a row
    }
  });

  it('a recorded CJ order id is asked for by itself when the order number finds nothing', async () => {
    const o = await seed('D7', 'held', [], 'SD9');
    const cj = fakeCj({ asks: [NONE, live('D7', 'CREATED')] }); const d = deps({ cj: cj.cj });
    await startDecline(d, o);
    const r = await continueDecline(d, 'D7', { attended: true });
    expect(cj.asked).toEqual(['D7', 'SD9']);
    expect(r.state).toBe('stopped');
    expect(await reasons('D7')).toContain(STOP_CJ_UNPAID);
  });

  it('Shopify not answering means wait', async () => {
    const o = await seed('D8', 'held');
    const sh = fakeAdmin([new Error('Shopify HTTP 503')]); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
    await startDecline(d, o);
    const r = await continueDecline(d, 'D8', { attended: true });
    expect(r.state).toBe('waiting');
    expect(sh.calls).not.toContain('cancel');
    expect((await store.getOrder('D8'))!.cancel_sent_at).toBeNull();
    expect(await trail('D8')).toContainEqual(['decline-waiting', 'Shopify did not answer']);
  });

  it('an order Shopify no longer has, has refunded, has fulfilled or does not show as paid is stopped with that reason and nothing is sent', async () => {
    const cases: [string, Reply, string, string][] = [
      ['S1', { order: null }, 'order-missing', 'not found'],
      ['S2', node({ fin: 'PARTIALLY_REFUNDED' }), 'refunded', 'refunded'],
      ['S3', node({ ful: 'FULFILLED' }), 'already-fulfilled', 'fulfilled'],
      ['S4', node({ fin: 'PENDING' }), 'not-paid', 'not paid in full']
    ];
    for (const [id, read, reason, words] of cases) {
      const o = await seed(id, 'held', ['kept']);
      const sh = fakeAdmin([read]); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
      await startDecline(d, o);
      const r = await continueDecline(d, id, { attended: true });
      expect(r).toEqual({ state: 'stopped', text: `Shopify shows this order as ${words}, so PawScout did not cancel it. Deal with it in Shopify.` });
      expect(await reasons(id)).toEqual(['kept', reason]);
      expect(sh.calls).toEqual(['read']);
      expect((await store.getOrder(id))!.status).toBe('held');
    }
  });

  it('an order somebody else already cancelled in Shopify is recorded, not cancelled again and not called declined', async () => {
    const o = await seed('D10', 'held', ['kept']);
    const sh = fakeAdmin([DONE]); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
    await startDecline(d, o);
    const r = await continueDecline(d, 'D10', { attended: true });
    expect(r).toEqual({ state: 'stopped', text: 'Shopify already shows this order as cancelled, so PawScout sent no cancel for it now. Check its refund in Shopify.' });
    expect(sh.calls).toEqual(['read']);
    const row = (await store.getOrder('D10'))!;
    expect([row.status, row.hold_reasons, row.cancel_sent_at]).toEqual(['cancelled', '["shopify-cancelled"]', null]);
    const t = await trail('D10');
    expect(t).toContainEqual(['decline-stopped', 'already cancelled in Shopify']);
    expect(t.map(([k]) => k)).not.toContain('decline-cancel-sent');
    expect(sent).toEqual([]);
  });

  it('the cancel is marked on the order before it is sent, and is never sent twice', async () => {
    const o = await seed('D9', 'held');
    let markAtSend: string | null | undefined;
    const sh = fakeAdmin([OPEN], new AdminHttpError(502), async () => { markAtSend = (await store.getOrder('D9'))!.cancel_sent_at; });
    const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
    await startDecline(d, o);
    expect(await continueDecline(d, 'D9', { attended: true })).toEqual({ state: 'waiting', text: SENT_TEXT });
    expect(markAtSend).toBe(new Date(T0).toISOString());   // the mark was on the row at the moment of the send
    clock.t += 3 * 60_000;
    expect((await continueDecline(d, 'D9', { attended: true })).state).toBe('waiting');
    expect(cancels(sh.calls)).toBe(1);
    expect((await store.getOrder('D9'))!.status).toBe('declining');
  });

  it('a cancel Shopify was too busy to take stops with the press-again sentence', async () => {
    const o = await seed('D17', 'held');
    const sh = fakeAdmin([OPEN, OPEN], new AdminGraphqlError('Throttled', ['THROTTLED']));
    const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
    await startDecline(d, o);
    const r = await continueDecline(d, 'D17', { attended: true });
    expect(r).toEqual({ state: 'stopped', text: 'Shopify was too busy to take the cancel. Nothing was cancelled or refunded. Press Cancel and refund again.' });
    expect(await reasons('D17')).toContain(STOP_SHOPIFY_REFUSED);
  });

  it('two callers at the same moment: one works, one is told busy', async () => {
    const o = await seed('D11', 'held');
    const sh = fakeAdmin([OPEN, DONE]); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
    await startDecline(d, o);
    const both = await Promise.all([continueDecline(d, 'D11', { attended: true }), continueDecline(d, 'D11', { attended: true })]);
    expect(both.filter((r) => r.state === 'busy')).toHaveLength(1);
    expect(cancels(sh.calls)).toBe(1);
  });

  it('a caller that lost the order while it waited on CJ sends nothing, ends nothing and leaves no email behind', async () => {
    const o = await seed('D18', 'held');
    const sh = fakeAdmin([OPEN, DONE]);
    let first = true;
    const cj: NonNullable<DeclineDeps['cj']> = {
      async askOrderByNumber() {
        if (first) {
          // This caller stalls on CJ past its claim, and another one does the whole job meanwhile.
          first = false;
          clock.t += 3 * 60_000;
          expect((await continueDecline(d, 'D18', { attended: true })).state).toBe('declined');
        }
        return NONE;
      },
      async findOrderByNumber() { return null; },
      async deleteOrder() {}
    };
    const d = deps({ admin: sh.admin, cj });
    await startDecline(d, o);
    expect(await continueDecline(d, 'D18', { attended: false })).toEqual({ state: 'busy' });
    expect(cancels(sh.calls)).toBe(1);
    expect(sent.map((s) => s.subject)).toEqual(['Order #D18 was cancelled and refunded in full']);
    expect((await trail('D18')).filter(([k]) => k === 'owner-alert-due')).toHaveLength(1);
    expect((await store.getOrder('D18'))!.status).toBe('declined');
  });

  it('a refusal from Shopify is read back before it is believed', async () => {
    const a = await seed('D19a', 'held');
    const da = deps({ admin: fakeAdmin([OPEN, DONE], userError('no', 'INVALID')).admin, cj: fakeCj({ asks: [NONE] }).cj });
    await startDecline(da, a);
    expect((await continueDecline(da, 'D19a', { attended: true })).state).toBe('declined');

    const b = await seed('D19b', 'held');
    const db = deps({ admin: fakeAdmin([OPEN, OPEN], userError('no', 'INVALID')).admin, cj: fakeCj({ asks: [NONE] }).cj });
    await startDecline(db, b);
    expect(await continueDecline(db, 'D19b', { attended: true })).toEqual({ state: 'stopped', text: 'Shopify refused the cancel (INVALID). Nothing was cancelled or refunded. Look at the order in Shopify.' });
    expect(await reasons('D19b')).toContain(STOP_SHOPIFY_REFUSED);
    expect(await trail('D19b')).toContainEqual(['decline-stopped', 'cancel-refund-stopped: Shopify refused the cancel: INVALID']);
  });

  it('cancelled but not refunded in full is never called declined', async () => {
    const o = await seed('D12', 'held');
    const sh = fakeAdmin([OPEN, node({ cancelledAt: '2026-12-20T10:00:05Z', fin: 'PAID', net: '24.99' })]);
    const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
    await startDecline(d, o);
    expect((await continueDecline(d, 'D12', { attended: true })).state).toBe('waiting');
    expect((await store.getOrder('D12'))!.status).toBe('declining');
    clock.t += 61 * 60_000;
    const r = await continueDecline(d, 'D12', { attended: false });
    expect(r).toEqual({ state: 'stopped', text: 'Shopify shows this order cancelled, but its refund is not complete an hour or more after the cancel was sent (PAID, GBP 24.99 not refunded). Check the refund in Shopify.' });
    const row = (await store.getOrder('D12'))!;
    expect([row.status, row.hold_reasons]).toEqual(['cancelled', '["shopify-cancelled","refund-not-confirmed"]']);
    expect(sent.map((s) => s.subject)).toEqual(['Order #D12 was cancelled, but its refund could not be confirmed']);
    expect(sent[0].text).toContain('PawScout has stopped checking this order.');
    expect(await trail('D12')).toContainEqual(['decline-unconfirmed', 'cancelled; PAID; net paid GBP 24.99']);
    expect(cancels(sh.calls)).toBe(1);
  });

  // Shopify marks a card refund pending for up to 2 business days. The order
  // is cancelled and the money is on its way, so this is neither a failure nor
  // finished: the order waits, marked on its row, and the owner is told once.
  describe('a refund that Shopify shows as pending', () => {
    const HOUR = 60 * 60_000, DAY = 24 * HOUR;
    const ON_ITS_WAY = (id: string) => `Order #${id} is cancelled in Shopify and its refund of GBP 24.99 is on its way. Shopify can show a refund as pending for up to 2 business days. PawScout reads the order again on each 15 minute run and emails you when the refund is complete, if it fails, or if it is still pending after 7 days.`;
    const WAY_SUBJECT = (id: string) => `Order #${id} was cancelled, and its refund is on its way`;
    const NOT_CONFIRMED = (id: string) => `Order #${id} was cancelled, but its refund could not be confirmed`;
    const state = async (id: string) => { const r = (await store.getOrder(id))!; return [r.status, r.hold_reasons]; };
    /** An order whose press ended with the refund pending; `later` answers every read after the press. */
    async function pressed(id: string, later: Reply[], reasonsBefore: string[] = []) {
      const o = await seed(id, 'held', reasonsBefore);
      const sh = fakeAdmin([OPEN, PENDING, PENDING, PENDING, ...later]);
      const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
      await startDecline(d, o);
      const press = await continueDecline(d, id, { attended: true });
      const run = (after: number) => { clock.t = T0 + after; return continueDecline(d, id, { attended: false }); };
      return { press, run, sh };
    }

    it('at the press: the owner is told so on the screen, not by email, and the row is marked', async () => {
      const { press } = await pressed('W1', [], ['on-hold']);
      expect(press).toEqual({ state: 'waiting', text: ON_ITS_WAY('W1') });
      expect(await state('W1')).toEqual(['declining', '["on-hold","refund-pending"]']);
      expect((await trail('W1')).slice(-1)).toEqual([['decline-waiting', 'Shopify shows the refund pending']]);
      expect(sent).toEqual([]);
    });

    it('seen first by the 15 minute run: the owner is emailed once, however many runs follow', async () => {
      const o = await seed('W2', 'held');
      const sh = fakeAdmin([OPEN, OPEN, OPEN, OPEN, PENDING]);
      const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
      await startDecline(d, o);
      expect(await continueDecline(d, 'W2', { attended: true })).toEqual({ state: 'waiting', text: SENT_TEXT });
      for (const after of [HOUR / 4, HOUR / 2, 2 * HOUR, 2 * DAY]) {
        clock.t = T0 + after;
        expect((await continueDecline(d, 'W2', { attended: false })).state).toBe('waiting');
      }
      expect(sent).toEqual([{ subject: WAY_SUBJECT('W2'), text: `${ON_ITS_WAY('W2')} Order in Shopify: https://dec.myshopify.com/admin/orders/W2` }]);
      expect((await trail('W2')).filter(([, v]) => v === 'Shopify shows the refund pending')).toHaveLength(1);
      expect(cancels(sh.calls)).toBe(1);
    });

    it('is still waited for long after the hour, and is declined once Shopify shows it refunded', async () => {
      const { run, sh } = await pressed('W3', [PENDING, DONE], ['on-hold']);
      expect((await run(6 * DAY)).state).toBe('waiting');
      expect(await store.hasDeclinedOrder()).toBe(false);
      expect((await run(6 * DAY + HOUR)).state).toBe('declined');
      expect(await state('W3')).toEqual(['declined', '[]']);
      expect(sent.map((s) => s.subject)).toEqual(['Order #W3 was cancelled and refunded in full']);
      expect(cancels(sh.calls)).toBe(1);
    });

    it('a read that fails days later is only a wait: the order is not held and the button does not come back', async () => {
      const { run, sh } = await pressed('W4', [new Error('Shopify HTTP 503'), PENDING]);
      expect((await run(2 * DAY)).state).toBe('waiting');
      expect(await state('W4')).toEqual(['declining', '["refund-pending"]']);
      expect((await run(2 * DAY + HOUR)).state).toBe('waiting');
      expect(sent).toEqual([]);
      expect(cancels(sh.calls)).toBe(1);
    });

    // Between "pending" and "refunded in full" Shopify may show neither: the
    // refund's transaction has settled and the order's money has not caught
    // up, or the transactions could not be read that once. One such read must
    // not end an order whose refund is known to be on its way.
    const SETTLING = node({ cancelledAt: '2026-12-20T10:00:05Z', refunds: [['SUCCESS', '24.99']] });
    const NO_LIST = { order: { ...SETTLING.order, transactions: null } };
    it('a read that shows the refund neither pending, failed nor complete is only a wait', async () => {
      const { run } = await pressed('W11', [SETTLING, NO_LIST, DONE]);
      expect((await run(2 * DAY)).state).toBe('waiting');
      expect((await run(2 * DAY + HOUR)).state).toBe('waiting');
      expect(await state('W11')).toEqual(['declining', '["refund-pending"]']);
      expect((await trail('W11')).slice(-1)).toEqual([['decline-waiting', 'Shopify has not shown the refund complete yet']]);
      expect(sent).toEqual([]);
      expect((await run(2 * DAY + 2 * HOUR)).state).toBe('declined');
      expect(sent.map((s) => s.subject)).toEqual(['Order #W11 was cancelled and refunded in full']);
    });

    it('still neither after 7 days: PawScout stops checking and says how long it waited', async () => {
      const { run } = await pressed('W12', [SETTLING]);
      expect(await run(7 * DAY)).toEqual({ state: 'stopped', text: 'Shopify shows this order cancelled, but its refund is not complete 7 days after the cancel was sent (PAID, GBP 24.99 not refunded). Check the refund in Shopify.' });
      expect(await state('W12')).toEqual(['cancelled', '["shopify-cancelled","refund-not-confirmed"]']);
      expect(sent.map((s) => s.subject)).toEqual([NOT_CONFIRMED('W12')]);
    });

    it('a refund that then fails is told on that run', async () => {
      const { run } = await pressed('W5', [node({ cancelledAt: '2026-12-20T10:00:05Z', refunds: [['FAILURE', '24.99']] })]);
      expect(await run(2 * DAY)).toEqual({ state: 'stopped', text: 'Shopify shows this order cancelled, but its refund failed (PAID, GBP 24.99 not refunded). Check the refund in Shopify.' });
      expect(await state('W5')).toEqual(['cancelled', '["shopify-cancelled","refund-not-confirmed"]']);
      expect(sent.map((s) => s.subject)).toEqual([NOT_CONFIRMED('W5')]);
      expect(await trail('W5')).toContainEqual(['decline-unconfirmed', 'cancelled; refund failed; PAID; net paid GBP 24.99']);
    });

    it('a failed refund with a newer one pending is still on its way', async () => {
      const { run } = await pressed('W6', [node({ cancelledAt: '2026-12-20T10:00:05Z', refunds: [['FAILURE', '24.99'], ['PENDING', '24.99']] })]);
      expect((await run(2 * DAY)).state).toBe('waiting');
      expect(sent).toEqual([]);
    });

    it('still pending after 7 days: PawScout stops checking and tells the owner', async () => {
      const { run } = await pressed('W7', [PENDING]);
      expect((await run(7 * DAY - HOUR / 4)).state).toBe('waiting');
      expect(await run(7 * DAY)).toEqual({ state: 'stopped', text: 'Shopify shows this order cancelled, but its refund is still pending 7 days after the cancel was sent (PAID, GBP 24.99 not refunded). Check the refund in Shopify.' });
      expect(await state('W7')).toEqual(['cancelled', '["shopify-cancelled","refund-not-confirmed"]']);
      expect(sent.map((s) => s.subject)).toEqual([NOT_CONFIRMED('W7')]);
      expect(await trail('W7')).toContainEqual(['decline-unconfirmed', 'cancelled; refund pending; PAID; net paid GBP 24.99']);
    });

    it('not readable at the end of the 7 days: ended as cancelled, never held with the button', async () => {
      const { run } = await pressed('W8', [new Error('Shopify HTTP 503')], ['on-hold']);
      expect(await run(7 * DAY)).toEqual({ state: 'stopped', text: 'Shopify showed this order cancelled with its refund pending, but could not be read 7 days after the cancel was sent, so PawScout does not know whether the refund was completed. Check the refund in Shopify.' });
      expect(await state('W8')).toEqual(['cancelled', '["shopify-cancelled","refund-not-confirmed"]']);
      expect(sent.map((s) => s.subject)).toEqual([NOT_CONFIRMED('W8')]);
      expect(await trail('W8')).toContainEqual(['decline-unconfirmed', 'cancelled; refund pending when last read; Shopify could not be read']);
    });

    it('a pending refund on an order Shopify does not show cancelled changes nothing: held after the hour, without the mark', async () => {
      const { run } = await pressed('W9', [node({ refunds: [['PENDING', '24.99']] })], ['on-hold']);
      expect((await run(2 * HOUR)).state).toBe('stopped');
      expect(await state('W9')).toEqual(['held', JSON.stringify(['on-hold', STOP_NOT_CONFIRMED])]);
    });

    it('a run that cannot record the email leaves the row unmarked, so the next run tells the owner', async () => {
      const o = await seed('W10', 'held');
      const d = deps({ admin: fakeAdmin([OPEN, OPEN, OPEN, OPEN, PENDING]).admin, cj: fakeCj({ asks: [NONE] }).cj });
      await startDecline(d, o);
      await continueDecline(d, 'W10', { attended: true });
      const real = store.addOrderEvent.bind(store);
      const spy = vi.spyOn(store, 'addOrderEvent').mockImplementation(async (id, kind, detail) => (kind === 'owner-alert-due' ? false : real(id, kind, detail)));
      clock.t = T0 + HOUR / 4;
      expect((await continueDecline(d, 'W10', { attended: false })).state).toBe('waiting');
      spy.mockRestore();
      expect(await state('W10')).toEqual(['declining', '[]']);
      clock.t = T0 + HOUR / 2;
      await continueDecline(d, 'W10', { attended: false });
      expect(sent.map((s) => s.subject)).toEqual([WAY_SUBJECT('W10')]);
      expect(await state('W10')).toEqual(['declining', '["refund-pending"]']);
    });
  });

  it('not confirmed an hour after the cancel was sent: the owner is told and the order is held with the button again', async () => {
    // What the owner is told follows what the deciding read showed: an order
    // Shopify shows open with nothing refunded, one it shows open with a
    // refund on it, and one Shopify could not be read for at all.
    const cases: [string, Reply[], string][] = [
      ['D13', [OPEN], 'Shopify has not shown this order as cancelled an hour after the cancel was sent. Nothing shows as refunded. Look at the order in Shopify, or press Cancel and refund again.'],
      ['D13b', [OPEN, node({ fin: 'PARTIALLY_REFUNDED', net: '19.99', refunded: '5.00' })], 'Shopify has not shown this order as cancelled an hour after the cancel was sent. It shows GBP 5.00 refunded. Look at the order in Shopify, or press Cancel and refund again.'],
      ['D14', [OPEN, new Error('Shopify HTTP 503')], 'Shopify could not be read an hour after the cancel was sent, so PawScout does not know whether this order was cancelled or refunded. Look at the order in Shopify before you press Cancel and refund again.']
    ];
    for (const [id, reads, told] of cases) {
      const o = await seed(id, 'held', ['kept']);
      const sh = fakeAdmin(reads); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
      await startDecline(d, o);
      expect(await continueDecline(d, id, { attended: true })).toEqual({ state: 'waiting', text: SENT_TEXT });
      clock.t += 61 * 60_000;
      const r = await continueDecline(d, id, { attended: true });
      expect(r).toEqual({ state: 'stopped', text: told });
      expect((await store.getOrder(id))!.status).toBe('held');
      expect(sent.find((m) => m.subject === `Order #${id}: the cancel and refund could not be confirmed`)!.text).toBe(`${told} Order in Shopify: https://dec.myshopify.com/admin/orders/${id}`);
      expect(await reasons(id)).toEqual(['kept', STOP_NOT_CONFIRMED]);
      // Told by email also when the owner is at the console: this one is always sent.
      expect(sent.filter((s) => s.subject === `Order #${id}: the cancel and refund could not be confirmed`)).toHaveLength(1);
      expect(cancels(sh.calls)).toBe(1);
    }
  });

  it('a cancel that could not be sent within an hour gives up, and an unattended stop emails the owner once', async () => {
    const o = await seed('D15', 'held');
    const sh = fakeAdmin([OPEN]); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [new Error('down')] }).cj });
    await startDecline(d, o);
    expect((await continueDecline(d, 'D15', { attended: false })).state).toBe('waiting');
    clock.t += 61 * 60_000;
    const r = await continueDecline(d, 'D15', { attended: false });
    expect(r).toEqual({ state: 'stopped', text: 'PawScout could not get the answers it needs within an hour, so nothing was cancelled or refunded. Press Cancel and refund again to retry.' });
    expect(await reasons('D15')).toContain(STOP_NO_ANSWER);
    expect(sent.map((s) => s.subject)).toEqual(['Order #D15: the cancel and refund was stopped']);
    expect(sent[0].text).toContain('https://dec.myshopify.com/admin/orders/D15');
    const kinds = (await trail('D15')).map(([k]) => k);
    expect(kinds.indexOf('owner-alert-due')).toBeGreaterThan(-1);
    expect(kinds.indexOf('owner-alert-due')).toBeLessThan(kinds.indexOf('decline-stopped'));
    expect(sh.calls).toEqual([]);
  });

  it('a second cancel and refund on the same order can email its stop again', async () => {
    const o = await seed('D15b', 'held');
    const d = deps({ cj: fakeCj({ asks: [new Error('down')] }).cj });
    for (let round = 1; round <= 2; round++) {
      expect(await startDecline(d, round === 1 ? o : (await store.getOrder('D15b'))!)).toBe('begun');
      await continueDecline(d, 'D15b', { attended: false });
      clock.t += 61 * 60_000;
      expect((await continueDecline(d, 'D15b', { attended: false })).state).toBe('stopped');
      // The first round's markers are before the newest decline-started line, so the second is told again.
      expect(sent.filter((s) => s.subject === 'Order #D15b: the cancel and refund was stopped')).toHaveLength(round);
    }
  });

  it('an order nobody paid for is declined with nothing refunded', async () => {
    const o = await seed('D16', 'held');
    const sh = fakeAdmin([node({ net: '0.00', received: '0.00' }), node({ cancelledAt: '2026-12-20T10:00:05Z', net: '0.00', received: '0.00' })]);
    const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [NONE] }).cj });
    await startDecline(d, o);
    expect(await continueDecline(d, 'D16', { attended: true })).toEqual({ state: 'declined', text: 'Order #D16 is cancelled. Nothing had been paid for it, so nothing was refunded.' });
    expect(sent[0].text).toContain('Order #D16 was cancelled in Shopify. Nothing had been paid for it, so nothing was refunded.');
  });

  it('the combined press deletes at CJ only after Shopify has been read as cancellable, then cancels', async () => {
    const o = await seed('D20', 'held', [STOP_CJ_UNPAID], 'SD-D20');
    const sh = fakeAdmin([OPEN, OPEN, DONE]);
    const cj = fakeCj({ asks: [live('D20', 'CREATED')], finds: [held('D20', 'CREATED'), held('D20', 'TRASH')] });
    const d = deps({ admin: sh.admin, cj: cj.cj });
    await startDecline(d, o);
    expect((await continueDecline(d, 'D20', { attended: true, deleteAtCj: true })).state).toBe('declined');
    expect(sh.calls).toEqual(['read', 'read', 'cancel', 'read']);
    expect(cj.deletes).toEqual(['N-D20']);
    const t = await trail('D20');
    expect(t).toContainEqual(['supplier-order-deleted', 'SD-D20']);
    expect(t).toContainEqual(['decline-cj-clear', 'SD-D20 deleted']);
    expect(sent[0].text).toContain('Its unpaid order at CJ, SD-D20, was deleted first at your press.');
    expect(await reasons('D20')).toEqual([]);
  });

  it('the combined press deletes nothing when Shopify would not let the order be cancelled', async () => {
    const o = await seed('D21', 'held');
    const cj = fakeCj({ asks: [live('D21', 'CREATED')], finds: [held('D21', 'CREATED')] });
    const d = deps({ admin: fakeAdmin([node({ fin: 'PARTIALLY_REFUNDED' })]).admin, cj: cj.cj });
    await startDecline(d, o);
    expect((await continueDecline(d, 'D21', { attended: true, deleteAtCj: true })).state).toBe('stopped');
    expect(await reasons('D21')).toEqual(['refunded']);
    expect(cj.deletes).toEqual([]);
  });

  it('a delete CJ refuses stops the cancel with CJ\'s order still named', async () => {
    const o = await seed('D22', 'held');
    const sh = fakeAdmin([OPEN]);
    const cj = fakeCj({ asks: [live('D22', 'CREATED')], finds: [held('D22', 'UNPAID')] });
    const d = deps({ admin: sh.admin, cj: cj.cj });
    await startDecline(d, o);
    const r = await continueDecline(d, 'D22', { attended: true, deleteAtCj: true });
    expect(r).toEqual({ state: 'stopped', text: "CJ shows this order as UNPAID, and CJ deletes only an order that is CREATED or IN_CART. Cancel it in CJ's dashboard instead." });
    expect(await reasons('D22')).toContain(STOP_CJ_UNPAID);
    expect(await trail('D22')).toContainEqual(['decline-stopped', `${STOP_CJ_UNPAID}: SD-D22 CREATED`]);
    expect(cancels(sh.calls)).toBe(0);
  });

  // The combined press deletes at CJ first, and that cannot be undone. Every
  // answer and email after it says so, also one that says nothing was
  // cancelled or refunded in Shopify.
  it('once the combined press has deleted at CJ, a refused cancel still says the CJ order was deleted', async () => {
    const o = await seed('D24', 'held', [STOP_CJ_UNPAID], 'SD-D24');
    const sh = fakeAdmin([OPEN], userError('no', 'INVALID'));
    const cj = fakeCj({ asks: [live('D24', 'CREATED')], finds: [held('D24', 'CREATED'), held('D24', 'TRASH')] });
    const d = deps({ admin: sh.admin, cj: cj.cj });
    await startDecline(d, o);
    const r = await continueDecline(d, 'D24', { attended: true, deleteAtCj: true });
    expect(r).toEqual({ state: 'stopped', text: 'Shopify refused the cancel (INVALID). Nothing was cancelled or refunded. Look at the order in Shopify.' + DELETED('SD-D24') });
    expect(cj.deletes).toEqual(['N-D24']);
    expect(await reasons('D24')).toEqual([STOP_SHOPIFY_REFUSED]);   // "CJ holds an unpaid order" no longer stands
    expect(cancels(sh.calls)).toBe(1);
  });

  it('once the combined press has deleted at CJ, a wait and the give-up email an hour later both say so', async () => {
    const o = await seed('D25', 'held', [STOP_CJ_UNPAID], 'SD-D25');
    const sh = fakeAdmin([OPEN, new Error('Shopify HTTP 503')]);   // readable before the delete, not after it
    const cj = fakeCj({ asks: [live('D25', 'CREATED'), live('D25', 'TRASH')], finds: [held('D25', 'CREATED'), held('D25', 'TRASH')] });
    const d = deps({ admin: sh.admin, cj: cj.cj });
    await startDecline(d, o);
    expect(await continueDecline(d, 'D25', { attended: true, deleteAtCj: true })).toEqual({
      state: 'waiting',
      text: 'Not finished: Shopify did not answer. Nothing has been cancelled or refunded. PawScout tries again on each 15 minute run for up to an hour, and emails you the result.' + DELETED('SD-D25')
    });
    expect(cj.deletes).toEqual(['N-D25']);
    clock.t += 61 * 60_000;
    const gaveUp = 'PawScout could not get the answers it needs within an hour, so nothing was cancelled or refunded. Press Cancel and refund again to retry.' + DELETED('SD-D25');
    expect(await continueDecline(d, 'D25', { attended: false })).toEqual({ state: 'stopped', text: gaveUp });
    expect(sent.map((m) => [m.subject, m.text])).toEqual([['Order #D25: the cancel and refund was stopped', `${gaveUp} Order in Shopify: https://dec.myshopify.com/admin/orders/D25`]]);
    expect(cancels(sh.calls)).toBe(0);
  });

  it('a cancel the run finishes after the press deleted at CJ still says who deleted it', async () => {
    const o = await seed('D26', 'held', [STOP_CJ_UNPAID], 'SD-D26');
    const sh = fakeAdmin([OPEN, new Error('Shopify HTTP 503'), OPEN, DONE]);
    const cj = fakeCj({ asks: [live('D26', 'CREATED'), live('D26', 'TRASH')], finds: [held('D26', 'CREATED'), held('D26', 'TRASH')] });
    const d = deps({ admin: sh.admin, cj: cj.cj });
    await startDecline(d, o);
    expect((await continueDecline(d, 'D26', { attended: true, deleteAtCj: true })).state).toBe('waiting');
    clock.t += 15 * 60_000;
    // The run asks CJ again and reads its order as TRASH: that newer line must
    // not replace "deleted at your press" in what the owner is told.
    expect(await continueDecline(d, 'D26', { attended: false })).toEqual({
      state: 'declined', text: 'Order #D26 is cancelled and GBP 24.99 was refunded in full. Shopify confirmed both.' + DELETED('SD-D26')
    });
    expect(await trail('D26')).toContainEqual(['decline-cj-clear', 'SD-D26 TRASH']);
    expect(sent[0].text).toContain('Its unpaid order at CJ, SD-D26, was deleted first at your press.');
    expect(sent[0].text).not.toContain('it shows its order SD-D26 as');
    expect(cj.deletes).toEqual(['N-D26']);
  });

  it('an order CJ already shows gone at the combined press is not called deleted by PawScout', async () => {
    const o = await seed('D27', 'held', [STOP_CJ_UNPAID], 'SD-D27');
    const sh = fakeAdmin([OPEN, OPEN, DONE]);
    // Live when asked, gone by the time the delete looks: somebody removed it at CJ in between.
    const cj = fakeCj({ asks: [live('D27', 'CREATED')], finds: [held('D27', 'TRASH')] });
    const d = deps({ admin: sh.admin, cj: cj.cj });
    await startDecline(d, o);
    expect(await continueDecline(d, 'D27', { attended: true, deleteAtCj: true })).toEqual({
      state: 'declined', text: 'Order #D27 is cancelled and GBP 24.99 was refunded in full. Shopify confirmed both.'
    });
    expect(cj.deletes).toEqual([]);
    expect(await trail('D27')).toContainEqual(['decline-cj-clear', 'SD-D27 gone']);
    expect(sent[0].text).toContain('CJ was asked first: it shows its order SD-D27 as gone.');
    expect(sent[0].text).not.toContain('deleted');
  });

  it('the 15 minute run never deletes at CJ', async () => {
    const o = await seed('D23', 'held');
    const cj = fakeCj({ asks: [live('D23', 'CREATED')], finds: [held('D23', 'CREATED'), held('D23', 'TRASH')] });
    const d = deps({ cj: cj.cj });
    await startDecline(d, o);
    expect(await resumeDeclines(d)).toEqual({ checked: 1, declined: 0, stopped: 1, waiting: 0 });
    expect(cj.deletes).toEqual([]);
    expect(sent.map((s) => s.subject)).toEqual(['Order #D23: the cancel and refund was stopped']);
  });

  it('pressDecline: a refusal, the trail line, and a run that took the order first', async () => {
    const gone = await seed('P0', 'submitted');
    const d = deps({ admin: fakeAdmin([OPEN, DONE]).admin, cj: fakeCj({ asks: [NONE] }).cj });
    expect(await pressDecline(d, gone, 'cancel-refund')).toEqual({ refused: 'gone' });
    expect(await trail('P0')).toEqual([]);

    const ok = await seed('P2', 'held');
    expect(await pressDecline(d, ok, 'cancel-refund')).toMatchObject({ state: 'declined' });
    expect((await trail('P2')).slice(0, 2)).toEqual([['decline-started', 'was held'], ['operator-action', 'cancel-refund']]);

    const taken = await seed('P3', 'held');
    vi.spyOn(store, 'claimDecline').mockResolvedValue(false);   // the 15 minute run took it in the same moment
    expect(await pressDecline(d, taken, 'cancel-refund')).toEqual({ state: 'waiting', text: STARTED_TEXT });
    expect((await store.getOrder('P3'))!.status).toBe('declining');
  });

  it('pressDecline: a failure after the order was taken answers "started", and the 15 minute run goes on with it', async () => {
    const o = await seed('P5', 'held');
    const sh = fakeAdmin([OPEN, DONE]);
    const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [{ held: 'unreadable' }, NONE] }).cj });
    const list = store.listOrderEvents.bind(store);
    let broken = true;
    store.listOrderEvents = async (id: string) => { if (broken) throw new Error('database is locked'); return list(id); };
    expect(await pressDecline(d, o, 'cancel-refund')).toEqual({ state: 'waiting', text: STARTED_TEXT });
    expect((await store.getOrder('P5'))!.status).toBe('declining');
    broken = false;
    clock.t += 3 * 60_000;
    expect(await resumeDeclines(d)).toEqual({ checked: 1, declined: 1, stopped: 0, waiting: 0 });
    expect((await store.getOrder('P5'))!.status).toBe('declined');
  });

  it('nothing personal reaches the trail or a hold reason', async () => {
    const a = await seed('P1', 'held');
    const da = deps({ cj: fakeCj({ asks: [live('P1', 'shipped to Jane Doe')] }).cj });
    await startDecline(da, a);
    await continueDecline(da, 'P1', { attended: true });
    const b = await seed('P4', 'held');
    const db = deps({ admin: fakeAdmin([OPEN, OPEN], userError('Jane Doe, 1 High Street')).admin, cj: fakeCj({ asks: [NONE] }).cj });
    await startDecline(db, b);
    await continueDecline(db, 'P4', { attended: true });
    for (const id of ['P1', 'P4']) {
      const written = JSON.stringify([await trail(id), await reasons(id)]);
      expect(written).not.toContain('Jane');
      expect(written).not.toContain('High Street');
    }
    expect(await trail('P1')).toContainEqual(['decline-stopped', `${STOP_CJ_LIVE}: SD-P1 a status PawScout does not recognise`]);
    expect(await trail('P4')).toContainEqual(['decline-stopped', `${STOP_SHOPIFY_REFUSED}: OTHER`]);
  });

  it('resumeDeclines finishes what it can and one failing order does not stop the rest', async () => {
    for (const id of ['R1', 'R2', 'R3']) expect(await store.beginDecline((await seed(id, 'held')).shopify_order_id, ['held'], new Date(T0).toISOString())).toBe('begun');
    // Fakes that answer by order number, not by turn.
    const cj: NonNullable<DeclineDeps['cj']> = {
      async askOrderByNumber(n: string) { if (n === 'R1') return NONE; throw new Error('down'); },
      async findOrderByNumber() { return null; },
      async deleteOrder() {}
    };
    let r1Reads = 0;
    const admin: AdminGraphql = async (q, v) => {
      if (q === ORDER_CANCEL_MUTATION) return ACCEPTED;
      return String(v?.id).endsWith('/R1') && r1Reads++ > 0 ? DONE : OPEN;
    };
    const list = store.listOrderEvents.bind(store);
    store.listOrderEvents = async (id: string) => { if (id === 'R2') throw new Error('database is locked'); return list(id); };
    expect(await resumeDeclines(deps({ admin, cj }))).toEqual({ checked: 3, declined: 1, stopped: 0, waiting: 2 });
    expect((await store.getOrder('R1'))!.status).toBe('declined');
    expect((await store.getOrder('R3'))!.status).toBe('declining');
  });

  it('the real CJ client and the real Shopify module, end to end', async () => {
    const o = await seed('E2E', 'held');
    // What CJ answered live on 2026-12-18 for an order number it never held.
    const notFound = JSON.stringify({ code: 1600300, result: false, message: 'order not found', data: null, success: false });
    const realCj = new CjClient(async () => 'tok', (async () => new Response(notFound, { status: 400 })) as unknown as typeof fetch, async () => {});
    const sh = fakeAdmin([OPEN, DONE]);
    const d = deps({ admin: sh.admin, cj: realCj });
    await startDecline(d, o);
    const r: DeclineOutcome = await continueDecline(d, 'E2E', { attended: true });
    expect(r.state).toBe('declined');
    expect(await trail('E2E')).toContainEqual(['decline-cj-clear', 'none']);
    expect(sh.calls).toEqual(['read', 'cancel', 'read']);
  });
});
