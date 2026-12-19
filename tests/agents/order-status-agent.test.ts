// tests/agents/order-status-agent.test.ts
import { describe, it, expect, vi } from 'vitest';
import { orderStatusAgent } from '../../src/inbox/agents/order-status';
import * as orders from '../../src/shopify-orders';

const ctx = (admin: any, latest: string) => ({
  store: {} as any, cfg: {} as any, admin, thread: { subject: '' }, conversation: latest,
  latestMessage: latest, contactEmail: 'a@b.com', customerName: null
}) as any;

describe('orderStatusAgent.ground', () => {
  it('hedges when admin is null', async () => {
    const g = await orderStatusAgent.ground(ctx(null, 'where is my order?'));
    expect(g.confident).toBe(false);
  });
  it('resolves a single recent order and emits a tracking appendix', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
      { name: '#1001', displayFulfillmentStatus: 'IN_TRANSIT', financialStatus: 'PAID', createdAt: '2026-06-20', cancelledAt: null, tracking: { number: 'TRK1', company: 'Royal Mail', url: 'http://t/TRK1' } }
    ]);
    const g = await orderStatusAgent.ground(ctx(async () => ({}), 'where is my order?'));
    expect(g.confident).toBe(true);
    expect(orderStatusAgent.deterministicAppendix(g)).toContain('#1001');
    expect(orderStatusAgent.deterministicAppendix(g)).toContain('TRK1');
  });
  it('links a Royal Mail number to Royal Mail even when Shopify holds the 17track link (#1004)', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
      { name: '#1004', displayFulfillmentStatus: 'FULFILLED', financialStatus: 'PAID', createdAt: '2026-11-30', cancelledAt: null, tracking: { number: 'QP343982701GB', company: 'CJPacket Special line', url: 'https://t.17track.net/en#nums=QP343982701GB' } }
    ]);
    const g = await orderStatusAgent.ground(ctx(async () => ({}), 'where is my order #1004?'));
    const appendix = orderStatusAgent.deterministicAppendix(g)!;
    expect(appendix).toContain('https://www.royalmail.com/track-your-item#/tracking-results/QP343982701GB');
    expect(appendix).not.toContain('17track');
  });
  it('never repeats the supplier channel name as the carrier (#1004 was stored as "CJPacket Special line")', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
      { name: '#1004', displayFulfillmentStatus: 'FULFILLED', financialStatus: 'PAID', createdAt: '2026-11-30', cancelledAt: null, tracking: { number: 'QP343982701GB', company: 'CJPacket Special line', url: 'https://t.17track.net/en#nums=QP343982701GB' } }
    ]);
    const appendix = orderStatusAgent.deterministicAppendix(await orderStatusAgent.ground(ctx(async () => ({}), 'where is my order #1004?')))!;
    expect(appendix).toContain('(Royal Mail)');
    expect(appendix).not.toMatch(/cj/i);
  });
  it('drops a supplier channel name and a supplier link it cannot replace', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
      { name: '#1007', displayFulfillmentStatus: 'FULFILLED', financialStatus: 'PAID', createdAt: '2026-12-01', cancelledAt: null, tracking: { number: 'TRK7', company: 'CJPacket Ordinary', url: 'https://www.cjpacket.com/?trackingNumber=TRK7' } }
    ]);
    expect(orderStatusAgent.deterministicAppendix(await orderStatusAgent.ground(ctx(async () => ({}), 'where is my order?')))).toBe('Order #1007: dispatched, tracking TRK7');
  });
  it('adds no link when Shopify holds none and the number is not Royal Mail\'s (no dead lookup page)', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
      { name: '#1005', displayFulfillmentStatus: 'FULFILLED', financialStatus: 'PAID', createdAt: '2026-12-01', cancelledAt: null, tracking: { number: 'TRK5', company: null, url: null } }
    ]);
    const appendix = orderStatusAgent.deterministicAppendix(await orderStatusAgent.ground(ctx(async () => ({}), 'where is my order?')))!;
    expect(appendix).toBe('Order #1005: dispatched, tracking TRK5');
  });
  it('links a Royal Mail number to Royal Mail when Shopify holds no link', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
      { name: '#1006', displayFulfillmentStatus: 'FULFILLED', financialStatus: 'PAID', createdAt: '2026-12-01', cancelledAt: null, tracking: { number: 'QP343982701GB', company: null, url: null } }
    ]);
    const appendix = orderStatusAgent.deterministicAppendix(await orderStatusAgent.ground(ctx(async () => ({}), 'where is my order?')))!;
    expect(appendix).toContain('https://www.royalmail.com/track-your-item#/tracking-results/QP343982701GB');
  });
  it('asks for an order number when multiple match and none is named', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
      { name: '#1001', displayFulfillmentStatus: 'IN_TRANSIT', financialStatus: 'PAID', createdAt: '2026-06-20', cancelledAt: null, tracking: null },
      { name: '#1002', displayFulfillmentStatus: 'UNFULFILLED', financialStatus: 'PAID', createdAt: '2026-06-22', cancelledAt: null, tracking: null }
    ]);
    const g = await orderStatusAgent.ground(ctx(async () => ({}), 'where is my order?'));
    expect(g.confident).toBe(false);
    expect(g.facts.toLowerCase()).toContain('order number');
  });
  it('picks order #1002 when explicitly named with hash', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
      { name: '#1001', displayFulfillmentStatus: 'IN_TRANSIT', financialStatus: 'PAID', createdAt: '2026-06-20', cancelledAt: null, tracking: { number: 'TRK1', company: 'Royal Mail', url: 'http://t/TRK1' } },
      { name: '#1002', displayFulfillmentStatus: 'DELIVERED', financialStatus: 'PAID', createdAt: '2026-06-22', cancelledAt: null, tracking: { number: 'TRK2', company: 'DPD', url: 'http://t/TRK2' } }
    ]);
    const g = await orderStatusAgent.ground(ctx(async () => ({}), 'where is order #1002?'));
    expect(g.confident).toBe(true);
    expect(orderStatusAgent.deterministicAppendix(g)).toContain('#1002');
  });
  it('prioritises #-prefixed match over ambient numbers', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
      { name: '#1001', displayFulfillmentStatus: 'IN_TRANSIT', financialStatus: 'PAID', createdAt: '2026-06-20', cancelledAt: null, tracking: { number: 'TRK1', company: 'Royal Mail', url: 'http://t/TRK1' } },
      { name: '#1002', displayFulfillmentStatus: 'DELIVERED', financialStatus: 'PAID', createdAt: '2026-06-22', cancelledAt: null, tracking: { number: 'TRK2', company: 'DPD', url: 'http://t/TRK2' } }
    ]);
    const g = await orderStatusAgent.ground(ctx(async () => ({}), 'my zip is 94107, where is order #1001?'));
    expect(g.confident).toBe(true);
    expect(orderStatusAgent.deterministicAppendix(g)).toContain('#1001');
  });
});

describe('orderStatusAgent stockout overlay (never "being prepared" for a parked order)', () => {
  const stockoutStore = (row: unknown) => ({ getOrderByName: async () => row });
  const withStore = (store: unknown, latest: string) => ({ ...ctx(async () => ({}), latest), store }) as any;
  const UNFULFILLED = { name: '#1001', displayFulfillmentStatus: 'UNFULFILLED', financialStatus: 'PAID', createdAt: '2026-07-01', cancelledAt: null, tracking: null };

  it('overlays the D1 stockout hold: honest HELD facts + appendix, no dispatch wording', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([UNFULFILLED]);
    const store = stockoutStore({ status: 'error', hold_reasons: JSON.stringify(['stockout: source stock 0 is below the ordered 1 for S1']) });
    const g = await orderStatusAgent.ground(withStore(store, 'where is my order?'));
    expect(g.confident).toBe(true);
    expect(g.facts).toContain('temporarily HELD');
    expect(g.facts).toContain('out of stock');
    expect(g.facts).toContain('Do NOT say the order is being prepared');
    const appendix = orderStatusAgent.deterministicAppendix(g)!;
    expect(appendix).toContain('temporarily held');
    expect(appendix).not.toContain('being prepared');
    expect(appendix).not.toMatch(/estimated|\d+-\d+ days/);
  });

  it('a NON-stockout error keeps the plain Shopify status (generic failures are not customer-facing)', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([UNFULFILLED]);
    const store = stockoutStore({ status: 'error', hold_reasons: JSON.stringify(['fulfil: CJ system error 500']) });
    const g = await orderStatusAgent.ground(withStore(store, 'where is my order?'));
    expect(g.facts).toContain('being prepared');
    expect(orderStatusAgent.deterministicAppendix(g)).toContain('being prepared');
  });

  it('a D1 lookup failure degrades to the plain Shopify status', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([UNFULFILLED]);
    const store = { getOrderByName: async () => { throw new Error('D1 down'); } };
    const g = await orderStatusAgent.ground(withStore(store, 'where is my order?'));
    expect(g.confident).toBe(true);
    expect(g.facts).toContain('being prepared');
  });
});

// Order flow part 1b (F14). The reply used to read the fulfilment status only,
// so an order cancelled before dispatch was "being prepared". Fixed for every
// cancelled order, whoever cancelled it; and while PawScout is still cancelling
// one, or a cancel was stopped for the owner, the draft waits and states nothing.
describe('orderStatusAgent and a cancelled order', () => {
  const rowStore = (row: unknown) => ({ getOrderByName: async () => row });
  const withStore = (store: unknown, latest: string) => ({ ...ctx(async () => ({}), latest), store }) as any;
  const OPEN = { name: '#2001', displayFulfillmentStatus: 'UNFULFILLED', financialStatus: 'PAID', createdAt: '2026-12-10', tracking: null, cancelledAt: null as string | null };
  const CANCELLED = { ...OPEN, cancelledAt: '2026-12-18T10:00:05Z' };
  const REFUNDED = { ...CANCELLED, financialStatus: 'REFUNDED' };
  const NO_PREPARING = ' Do NOT say it is being prepared or dispatched and do NOT give a delivery estimate.';
  const NEVER = ' Never mention pricing, profit or a supplier.';
  const WITH_TEAM = 'Order #2001 is with the team, who are dealing with it now. Do NOT say it is being prepared or dispatched, do NOT give a dispatch or delivery estimate, and do NOT say it has been cancelled or refunded. Say the team is looking at the order and will be in touch by email. Never mention pricing, profit or a supplier.';

  it('a cancelled order is never "being prepared"', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([REFUNDED]);
    const g = await orderStatusAgent.ground(withStore(rowStore(null), 'where is my order?'));
    expect(g.facts).toBe('Order #2001 was cancelled on 18 December and refunded in full.' + NO_PREPARING + NEVER);
    expect(g.facts).not.toContain('is being prepared.');   // the old status sentence
    expect([g.confident, g.quotesFigure, g.holdReason]).toEqual([true, true, undefined]);
    expect((g.data as { cancelled: unknown }).cancelled).toEqual({ on: '18 December', refunded: true, declined: false });
    expect(orderStatusAgent.deterministicAppendix(g)).toBe('Order #2001: cancelled on 18 December, refunded in full.');
  });

  // The owner can press Cancel and refund for any reason (the customer asked,
  // a duplicate, a doubt), and Shopify shows none. So the customer is given no
  // reason: "the shop could not fulfil it" would be a guess.
  it('an order PawScout declined is given no reason, because PawScout does not know the reason', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([REFUNDED]);
    const g = await orderStatusAgent.ground(withStore(rowStore({ status: 'declined', hold_reasons: '[]' }), 'where is my order?'));
    expect(g.facts).toBe('Order #2001 was cancelled on 18 December and refunded in full.' + NO_PREPARING + NEVER);
    expect(g.facts).not.toContain('could not fulfil');
    expect((g.data as { cancelled: unknown }).cancelled).toEqual({ on: '18 December', refunded: true, declined: true });
    expect(g.holdReason).toBeUndefined();
  });

  it('a cancelled order Shopify does not show as refunded says nothing about a refund and waits for the owner', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([CANCELLED]);
    const g = await orderStatusAgent.ground(withStore(rowStore(null), 'where is my order?'));
    expect(g.facts).toBe('Order #2001 was cancelled on 18 December.' + NO_PREPARING + ' Do NOT say whether it was refunded.' + NEVER);
    expect(g.facts).not.toContain('refunded in full');
    expect(g.holdReason).toBe('refund_not_confirmed');
    expect(orderStatusAgent.deterministicAppendix(g)).toBe('Order #2001: cancelled on 18 December.');
  });

  it('while an order is being cancelled the draft waits for the owner and states nothing about it', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([OPEN]);
    const g = await orderStatusAgent.ground(withStore(rowStore({ status: 'declining', hold_reasons: '[]' }), 'where is my order?'));
    expect(g.facts).toBe(WITH_TEAM);
    expect([g.confident, g.quotesFigure, g.holdReason]).toEqual([true, false, 'order_being_cancelled']);
    expect(orderStatusAgent.deterministicAppendix(g)).toBe('Order #2001: our team is looking at this order and will be in touch by email.');
  });

  it('a cancel stopped for the owner holds the draft the same way', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([OPEN]);
    const row = { status: 'held', hold_reasons: JSON.stringify(['high-risk', 'cancel-refund-stopped: CJ holds an unpaid order']) };
    const g = await orderStatusAgent.ground(withStore(rowStore(row), 'where is my order?'));
    expect(g.holdReason).toBe('order_being_cancelled');
    expect(g.facts).toBe(WITH_TEAM);
  });

  // PawScout's own cancel can show in Shopify before PawScout has read it back
  // and confirmed the refund: until then the customer is told nothing about it.
  it('an order still being cancelled says nothing of a cancellation, even once Shopify shows one', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([CANCELLED]);
    const g = await orderStatusAgent.ground(withStore(rowStore({ status: 'declining', hold_reasons: '[]' }), 'where is my order?'));
    expect(g.holdReason).toBe('order_being_cancelled');
    expect(g.facts).toBe(WITH_TEAM);
    expect(orderStatusAgent.deterministicAppendix(g)).not.toContain('cancelled');
  });

  it('a cancelled order prints no tracking number, and still reads as cancelled when PawScout cannot read its own row', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([{ ...REFUNDED, tracking: { number: 'TRK9', company: 'Royal Mail', url: 'http://t/TRK9' } }]);
    const store = { getOrderByName: async () => { throw new Error('D1 down'); } };
    const g = await orderStatusAgent.ground(withStore(store, 'where is my order?'));
    expect(g.facts).toBe('Order #2001 was cancelled on 18 December and refunded in full.' + NO_PREPARING + NEVER);
    expect(orderStatusAgent.deterministicAppendix(g)).toBe('Order #2001: cancelled on 18 December, refunded in full.');
  });

  it('a cancel date that cannot be read is left out, never printed as it came', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([{ ...REFUNDED, cancelledAt: 'yesterday' }]);
    const g = await orderStatusAgent.ground(withStore(rowStore(null), 'where is my order?'));
    expect(g.facts).toBe('Order #2001 was cancelled and refunded in full.' + NO_PREPARING + NEVER);
    expect(orderStatusAgent.deterministicAppendix(g)).toBe('Order #2001: cancelled, refunded in full.');
  });

  it('an order that is not cancelled reads as before', async () => {
    vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([OPEN]);
    const g = await orderStatusAgent.ground(withStore(rowStore({ status: 'held', hold_reasons: '["high-risk"]' }), 'where is my order?'));
    expect(g.facts).toBe('Order #2001 is being prepared.');
    expect(g.holdReason).toBeUndefined();
  });
});
