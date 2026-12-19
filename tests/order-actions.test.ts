import { describe, it, expect } from 'vitest';
import { allowedOrderActions, ORDER_ACTIONS, ORDER_ACTION_LABELS } from '../src/order-actions';
import type { OrderRow } from '../src/tenant-store';

// Order flow part 1b: one table says which button an order may have in which
// state (spec 7.16). The server refuses the rest, whatever the page sends.

const row = (status: OrderRow['status'], over: Partial<OrderRow> = {}) =>
  ({ status, hold_reasons: null, cj_order_id: null, owner_paid_at: null, ...over });
const acts = (o: ReturnType<typeof row>, cjGone = false) => allowedOrderActions(o, { cjGone });

describe('the table of allowed order actions', () => {
  it('gives each state the buttons the table names, and no state anything else', () => {
    expect(acts(row('queued'))).toEqual(['hold', 'stop']);
    expect(acts(row('held'))).toEqual(['release', 'stop']);
    expect(acts(row('error', { cj_order_id: 'SD1' }))).toEqual(['release', 'stop']);
    expect(acts(row('held', { cj_order_id: 'SD1' }), true)).toEqual(['stop']);
    expect(acts(row('error'), true)).toEqual(['stop']);
    expect(acts(row('awaiting-payment', { cj_order_id: 'SD1' }))).toEqual(['paid']);
    expect(acts(row('awaiting-payment', { cj_order_id: 'SD1', owner_paid_at: '2026-12-01T00:00:00.000Z' }))).toEqual(['unpaid']);
    expect(acts(row('awaiting-payment'))).toEqual([]);
    expect(acts(row('cancelled'))).toEqual(['cj-delete']);
    expect(acts(row('cancelled'), true)).toEqual([]);
    expect(acts(row('cancelled', { owner_paid_at: '2026-12-01T00:00:00.000Z' }))).toEqual([]);
    for (const s of ['received', 'submitted', 'fulfilled', 'declining', 'declined'] as const) expect(acts(row(s))).toEqual([]);
  });

  it('has a label for every action', () => {
    for (const a of ORDER_ACTIONS) expect(ORDER_ACTION_LABELS[a]).toMatch(/\S/);
  });
});
