import { describe, it, expect } from 'vitest';
import { readOrderMoney, ORDER_MONEY_QUERY } from '../src/shopify-order-money';
import type { AdminGraphql } from '../src/shopify-admin';

const m = (amount: string, currencyCode = 'GBP') => ({ shopMoney: { amount, currencyCode } });
const tx = (over: Record<string, unknown> = {}) => ({ kind: 'SALE', status: 'SUCCESS', gateway: 'shopify_payments', test: false, amountSet: m('24.99'), fees: [], ...over });
const order = (over: Record<string, unknown> = {}) => ({
  sourceName: 'web', discountCodes: ['WELCOME15'], paymentGatewayNames: ['shopify_payments'],
  risk: { recommendation: 'ACCEPT' }, shippingAddress: { countryCodeV2: 'GB' },
  currentTotalPriceSet: m('24.99'), currentTotalTaxSet: m('0.0'), currentTotalDutiesSet: null, currentTotalAdditionalFeesSet: null,
  currentTotalDiscountsSet: m('4.41'), totalShippingPriceSet: m('3.99'), totalRefundedSet: m('0.0'),
  transactions: [tx({ fees: [{ amount: { amount: '0.50', currencyCode: 'GBP' } }, { amount: { amount: '0.12', currencyCode: 'GBP' } }] })], ...over
});
const adminWith = (o: unknown, seen: { q?: string; v?: unknown } = {}): AdminGraphql =>
  (async (q: string, v?: unknown) => { seen.q = q; seen.v = v; return { order: o }; }) as unknown as AdminGraphql;

describe('readOrderMoney', () => {
  it('maps a paid web order', async () => {
    const seen: { q?: string; v?: unknown } = {};
    expect(await readOrderMoney(adminWith(order(), seen), '8506621854034')).toEqual({ ok: true, facts: {
      currency: 'GBP', paid: 24.99, tax: 0, duties: 0, shipping: 3.99, discounts: 4.41, refunded: 0, fee: 0.62,
      gateways: ['shopify_payments'], sourceName: 'web', discountCodes: ['WELCOME15'], verdict: 'ACCEPT', customerPaid: true, shipCountry: 'GB' } });
    expect(seen.q).toBe(ORDER_MONEY_QUERY);
    expect(seen.v).toEqual({ id: 'gid://shopify/Order/8506621854034' });
  });
  it('answers null facts when Shopify has no such order', async () => {
    expect(await readOrderMoney(adminWith(null), '1')).toEqual({ ok: true, facts: null });
  });
  it('a refused field is "could not tell", never a throw', async () => {
    const admin = (async () => { throw new Error("Field 'sourceName' doesn't exist on type 'Order'"); }) as unknown as AdminGraphql;
    expect(await readOrderMoney(admin, '1')).toEqual({ ok: false, error: "Field 'sourceName' doesn't exist on type 'Order'" });
  });
  it('keeps "no recommendation" apart from no verdict at all', async () => {
    expect(await readOrderMoney(adminWith(order({ risk: { recommendation: 'NONE' } })), '1')).toMatchObject({ facts: { verdict: 'NONE' } });
    expect(await readOrderMoney(adminWith(order({ risk: null })), '1')).toMatchObject({ facts: { verdict: null } });
  });
  it('adds duties and import fees together', async () => {
    expect(await readOrderMoney(adminWith(order({ currentTotalDutiesSet: m('2.00'), currentTotalAdditionalFeesSet: m('1.50') })), '1')).toMatchObject({ facts: { duties: 3.5 } });
  });
  it('has no fee when Shopify records none, and never adds a fee in another currency', async () => {
    expect(await readOrderMoney(adminWith(order({ transactions: [tx()] })), '1')).toMatchObject({ facts: { fee: null } });
    expect(await readOrderMoney(adminWith(order({ transactions: [tx({ fees: [{ amount: { amount: '0.90', currencyCode: 'USD' } }] })] })), '1')).toMatchObject({ facts: { fee: null } });
  });
  it('ignores a failed, a refund and a test transaction', async () => {
    const failed = tx({ status: 'FAILURE', fees: [{ amount: { amount: '9.99', currencyCode: 'GBP' } }] });
    const refund = tx({ kind: 'REFUND', fees: [{ amount: { amount: '9.99', currencyCode: 'GBP' } }] });
    const test = tx({ test: true, fees: [{ amount: { amount: '9.99', currencyCode: 'GBP' } }] });
    expect(await readOrderMoney(adminWith(order({ transactions: [failed, refund, test] })), '1')).toMatchObject({ facts: { fee: null, customerPaid: false } });
  });
  it('an order marked paid by hand, or free, took no customer payment', async () => {
    expect(await readOrderMoney(adminWith(order({ transactions: [tx({ gateway: 'manual' })] })), '1')).toMatchObject({ facts: { customerPaid: false } });
    expect(await readOrderMoney(adminWith(order({ currentTotalPriceSet: m('0.0'), transactions: [] })), '1')).toMatchObject({ facts: { paid: 0, customerPaid: false } });
  });
  it('carries a refund', async () => {
    expect(await readOrderMoney(adminWith(order({ currentTotalPriceSet: m('19.99'), totalRefundedSet: m('5.00') })), '1')).toMatchObject({ facts: { paid: 19.99, refunded: 5 } });
  });
  it('asks for and keeps nothing personal', async () => {
    const r = await readOrderMoney(adminWith(order()), '1');
    expect(ORDER_MONEY_QUERY).not.toMatch(/\b(name|firstName|lastName|address1|address2|city|province|zip|email|phone|customer)\b/i);
    expect(Object.keys((r as { facts: object }).facts).sort()).toEqual(['currency', 'customerPaid', 'discountCodes', 'discounts', 'duties', 'fee', 'gateways', 'paid', 'refunded', 'shipCountry', 'shipping', 'sourceName', 'tax', 'verdict']);
  });
  it('a missing set counts as 0 and a missing list as empty, never undefined', async () => {
    const r = await readOrderMoney(adminWith(order({ currentTotalTaxSet: null, totalRefundedSet: undefined, currentTotalDiscountsSet: null, totalShippingPriceSet: null, discountCodes: null, paymentGatewayNames: undefined, sourceName: null, shippingAddress: null, transactions: null })), '1');
    expect(r).toEqual({ ok: true, facts: {
      currency: 'GBP', paid: 24.99, tax: 0, duties: 0, shipping: 0, discounts: 0, refunded: 0, fee: null,
      gateways: [], sourceName: null, discountCodes: [], verdict: 'ACCEPT', customerPaid: false, shipCountry: null } });
  });
  it('an amount that is not a number is "could not tell", never NaN in the facts', async () => {
    const r = await readOrderMoney(adminWith(order({ totalRefundedSet: m('abc') })), '1');
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('totalRefundedSet');
    const f = await readOrderMoney(adminWith(order({ transactions: [tx({ fees: [{ amount: { amount: 'x', currencyCode: 'GBP' } }] })] })), '1');
    expect(f.ok).toBe(false);
  });
});
