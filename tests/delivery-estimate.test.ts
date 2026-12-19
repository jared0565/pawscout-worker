import { describe, it, expect, vi, afterEach } from 'vitest';
import { bandAfterDispatch } from '../src/logistics';
import { freightQuotedDetail, quotedRouteFromTrail } from '../src/freight-trail';
import { CjClient } from '../src/cj';
import { orderStatusAgent } from '../src/inbox/agents/order-status';
import * as orders from '../src/shopify-orders';

const LIVE_LOGISTICS = { processingDaysMin: 1, processingDaysMax: 3, customsDaysMax: 0, transitSlackDays: 2, stalenessHours: 72 };

describe('bandAfterDispatch', () => {
  it('counts transit plus slack from the day it left, with no processing time', () => {
    expect(bandAfterDispatch({ min: 5, max: 9 }, 'CN', 'GB', LIVE_LOGISTICS)).toEqual({ min: 5, max: 11 });
  });
  it('adds customs days only when the parcel crosses a border', () => {
    const l = { ...LIVE_LOGISTICS, customsDaysMax: 5 };
    expect(bandAfterDispatch({ min: 5, max: 9 }, 'CN', 'GB', l)).toEqual({ min: 5, max: 16 });
    expect(bandAfterDispatch({ min: 2, max: 4 }, 'GB', 'GB', l)).toEqual({ min: 2, max: 6 });
  });
});

describe('quotedRouteFromTrail', () => {
  it('reads the route and the channel days back from the line the booking check wrote (#1004)', () => {
    const line = 'CN->GB, 1 unit: live USD 13.95 via CJPacket Special line (5-9 days); allowed for USD 4.25';
    expect(quotedRouteFromTrail(line)).toEqual({ from: 'CN', to: 'GB', transit: { min: 5, max: 9 } });
  });
  it('reads back what the writer writes, with or without a synced rate', () => {
    const live = { priceUsd: 7.5, days: '6-12', name: 'YunExpress (Tracked)' };
    expect(quotedRouteFromTrail(freightQuotedDetail('US', 'GB', 2, live, 5))).toEqual({ from: 'US', to: 'GB', transit: { min: 6, max: 12 } });
    expect(quotedRouteFromTrail(freightQuotedDetail('CN', 'IE', 1, live, null))).toEqual({ from: 'CN', to: 'IE', transit: { min: 6, max: 12 } });
  });
  it('reads the other day formats CJ sends (tilde, en dash, a trailing "days")', () => {
    const line = (days: string) => `CN->GB, 3 units: live USD 9.00 via CJPacket Ordinary (${days} days); allowed for USD 4.25`;
    expect(quotedRouteFromTrail(line('8~12'))?.transit).toEqual({ min: 8, max: 12 });
    expect(quotedRouteFromTrail(line('8\u201312'))?.transit).toEqual({ min: 8, max: 12 });
    expect(quotedRouteFromTrail(line('8-12 days'))?.transit).toEqual({ min: 8, max: 12 });
    expect(quotedRouteFromTrail(line('10'))?.transit).toEqual({ min: 10, max: 10 });
  });
  it('answers null for anything else, so no figure is guessed', () => {
    expect(quotedRouteFromTrail(null)).toBeNull();
    expect(quotedRouteFromTrail('freight-mismatch: something new')).toBeNull();
    expect(quotedRouteFromTrail('CN->GB, 1 unit: live USD 13.95 via X (soon days); allowed for USD 4.25')).toBeNull();
  });
});

describe('CjClient.getDispatch', () => {
  const client = (data: unknown) => new CjClient(async () => 'tok', (async () =>
    new Response(JSON.stringify({ result: true, data }), { status: 200 })) as typeof fetch);

  it('answers the status and the time the parcel left the warehouse, read as UTC, and nothing else', async () => {
    // CJ's createDate 2026-12-01 13:45:15 matched PawScout's own 13:45:15.627Z event: CJ's clock is UTC.
    const r = await client({ orderStatus: 'SHIPPED', outWarehouseTime: '2026-12-04 12:33:39', shippingAddress: '1 Private Road', shippingCustomerName: 'A Customer' }).getDispatch('SD1');
    expect(r).toEqual({ status: 'SHIPPED', dispatchedAt: '2026-12-04T12:33:39.000Z' });
  });
  it('answers no dispatch time before the parcel has left, or when CJ sends something unreadable', async () => {
    expect(await client({ orderStatus: 'UNSHIPPED', outWarehouseTime: null }).getDispatch('SD1')).toEqual({ status: 'UNSHIPPED', dispatchedAt: null });
    expect(await client({ orderStatus: 'SHIPPED', outWarehouseTime: 'soon' }).getDispatch('SD1')).toEqual({ status: 'SHIPPED', dispatchedAt: null });
  });
});

describe('orderStatusAgent delivery estimate', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const ORDER = { name: '#1004', displayFulfillmentStatus: 'FULFILLED', financialStatus: 'PAID', createdAt: '2026-11-30', cancelledAt: null, tracking: { number: 'QP343982701GB', company: null, url: null } };
  const QUOTE = 'CN->GB, 1 unit: live USD 13.95 via CJPacket Special line (5-9 days); allowed for USD 4.25';
  const row = { shopify_order_id: '8710297911634', order_name: '#1004', status: 'fulfilled', hold_reasons: '[]', cj_order_id: 'SD2612011345120640100' };
  const storeWith = (events: { kind: string; detail: string | null }[]) => ({
    getOrderByName: async () => row,
    listOrderEvents: async () => events.map((e, i) => ({ seq: i + 1, at: '2026-12-01T00:00:00Z', ...e })),
  });
  const cjWith = (d: { status: string; dispatchedAt: string | null } | Error) => ({
    getDispatch: async () => { if (d instanceof Error) throw d; return d; },
  });
  const ctx = (store: unknown, cj: unknown) => ({
    store, cj, cfg: { fulfil: { logistics: LIVE_LOGISTICS } }, admin: async () => ({}), thread: { subject: '' },
    conversation: 'when will order #1004 arrive?', latestMessage: 'when will order #1004 arrive?', contactEmail: 'a@b.com', customerName: null,
  }) as any;
  const at = (iso: string) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(iso)); };

  it('gives the window from the day it left plus the order\'s own quoted channel days (#1004: 9 to 15 December)', async () => {
    at('2026-12-07T03:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([ORDER]);
    const g = await orderStatusAgent.ground(ctx(storeWith([{ kind: 'freight-quoted', detail: QUOTE }]), cjWith({ status: 'SHIPPED', dispatchedAt: '2026-12-04T12:33:39.000Z' })));
    expect(g.confident).toBe(true);
    expect(g.facts).toContain('left the warehouse on 4 December');
    expect(g.facts).toContain('between 9 and 15 December');
    const appendix = orderStatusAgent.deterministicAppendix(g)!;
    expect(appendix).toContain('dispatched on 4 December');
    expect(appendix).toContain('expected between 9 and 15 December');
    expect(appendix).toContain('QP343982701GB');
  });

  it('uses the newest quote when the order was quoted more than once', async () => {
    at('2026-12-07T03:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([ORDER]);
    const older = 'CN->GB, 1 unit: live USD 13.22 via CJPacket Special line (3-4 days); allowed for USD 4.25';
    const g = await orderStatusAgent.ground(ctx(storeWith([{ kind: 'freight-quoted', detail: older }, { kind: 'freight-quoted', detail: QUOTE }]), cjWith({ status: 'SHIPPED', dispatchedAt: '2026-12-04T12:33:39.000Z' })));
    expect(g.facts).toContain('between 9 and 15 December');
  });

  it('never gives a date that has passed: past the window it says so and gives no new date', async () => {
    at('2026-12-16T09:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([ORDER]);
    const g = await orderStatusAgent.ground(ctx(storeWith([{ kind: 'freight-quoted', detail: QUOTE }]), cjWith({ status: 'SHIPPED', dispatchedAt: '2026-12-04T12:33:39.000Z' })));
    expect(g.facts).toContain('usual delivery time has now passed');
    // conditional: a late apology only if the customer says it has not come
    expect(g.facts).toContain('If the customer says it has not arrived');
    expect(g.facts).not.toContain('between 9 and 15 December');
    const appendix = orderStatusAgent.deterministicAppendix(g)!;
    expect(appendix).toContain('dispatched on 4 December');
    expect(appendix).not.toMatch(/expected/);
  });

  it('names both months when the window crosses a month end', async () => {
    at('2026-12-26T03:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([ORDER]);
    const g = await orderStatusAgent.ground(ctx(storeWith([{ kind: 'freight-quoted', detail: QUOTE }]), cjWith({ status: 'SHIPPED', dispatchedAt: '2026-12-25T08:00:00.000Z' })));
    expect(g.facts).toContain('between 30 December and 5 January');
  });

  it('the last day of the window still counts as inside it', async () => {
    at('2026-12-15T23:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([ORDER]);
    const g = await orderStatusAgent.ground(ctx(storeWith([{ kind: 'freight-quoted', detail: QUOTE }]), cjWith({ status: 'SHIPPED', dispatchedAt: '2026-12-04T12:33:39.000Z' })));
    expect(g.facts).toContain('between 9 and 15 December');
  });

  it('gives no estimate when the order has no quote of its own (never another channel\'s days)', async () => {
    at('2026-12-07T03:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([ORDER]);
    const g = await orderStatusAgent.ground(ctx(storeWith([]), cjWith({ status: 'SHIPPED', dispatchedAt: '2026-12-04T12:33:39.000Z' })));
    expect(g.confident).toBe(true);
    expect(g.facts).toBe('Order #1004 is dispatched.');
    expect(orderStatusAgent.deterministicAppendix(g)).not.toMatch(/expected|December/);
  });

  it('gives no estimate before the parcel has left, when CJ is not connected, or when CJ fails', async () => {
    at('2026-12-07T03:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([ORDER]);
    const store = storeWith([{ kind: 'freight-quoted', detail: QUOTE }]);
    for (const cj of [cjWith({ status: 'UNSHIPPED', dispatchedAt: null }), null, cjWith(new Error('CJ down'))]) {
      const g = await orderStatusAgent.ground(ctx(store, cj));
      expect(g.confident).toBe(true);
      expect(g.facts).toBe('Order #1004 is dispatched.');
      expect(orderStatusAgent.deterministicAppendix(g)).not.toMatch(/expected|December/);
    }
  });

  // Shopify's order-level status has no delivered value: a delivered order
  // still reads FULFILLED. CJ's own status is what says it is still travelling.
  it('gives no estimate and no "late" wording once CJ says the order is delivered (Shopify still says FULFILLED)', async () => {
    at('2026-12-20T03:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([ORDER]);
    const g = await orderStatusAgent.ground(ctx(storeWith([{ kind: 'freight-quoted', detail: QUOTE }]), cjWith({ status: 'DELIVERED', dispatchedAt: '2026-12-04T12:33:39.000Z' })));
    expect(g.facts).toBe('Order #1004 is dispatched.');
    expect(orderStatusAgent.deterministicAppendix(g)).not.toMatch(/expected|December/);
  });

  it('gives no estimate for any CJ status other than SHIPPED, even with a dispatch time', async () => {
    at('2026-12-07T03:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([ORDER]);
    for (const status of ['CANCELLED', '', 'SOMETHING_NEW']) {
      const g = await orderStatusAgent.ground(ctx(storeWith([{ kind: 'freight-quoted', detail: QUOTE }]), cjWith({ status, dispatchedAt: '2026-12-04T12:33:39.000Z' })));
      expect(g.facts).toBe('Order #1004 is dispatched.');
    }
  });

  it('gives no estimate for an order the worker never booked with CJ (no supplier order id)', async () => {
    at('2026-12-07T03:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([ORDER]);
    const store = { ...storeWith([{ kind: 'freight-quoted', detail: QUOTE }]), getOrderByName: async () => ({ ...row, cj_order_id: null }) };
    const g = await orderStatusAgent.ground(ctx(store, cjWith({ status: 'SHIPPED', dispatchedAt: '2026-12-04T12:33:39.000Z' })));
    expect(g.facts).toBe('Order #1004 is dispatched.');
  });

  it('gives no estimate for an order not yet fulfilled in Shopify', async () => {
    at('2026-12-07T03:00:00Z');
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([{ ...ORDER, displayFulfillmentStatus: 'PARTIALLY_FULFILLED' }]);
    const g = await orderStatusAgent.ground(ctx(storeWith([{ kind: 'freight-quoted', detail: QUOTE }]), cjWith({ status: 'SHIPPED', dispatchedAt: '2026-12-04T12:33:39.000Z' })));
    expect(g.facts).toBe('Order #1004 is partly dispatched.');
  });
});
