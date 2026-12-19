import { describe, it, expect } from 'vitest';
import { allowedOrderActions, ORDER_ACTIONS, ORDER_ACTION_LABELS } from '../src/order-actions';
import { STOP_CJ_UNPAID, STOP_CJ_LIVE } from '../src/order-decline';
import type { OrderRow } from '../src/tenant-store';

// Order flow part 1b: one table says which button an order may have in which
// state (spec 7.16). The server refuses the rest, whatever the page sends.

const row = (status: OrderRow['status'], over: Partial<OrderRow> = {}) =>
  ({ status, hold_reasons: null, cj_order_id: null, owner_paid_at: null, ...over });
const acts = (o: ReturnType<typeof row>, cjGone = false) => allowedOrderActions(o, { cjGone });

describe('the table of allowed order actions', () => {
  it('gives each state the buttons the table names, and no state anything else', () => {
    expect(acts(row('queued'))).toEqual(['hold', 'stop', 'cancel-refund']);
    expect(acts(row('held'))).toEqual(['release', 'stop', 'cancel-refund']);
    expect(acts(row('error', { cj_order_id: 'SD1' }))).toEqual(['release', 'stop', 'cancel-refund']);
    expect(acts(row('held', { cj_order_id: 'SD1' }), true)).toEqual(['stop', 'cancel-refund']);
    expect(acts(row('error'), true)).toEqual(['stop', 'cancel-refund']);
    expect(acts(row('awaiting-payment', { cj_order_id: 'SD1' }))).toEqual(['paid']);
    expect(acts(row('awaiting-payment', { cj_order_id: 'SD1', owner_paid_at: '2026-12-01T00:00:00.000Z' }))).toEqual(['unpaid']);
    expect(acts(row('awaiting-payment'))).toEqual([]);
    expect(acts(row('cancelled'))).toEqual(['cj-delete']);
    expect(acts(row('cancelled'), true)).toEqual([]);
    expect(acts(row('cancelled', { owner_paid_at: '2026-12-01T00:00:00.000Z' }))).toEqual([]);
    for (const s of ['received', 'submitted', 'fulfilled', 'declining', 'declined'] as const) expect(acts(row(s))).toEqual([]);
  });

  it('offers Cancel and refund on an order PawScout still holds, except one already dealt with in Shopify', () => {
    expect(acts(row('queued'))).toEqual(['hold', 'stop', 'cancel-refund']);
    expect(acts(row('held', { hold_reasons: '["high-risk"]' }))).toEqual(['release', 'stop', 'cancel-refund']);
    expect(acts(row('error', { hold_reasons: '["stockout: size M"]' }))).toEqual(['release', 'stop', 'cancel-refund']);
    expect(acts(row('held', { cj_order_id: 'SD1' }), true)).toEqual(['stop', 'cancel-refund']);
    for (const r of ['refunded', 'on-hold', 'already-fulfilled']) {
      expect(acts(row('held', { hold_reasons: JSON.stringify(['incomplete-address', r]) }))).toEqual(['release', 'stop']);
    }
    expect(acts(row('held', { hold_reasons: 'not json' }))).toEqual(['release', 'stop', 'cancel-refund']);
    for (const s of ['awaiting-payment', 'submitted', 'fulfilled', 'cancelled', 'declining', 'declined'] as const) {
      expect(acts(row(s, { cj_order_id: 'SD1' }))).not.toContain('cancel-refund');
    }
  });

  it('offers the combined button only where a cancel was stopped by an unpaid CJ order, and only once a cancel and refund has worked on this shop', () => {
    const proven = (o: ReturnType<typeof row>, cjGone = false) => allowedOrderActions(o, { cjGone, cancelProven: true });
    const stopped = row('held', { hold_reasons: JSON.stringify([STOP_CJ_UNPAID]) });
    expect(proven(stopped)).toEqual(['release', 'stop', 'cj-delete-cancel-refund', 'cancel-refund']);
    expect(acts(stopped)).toEqual(['release', 'stop', 'cancel-refund']);   // no cancel and refund has worked here yet
    expect(proven(row('held', { hold_reasons: JSON.stringify([STOP_CJ_LIVE]) }))).toEqual(['release', 'stop', 'cancel-refund']);
    expect(proven(row('held', { hold_reasons: JSON.stringify([STOP_CJ_UNPAID]), owner_paid_at: '2026-12-01T00:00:00.000Z' }))).toEqual(['release', 'stop', 'cancel-refund']);
    // Nothing is left to delete once CJ is known to show its order gone, and
    // an order Shopify shows refunded has no cancel and refund of either kind.
    expect(proven(stopped, true)).toEqual(['stop', 'cancel-refund']);
    expect(proven(row('held', { hold_reasons: JSON.stringify([STOP_CJ_UNPAID, 'refunded']) }))).toEqual(['release', 'stop']);
    expect(proven(row('error', { hold_reasons: JSON.stringify([STOP_CJ_UNPAID]) }))).toEqual(['release', 'stop', 'cancel-refund']);
  });

  it('has a label for every action', () => {
    for (const a of ORDER_ACTIONS) expect(ORDER_ACTION_LABELS[a]).toMatch(/\S/);
  });
});
