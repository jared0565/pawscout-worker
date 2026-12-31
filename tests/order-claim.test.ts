import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore, type OrderRow } from '../src/tenant-store';

// Order flow part 1b: one actor at a time on an order. The claim is a VALUE
// (the time a caller last wrote into claimed_until), and a caller must name it
// to write anything more.

const SHOP = 'a.myshopify.com';
const T0 = '2026-12-20T10:00:00.000Z';
const at = (min: number): string => new Date(Date.parse(T0) + min * 60_000).toISOString();

let store: TenantStore;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  store = new TenantStore(env.DB, SHOP);
});

async function seed(id: string, status: OrderRow['status'], holdReasons: string[] = []): Promise<void> {
  await store.insertOrderIfNew({
    shopifyOrderId: id, orderName: '#' + id, totalPrice: 20, currency: 'GBP', financialStatus: 'paid', riskLevel: 'low',
    status, holdReasons, addressJson: null, lineItemsJson: null, fulfilAfter: null
  });
}

describe('one actor at a time on an order', () => {
  it('a run that takes a queued order marks it claimed, and a button cannot move it until the claim passes', async () => {
    await seed('Q1', 'queued');
    expect(await store.claimDueOrder('Q1', at(0), at(10))).toBe(true);
    expect((await store.getOrder('Q1'))!.claimed_until).toBe(at(10));
    expect(await store.moveOrder('Q1', ['queued'], 'held', at(1))).toBe('busy');
    expect((await store.getOrder('Q1'))!.status).toBe('queued');
    expect(await store.moveOrder('Q1', ['queued'], 'held', at(11))).toBe('moved');
    const o = (await store.getOrder('Q1'))!;
    expect([o.status, o.claimed_until]).toEqual(['held', null]);
  });

  it('releaseOrderClaim ends the busy state at once, only for the claim it names, and leaves the due time alone', async () => {
    await seed('Q4', 'queued');
    await store.claimDueOrder('Q4', at(0), at(10));
    await store.releaseOrderClaim('Q4', at(9));            // somebody else's claim: nothing happens
    expect((await store.getOrder('Q4'))!.claimed_until).toBe(at(10));
    await store.releaseOrderClaim('Q4', at(10));
    const o = (await store.getOrder('Q4'))!;
    expect([o.claimed_until, o.fulfil_after]).toEqual([null, at(10)]);
    expect(await store.moveOrder('Q4', ['queued'], 'held', at(1))).toBe('moved');
  });

  it('renewOrderClaim extends the claim only for the run that still holds the order', async () => {
    await seed('Q5', 'queued');
    await store.claimDueOrder('Q5', at(0), at(10));
    expect(await store.renewOrderClaim('Q5', at(9), at(20))).toBe(false);     // not the claim that holds it
    expect(await store.renewOrderClaim('Q5', at(10), at(20))).toBe(true);
    const o = (await store.getOrder('Q5'))!;
    expect([o.claimed_until, o.fulfil_after]).toEqual([at(20), at(20)]);
    await seed('Q6', 'queued');
    await store.claimDueOrder('Q6', at(0), at(10));
    expect(await store.beginDecline('Q6', ['queued'], at(11))).toBe('begun');  // the claim lapsed and a press took the order
    expect(await store.renewOrderClaim('Q6', at(10), at(21))).toBe(false);
  });

  it('a held or error order is never busy, whatever claim it still carries', async () => {
    await seed('H1', 'queued');
    await store.claimDueOrder('H1', at(0), at(10));
    await store.updateOrder('H1', { status: 'error' });
    expect(await store.moveOrder('H1', ['held', 'error'], 'queued', at(1))).toBe('moved');
  });

  it('moving an order from a status it is not in answers gone and changes nothing', async () => {
    await seed('S1', 'submitted');
    expect(await store.moveOrder('S1', ['queued', 'held', 'error'], 'cancelled', at(0))).toBe('gone');
    expect((await store.getOrder('S1'))!.status).toBe('submitted');
    expect(await store.moveOrder('NOPE', ['queued'], 'held', at(0))).toBe('gone');
  });

  it('beginDecline takes an order once, keeps its reasons, writes its start line with it, and refuses a queued order a run holds', async () => {
    await seed('E1', 'error', ['stockout: size M']);
    expect(await store.beginDecline('E1', ['queued', 'held', 'error'], at(0))).toBe('begun');
    const o = (await store.getOrder('E1'))!;
    expect([o.status, o.hold_reasons, o.claimed_until, o.decline_started_at, o.cancel_sent_at]).toEqual(['declining', '["stockout: size M"]', null, at(0), null]);
    expect((await store.listOrderEvents('E1')).map((e) => [e.kind, e.detail])).toEqual([['decline-started', 'was error']]);
    expect(await store.beginDecline('E1', ['queued', 'held', 'error'], at(0))).toBe('gone');
    expect(await store.listOrderEvents('E1')).toHaveLength(1);
    await seed('Q2', 'queued');
    await store.claimDueOrder('Q2', at(0), at(10));
    expect(await store.beginDecline('Q2', ['queued', 'held', 'error'], at(1))).toBe('busy');
    expect(await store.listOrderEvents('Q2')).toEqual([]);
  });

  it('claimDecline gives a declining order to one caller at a time', async () => {
    await seed('D1', 'held');
    await store.beginDecline('D1', ['held'], at(0));
    const both = await Promise.all([store.claimDecline('D1', at(0), at(2)), store.claimDecline('D1', at(0), at(2))]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(await store.claimDecline('D1', at(1), at(3))).toBe(false);
    expect(await store.claimDecline('D1', at(2), at(4))).toBe(true);
    await store.releaseOrderClaim('D1', at(2));   // an order run's release names its own claim, so it cannot clear this one
    expect((await store.getOrder('D1'))!.claimed_until).toBe(at(4));
    await seed('H2', 'held');
    expect(await store.claimDecline('H2', at(0), at(2))).toBe(false);
  });

  it('the cancel can be marked as sent once, and only by the caller that holds the order', async () => {
    await seed('M1', 'held');
    await store.beginDecline('M1', ['held'], at(0));
    await store.claimDecline('M1', at(0), at(2));
    expect(await store.markCancelSent('M1', at(9), at(1))).toBe(false);   // not the claim that holds it
    expect(await store.markCancelSent('M1', at(2), at(1))).toBe(true);
    expect(await store.markCancelSent('M1', at(2), at(1))).toBe(false);   // already marked
    expect((await store.getOrder('M1'))!.cancel_sent_at).toBe(at(1));
  });

  it('a caller whose claim was taken over can no longer renew, mark or end the decline', async () => {
    await seed('F1', 'held');
    await store.beginDecline('F1', ['held'], at(0));
    await store.claimDecline('F1', at(0), at(2));                        // the first caller, which then stalls
    expect(await store.claimDecline('F1', at(3), at(5))).toBe(true);     // a later caller takes over
    expect(await store.renewDecline('F1', at(2), at(9))).toBe(false);
    expect(await store.markCancelSent('F1', at(2), at(4))).toBe(false);
    expect(await store.endDecline('F1', at(2), 'held', ['x'], at(4))).toBe(false);
    expect(await store.renewDecline('F1', at(5), at(7))).toBe(true);     // the holder renews: its claim is now at(7)
    expect(await store.endDecline('F1', at(5), 'declined', [], at(4))).toBe(false);
    expect(await store.endDecline('F1', at(7), 'declined', [], at(4))).toBe(true);
    const o = (await store.getOrder('F1'))!;
    expect([o.status, o.hold_reasons, o.claimed_until]).toEqual(['declined', '[]', null]);
  });

  it('a second decline of the same order starts clean', async () => {
    await seed('R1', 'held');
    await store.beginDecline('R1', ['held'], at(0));
    await store.claimDecline('R1', at(0), at(2));
    await store.markCancelSent('R1', at(2), at(1));
    await store.endDecline('R1', at(2), 'held', ['x'], at(61));
    expect(await store.beginDecline('R1', ['held'], at(70))).toBe('begun');
    const o = (await store.getOrder('R1'))!;
    expect([o.decline_started_at, o.cancel_sent_at]).toEqual([at(70), null]);
  });

  it('no other writer can change the status of a declining or declined order, and the run never picks one up', async () => {
    await seed('D3', 'queued', ['a']);
    await store.beginDecline('D3', ['queued'], at(0));
    expect(await store.updateOrderUnlessCancelled('D3', { status: 'awaiting-payment' })).toBe(false);
    await store.updateOrder('D3', { status: 'cancelled', hold_reasons: '["shopify-cancelled"]', cj_order_id: 'SD3' });
    let o = (await store.getOrder('D3'))!;
    expect([o.status, o.hold_reasons, o.cj_order_id]).toEqual(['declining', '["a"]', 'SD3']);
    expect((await store.dueQueuedOrders(at(120))).map((x) => x.shopify_order_id)).toEqual([]);
    expect((await store.listUnsettledSupplierOrders(20, 0)).map((x) => x.shopify_order_id)).toEqual([]);
    await store.claimDecline('D3', at(0), at(2));
    await store.endDecline('D3', at(2), 'declined', [], at(1));
    await store.updateOrder('D3', { status: 'held' });
    expect(await store.updateOrderUnlessCancelled('D3', { status: 'held' })).toBe(false);
    o = (await store.getOrder('D3'))!;
    expect(o.status).toBe('declined');
  });

  it('listDecliningOrders lists this shop\'s declining orders, oldest first, ties by order id', async () => {
    await seed('A1', 'held'); await seed('A2', 'held'); await seed('A3', 'held');
    await store.beginDecline('A2', ['held'], at(0));
    await store.beginDecline('A1', ['held'], at(0));
    expect((await store.listDecliningOrders()).map((o) => o.shopify_order_id)).toEqual(['A1', 'A2']);
    expect(await new TenantStore(env.DB, 'other.myshopify.com').listDecliningOrders()).toEqual([]);
  });

  // The run takes a limited number of these. An order whose refund is pending
  // stays declining for days, so it must not keep a newer order, whose cancel
  // has not been sent yet, out of the run; nor may the same few pending orders
  // be read every time while others are never read.
  it('listDecliningOrders puts a cancel not sent yet first, then the one worked on longest ago', async () => {
    for (const id of ['P1', 'P2', 'P3']) { await seed(id, 'held'); await store.beginDecline(id, ['held'], at(0)); }
    for (const [id, until] of [['P1', at(9)], ['P2', at(5)]] as const) {
      expect(await store.claimDecline(id, at(0), until)).toBe(true);
      expect(await store.markCancelSent(id, until, at(1))).toBe(true);
    }
    expect((await store.listDecliningOrders()).map((o) => o.shopify_order_id)).toEqual(['P3', 'P2', 'P1']);
    expect((await store.listDecliningOrders(1)).map((o) => o.shopify_order_id)).toEqual(['P3']);
  });

  it('markRefundPending writes the reasons only for the caller that holds a declining row', async () => {
    await seed('R1', 'held'); await store.beginDecline('R1', ['held'], at(0));
    expect(await store.claimDecline('R1', at(0), at(2))).toBe(true);
    expect(await store.markRefundPending('R1', at(3), ['refund-pending'], at(1))).toBe(false);
    expect((await store.getOrder('R1'))!.hold_reasons).toBe('[]');
    expect(await store.markRefundPending('R1', at(2), ['refund-pending'], at(1))).toBe(true);
    const row = (await store.getOrder('R1'))!;
    expect([row.status, row.hold_reasons, row.claimed_until]).toEqual(['declining', '["refund-pending"]', at(2)]);
  });

  // The combined button is offered only once a cancel and refund has worked
  // on this shop (my call 16): this is the one read that says so.
  it('hasDeclinedOrder is true only once an order of this shop is declined', async () => {
    await seed('N1', 'held');
    await seed('N2', 'held');
    expect(await store.beginDecline('N2', ['held'], at(0))).toBe('begun');
    expect(await store.hasDeclinedOrder()).toBe(false);   // a held and a declining order
    expect(await store.claimDecline('N2', at(0), at(2))).toBe(true);
    expect(await store.endDecline('N2', at(2), 'declined', [], at(1))).toBe(true);
    expect(await store.hasDeclinedOrder()).toBe(true);
    expect(await new TenantStore(env.DB, 'other.myshopify.com').hasDeclinedOrder()).toBe(false);
  });
});
