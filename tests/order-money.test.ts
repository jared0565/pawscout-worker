import { describe, it, expect } from 'vitest';
import { profitSum, sumLine, moneyRowText, moneySettings, type MoneyFacts, type MoneySettings, type CjCost, type ProfitSum } from '../src/order-money';
import { DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL, DEFAULT_INBOX, DEFAULT_GATES, type TenantConfig } from '../src/types';

const S: MoneySettings = { minProfit: 3, deliveryMarginPct: 10, usdToShop: 0.7956, feeRate: 0.025, feeFixed: 0 };
const facts = (over: Partial<MoneyFacts> = {}): MoneyFacts => ({
  currency: 'GBP', paid: 24.99, tax: 0, duties: 0, shipping: 0, discounts: 0, refunded: 0, fee: null,
  gateways: ['shopify_payments'], sourceName: 'web', discountCodes: [], verdict: 'ACCEPT', customerPaid: true, shipCountry: 'GB', ...over
});
const QUOTE: CjCost = { itemsUsd: 10.19, deliveryUsd: 5.94, basis: 'quote', domestic: false };
const SUM: ProfitSum = { paid: 24.99, tax: 0, duties: 0, cjItems: 8.11, cjDelivery: 5.2, fee: 0.62, feeEstimated: true, commission: 0, refunded: 0, profit: 11.06, minimum: 3, basis: 'quote', passes: true };

describe('profitSum', () => {
  // The worked example in the spec's "Ready for CJ" email (7.5).
  it('works the spec example: paid 24.99, CJ 8.11 and 5.20, fee 0.62, profit 11.06', () => {
    expect(profitSum(facts(), QUOTE, 0, S)).toEqual({ ok: true, sum: SUM });
  });
  it('adds no margin to CJ\'s own bill', () => {
    expect(profitSum(facts(), { ...QUOTE, basis: 'bill' }, 0, S)).toMatchObject({ ok: true, sum: { cjDelivery: 4.73, profit: 11.53, basis: 'bill' } });
  });
  it('uses the fee Shopify recorded, and says so', () => {
    expect(profitSum(facts({ fee: 0.75 }), QUOTE, 0, S)).toMatchObject({ ok: true, sum: { fee: 0.75, feeEstimated: false, profit: 10.93 } });
  });
  it('adds the fixed part to an estimated fee', () => {
    expect(profitSum(facts(), QUOTE, 0, { ...S, feeFixed: 0.25 })).toMatchObject({ ok: true, sum: { fee: 0.87, feeEstimated: true, profit: 10.81 } });
  });
  it('takes off tax, duties and affiliate commission', () => {
    expect(profitSum(facts({ tax: 4.17, duties: 2 }), QUOTE, 0, S)).toMatchObject({ ok: true, sum: { profit: 4.89 } });
    expect(profitSum(facts(), QUOTE, 1.25, S)).toMatchObject({ ok: true, sum: { commission: 1.25, profit: 9.81 } });
  });
  it('passes at exactly the minimum and fails one penny under', () => {
    expect(profitSum(facts({ paid: 16.31, fee: 0 }), QUOTE, 0, S)).toMatchObject({ ok: true, sum: { profit: 3, passes: true } });
    expect(profitSum(facts({ paid: 16.30, fee: 0 }), QUOTE, 0, S)).toMatchObject({ ok: true, sum: { profit: 2.99, passes: false } });
  });
  it('a missing or zero CJ figure is no answer, never a cost of nothing', () => {
    expect(profitSum(facts(), { ...QUOTE, itemsUsd: 0 }, 0, S)).toEqual({ ok: false, why: 'no CJ item price' });
    expect(profitSum(facts(), { ...QUOTE, itemsUsd: NaN }, 0, S)).toEqual({ ok: false, why: 'no CJ item price' });
    expect(profitSum(facts(), { ...QUOTE, deliveryUsd: 0 }, 0, S)).toEqual({ ok: false, why: 'no CJ delivery figure' });
    expect(profitSum(facts(), { ...QUOTE, deliveryUsd: -1 }, 0, S)).toEqual({ ok: false, why: 'no CJ delivery figure' });
    expect(profitSum(facts(), QUOTE, 0, { ...S, usdToShop: 0 })).toEqual({ ok: false, why: 'no exchange rate' });
    expect(profitSum(facts({ paid: NaN }), QUOTE, 0, S)).toEqual({ ok: false, why: 'no paid amount' });
  });
  it('accepts a zero delivery cost inside one country, and on a bill', () => {
    expect(profitSum(facts(), { ...QUOTE, deliveryUsd: 0, domestic: true }, 0, S)).toMatchObject({ ok: true, sum: { cjDelivery: 0 } });
    expect(profitSum(facts(), { ...QUOTE, deliveryUsd: 0, basis: 'bill' }, 0, S)).toMatchObject({ ok: true, sum: { cjDelivery: 0 } });
  });
  it('a figure or a setting that cannot be right is no answer, never a pass and never a fail', () => {
    const figure = { ok: false, why: 'a money figure cannot be right' };
    const setting = { ok: false, why: 'a setting cannot be right' };
    for (const bad of [NaN, Infinity, -0.01]) {
      expect(profitSum(facts({ tax: bad }), QUOTE, 0, S)).toEqual(figure);
      expect(profitSum(facts({ duties: bad }), QUOTE, 0, S)).toEqual(figure);
      expect(profitSum(facts({ refunded: bad }), QUOTE, 0, S)).toEqual(figure);
      expect(profitSum(facts({ fee: bad }), QUOTE, 0, S)).toEqual(figure);
      expect(profitSum(facts(), QUOTE, bad, S)).toEqual(figure);
      expect(profitSum(facts(), QUOTE, 0, { ...S, feeRate: bad })).toEqual(setting);
      expect(profitSum(facts(), QUOTE, 0, { ...S, feeFixed: bad })).toEqual(setting);
      expect(profitSum(facts(), QUOTE, 0, { ...S, deliveryMarginPct: bad })).toEqual(setting);
      expect(profitSum(facts(), QUOTE, 0, { ...S, minProfit: bad })).toEqual(setting);
    }
    expect(profitSum(facts({ tax: undefined as unknown as number }), QUOTE, 0, S)).toEqual(figure);
    expect(profitSum(facts(), QUOTE, 0, { ...S, usdToShop: Infinity })).toEqual({ ok: false, why: 'no exchange rate' });
    expect(profitSum(facts(), QUOTE, 0, { ...S, usdToShop: NaN })).toEqual({ ok: false, why: 'no exchange rate' });
    expect(profitSum(facts({ paid: Infinity }), QUOTE, 0, S)).toEqual({ ok: false, why: 'no paid amount' });
    expect(profitSum(facts(), { ...QUOTE, itemsUsd: Infinity }, 0, S)).toEqual({ ok: false, why: 'no CJ item price' });
    expect(profitSum(facts(), { ...QUOTE, deliveryUsd: Infinity }, 0, S)).toEqual({ ok: false, why: 'no CJ delivery figure' });
  });
  it('a minimum of zero and a margin of zero are allowed', () => {
    expect(profitSum(facts(), QUOTE, 0, { ...S, minProfit: 0, deliveryMarginPct: 0 })).toMatchObject({ ok: true, sum: { cjDelivery: 4.73, minimum: 0, passes: true } });
  });
  it('a partly refunded order is judged on what is paid now, and carries the refund', () => {
    expect(profitSum(facts({ paid: 19.99, refunded: 5 }), QUOTE, 0, S)).toMatchObject({ ok: true, sum: { paid: 19.99, refunded: 5, fee: 0.5, profit: 6.18 } });
  });
});

describe('sumLine', () => {
  it('is the fixed trail text', () => {
    expect(sumLine(SUM)).toBe("profit GBP 11.06: paid 24.99, tax 0.00, duties 0.00, CJ items 8.11, CJ delivery 5.20, fee 0.62 (estimated), commission 0.00; on CJ's quote; minimum 3.00");
  });
  it('says bill, a recorded fee and a refund', () => {
    const r = profitSum(facts({ paid: 19.99, refunded: 5, fee: 0.75 }), { ...QUOTE, basis: 'bill' }, 0, S);
    if (!r.ok) throw new Error('expected a sum');
    expect(sumLine(r.sum)).toBe("profit GBP 6.40: paid 19.99, tax 0.00, duties 0.00, CJ items 8.11, CJ delivery 4.73, fee 0.75, commission 0.00; on CJ's bill; minimum 3.00; refunded 5.00");
  });
  it('leaves room in a 300 character trail line for the verdict', () => {
    const r = profitSum(facts({ paid: 12345.67, tax: 1234.56, duties: 123.45, refunded: 999.99 }), QUOTE, 99.99, S);
    if (!r.ok) throw new Error('expected a sum');
    expect(sumLine(r.sum).length).toBeLessThanOrEqual(260);
  });
});

describe('moneyRowText', () => {
  const tail = ' · shown only, nothing acts on this yet';
  it('is empty when there is nothing to show', () => {
    expect(moneyRowText(null)).toBe('');
  });
  it('shows the sum, the basis and the verdict', () => {
    expect(moneyRowText({ sum: SUM, why: null, verdict: 'ACCEPT', readAt: 'x' })).toBe("Profit GBP 11.06 (paid 24.99, tax 0.00, CJ 13.31, fee 0.62 estimated) on CJ's quote · Shopify fraud verdict: ACCEPT" + tail);
  });
  it('says when it is below the minimum, on a bill, with a recorded fee and no verdict given', () => {
    const below: ProfitSum = { ...SUM, paid: 16, fee: 0.4, feeEstimated: false, profit: 2.29, basis: 'bill', passes: false };
    expect(moneyRowText({ sum: below, why: null, verdict: null, readAt: 'x' })).toBe("Profit GBP 2.29 (paid 16.00, tax 0.00, CJ 13.31, fee 0.40) on CJ's bill · BELOW the minimum of GBP 3.00 · Shopify fraud verdict: none given" + tail);
  });
  it('shows duties, commission and a refund when there are any, so the figures add up', () => {
    const full: ProfitSum = { ...SUM, tax: 4.17, duties: 2, commission: 1.25, refunded: 5, profit: 3.64 };
    expect(moneyRowText({ sum: full, why: null, verdict: 'ACCEPT', readAt: 'x' })).toBe("Profit GBP 3.64 (paid 24.99, tax 4.17, duties 2.00, CJ 13.31, fee 0.62 estimated, commission 1.25) on CJ's quote · refunded 5.00 · Shopify fraud verdict: ACCEPT" + tail);
  });
  it('says "not worked out yet" when there is no sum and no reason', () => {
    expect(moneyRowText({ sum: null, why: null, verdict: null, readAt: null })).toBe('Profit not worked out yet · Shopify fraud verdict: not read yet' + tail);
  });
  it('says why there is no sum, and that Shopify has not been read yet', () => {
    expect(moneyRowText({ sum: null, why: 'Shopify could not be read', verdict: null, readAt: null })).toBe('Profit not worked out: Shopify could not be read · Shopify fraud verdict: not read yet' + tail);
    expect(moneyRowText({ sum: null, why: 'no CJ cost yet', verdict: 'NONE', readAt: 'x' })).toBe('Profit not worked out: no CJ cost yet · Shopify fraud verdict: NONE' + tail);
  });
  it('says when the order was read, after the verdict', () => {
    expect(moneyRowText({ sum: SUM, why: null, verdict: 'ACCEPT', readAt: '2026-12-17T12:00:00.000Z' })).toBe("Profit GBP 11.06 (paid 24.99, tax 0.00, CJ 13.31, fee 0.62 estimated) on CJ's quote · Shopify fraud verdict: ACCEPT · read 2026-12-17 12:00 UTC" + tail);
    expect(moneyRowText({ sum: null, why: 'no CJ cost yet', verdict: null, readAt: '2026-12-01T09:05:59.999Z' })).toBe('Profit not worked out: no CJ cost yet · Shopify fraud verdict: none given · read 2026-12-01 09:05 UTC' + tail);
  });
  it('has no read part when the order was never read, or the time cannot be read, and never throws', () => {
    expect(moneyRowText({ sum: SUM, why: null, verdict: 'ACCEPT', readAt: null })).not.toContain(' read ');
    for (const readAt of ['', 'x', 'yesterday', '2026-12-17', '17/12/2026 12:00', '2026-12-17 12:00:00']) {
      expect(() => moneyRowText({ sum: SUM, why: null, verdict: 'ACCEPT', readAt })).not.toThrow();
      expect(moneyRowText({ sum: SUM, why: null, verdict: 'ACCEPT', readAt })).toBe("Profit GBP 11.06 (paid 24.99, tax 0.00, CJ 13.31, fee 0.62 estimated) on CJ's quote · Shopify fraud verdict: ACCEPT" + tail);
    }
    expect(() => moneyRowText({ sum: SUM, why: null, verdict: 'ACCEPT', readAt: 42 as unknown as string })).not.toThrow();
  });
});

describe('moneySettings', () => {
  it('uses the pricing exchange rate with its safety margin, and the fee rate already set', () => {
    const cfg: TenantConfig = { collectionMap: {}, gates: DEFAULT_GATES, pricing: { ...DEFAULT_PRICING, fxUsdToGbp: 0.78, fxBufferPct: 2 }, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12 };
    const s = moneySettings(cfg);
    expect(s.usdToShop).toBeCloseTo(0.7956, 6);
    expect(s).toMatchObject({ minProfit: 3, deliveryMarginPct: 10, feeRate: 0.025, feeFixed: 0 });
  });
});
