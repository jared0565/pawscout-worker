import { describe, it, expect } from 'vitest';
import { makeAdminGraphql, AdminGraphqlError, AdminHttpError } from '../src/shopify-admin';
import { ORDER_CANCEL_STATE_QUERY, ORDER_CANCEL_MUTATION, readCancelState, sendOrderCancel, refundedInFull } from '../src/shopify-order-cancel';

// Order flow part 1b: one read of an order's cancel state in Shopify, and one
// cancel mutation. The cancel refunds in full and cannot be taken back, so
// what matters most here is what each answer is taken to mean: "Shopify said
// no" (refused, the cancel did not run) is told apart from "it may have
// reached Shopify" (unknown, only a read can tell).

const order = (o: Record<string, unknown>) => ({ order: {
  cancelledAt: null, displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
  netPaymentSet: { shopMoney: { amount: '24.99', currencyCode: 'GBP' } },
  totalReceivedSet: { shopMoney: { amount: '24.99' } }, totalRefundedSet: { shopMoney: { amount: '0.00' } }, ...o } });

describe('readCancelState', () => {
  it('reads an open, paid order', async () => {
    expect(await readCancelState(async () => order({}), '123')).toEqual({ ok: true, state: {
      exists: true, cancelledAt: null, financialStatus: 'PAID', fulfillmentStatus: 'UNFULFILLED', currency: 'GBP', netPaid: 24.99, received: 24.99, refunded: 0, refundPending: 0, refundFailed: false } });
  });
  // Seen on the rehearsal order #1005 (2026-12-30): while its refund is
  // pending Shopify still reads the order PAID with the full net payment, so
  // only the refund's own transaction says that the money is on its way.
  const tx = (kind: string, status: string, amount: unknown = '24.99') => ({ kind, status, amountSet: { shopMoney: { amount } } });
  const refundOf = async (transactions: unknown) => {
    const r = await readCancelState(async () => order({ transactions }), '1');
    return r.ok ? [r.state.refundPending, r.state.refundFailed] : r.error;
  };
  it('asks Shopify for the transactions, where a pending refund shows', () => {
    expect(ORDER_CANCEL_STATE_QUERY).toContain('transactions(first: 50) { kind status amountSet { shopMoney { amount } } }');
  });
  it('adds up the refunds that are pending, and only those', async () => {
    expect(await refundOf([tx('SALE', 'SUCCESS'), tx('REFUND', 'PENDING')])).toEqual([24.99, false]);
    expect(await refundOf([tx('REFUND', 'PENDING', '0.10'), tx('REFUND', 'PENDING', '0.20')])).toEqual([0.3, false]);
    expect(await refundOf([tx('SALE', 'PENDING'), tx('REFUND', 'SUCCESS')])).toEqual([0, false]);
  });
  it('says when a refund failed', async () => {
    expect(await refundOf([tx('REFUND', 'FAILURE')])).toEqual([0, true]);
    expect(await refundOf([tx('REFUND', 'ERROR')])).toEqual([0, true]);
    expect(await refundOf([tx('SALE', 'FAILURE'), tx('SALE', 'SUCCESS')])).toEqual([0, false]);
  });
  // The other fields still say whether the order is refunded in full, so a
  // list that cannot be read must not hide that behind "could not tell".
  it('a transactions list that is missing or cannot be read is no pending refund seen, not a failed read', async () => {
    for (const bad of [undefined, null, 'x', [null, 7, {}], [tx('REFUND', 'PENDING', 'abc')]]) expect(await refundOf(bad)).toEqual([0, false]);
  });
  it('asks for the order by its Shopify id', async () => {
    const seen: unknown[] = [];
    await readCancelState(async (q, v) => { seen.push(q, v); return order({}); }, '123');
    expect(seen).toEqual([ORDER_CANCEL_STATE_QUERY, { id: 'gid://shopify/Order/123' }]);
  });
  it('an order Shopify no longer has is exists false', async () => {
    const r = await readCancelState(async () => ({ order: null }), '123');
    expect(r.ok && r.state.exists).toBe(false);
  });
  it('an answer with no order in it at all is "could not tell", not "Shopify has no such order"', async () => {
    expect((await readCancelState(async () => ({}), '123')).ok).toBe(false);
  });
  it('an amount that is missing or not a number is "could not tell", never zero', async () => {
    expect((await readCancelState(async () => order({ netPaymentSet: null }), '1')).ok).toBe(false);
    expect((await readCancelState(async () => order({ netPaymentSet: { shopMoney: { amount: 'abc', currencyCode: 'GBP' } } }), '1')).ok).toBe(false);
    expect((await readCancelState(async () => order({ totalRefundedSet: { shopMoney: {} } }), '1')).ok).toBe(false);
  });
  it('a thrown read is "could not tell", not a throw', async () => {
    expect(await readCancelState(async () => { throw new Error('Shopify HTTP 503'); }, '1')).toEqual({ ok: false, error: 'Shopify HTTP 503' });
  });
});

describe('refundedInFull', () => {
  it('refunded in full needs the cancel date and a net payment of nothing', () => {
    const s = { exists: true, cancelledAt: '2026-12-20T10:00:05Z', financialStatus: 'REFUNDED', fulfillmentStatus: 'UNFULFILLED', currency: 'GBP', netPaid: 0, received: 24.99, refunded: 24.99, refundPending: 0, refundFailed: false };
    expect(refundedInFull(s)).toBe(true);
    expect(refundedInFull({ ...s, netPaid: 0.01 })).toBe(false);
    expect(refundedInFull({ ...s, cancelledAt: null })).toBe(false);
  });
});

describe('sendOrderCancel', () => {
  it('sends one cancel: full refund to the original payment, no restock, a customer notice, reason OTHER, the staff note, marked once', async () => {
    const seen: unknown[] = [];
    const r = await sendOrderCancel(async (q, v, o) => { seen.push(q, v, o); return { orderCancel: { job: { id: 'gid://shopify/Job/1', done: false }, orderCancelUserErrors: [] } }; }, '123', 'note');
    expect(r).toEqual({ result: 'accepted', jobId: 'gid://shopify/Job/1' });
    expect(seen).toEqual([ORDER_CANCEL_MUTATION, { orderId: 'gid://shopify/Order/123', staffNote: 'note' }, { once: true }]);
    for (const part of ['reason: OTHER', 'restock: false', 'notifyCustomer: true', 'refundMethod: { originalPaymentMethodsRefund: true }']) expect(ORDER_CANCEL_MUTATION).toContain(part);
    expect(ORDER_CANCEL_MUTATION).not.toContain('@idempotent');
    expect(ORDER_CANCEL_MUTATION).not.toMatch(/refund:\s/);
  });
  it('a user error is a refusal that keeps codes and never Shopify\'s own words', async () => {
    const r = await sendOrderCancel(async () => ({ orderCancel: { job: null, orderCancelUserErrors: [
      { field: ['orderId'], message: 'Order of Jane Doe cannot be cancelled', code: 'INVALID' }, { message: 'x', code: 'not a code' }, { message: 'y' }] } }), '1', 'n');
    expect(r).toEqual({ result: 'refused', codes: ['INVALID', 'OTHER', 'OTHER'] });
  });
  it('a GraphQL refusal is refused; a lost answer, a server error or no payload is unknown', async () => {
    expect(await sendOrderCancel(async () => { throw new AdminGraphqlError('Access denied', ['ACCESS_DENIED']); }, '1', 'n')).toEqual({ result: 'refused', codes: ['ACCESS_DENIED'] });
    expect((await sendOrderCancel(async () => { throw new AdminGraphqlError('boom', ['INTERNAL_SERVER_ERROR']); }, '1', 'n')).result).toBe('unknown');
    expect(await sendOrderCancel(async () => { throw new AdminHttpError(429); }, '1', 'n')).toEqual({ result: 'refused', codes: ['HTTP_429'] });
    expect(await sendOrderCancel(async () => { throw new AdminHttpError(502); }, '1', 'n')).toEqual({ result: 'unknown', error: 'Shopify HTTP 502' });
    expect(await sendOrderCancel(async () => { throw new Error('fetch failed'); }, '1', 'n')).toEqual({ result: 'unknown', error: 'fetch failed' });
    expect(await sendOrderCancel(async () => ({}), '1', 'n')).toEqual({ result: 'unknown', error: 'no payload' });
  });
  it('the real caller and the cancel together: a 502 reaches Shopify once and is unknown', async () => {
    let calls = 0;
    const fetchImpl = (async () => { calls++; return new Response('x', { status: 502 }); }) as unknown as typeof fetch;
    const r = await sendOrderCancel(makeAdminGraphql('a.myshopify.com', 'tok', fetchImpl, async () => {}), '1', 'n');
    expect([r.result, calls]).toEqual(['unknown', 1]);
  });
});
