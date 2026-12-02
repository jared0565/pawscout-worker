import { describe, it, expect } from 'vitest';
import { freightForVariant, withVariantFreight, setVariantFreight, quoteVariantFreight, CJ_CALL_GAP_MS } from '../src/variant-freight';
import type { CjClient, CjDetail } from '../src/cj';

const PRICES = [2, 5, 9, 11, 13, 17];

function detail2(...vids: string[]): CjDetail {
  return {
    pid: 'p1', nameEn: 'Product', images: [], descriptionHtml: '', listedNum: 1, categoryName: '',
    variants: vids.map((vid, i) => ({ vid, name: vid, sku: `sku-${vid}`, sellPriceUsd: PRICES[i] ?? 20 })),
  };
}

function cjFake(calls: string[], answer: (vid: string) => number | null | 'throw' = () => 4): Pick<CjClient, 'freightEstimate'> {
  return {
    freightEstimate: async (vid: string, from?: string, to?: string) => {
      calls.push(`${vid}:${from}:${to}`);
      const a = answer(vid);
      if (a === 'throw') throw new Error('CJ down');
      return a === null ? null : { priceUsd: a, days: '4-7', name: 'Line' };
    },
  };
}

const noPause = async () => undefined;

describe('freightForVariant', () => {
  it('prefers the size figure', () => expect(freightForVariant({ variantFreightUsd: { a: 4.2 }, freightUsd: 6 }, 'a')).toBe(4.2));
  it('falls back to the product figure', () => expect(freightForVariant({ variantFreightUsd: { a: 4.2 }, freightUsd: 6 }, 'b')).toBe(6));
  it('freightForVariant accepts 0', () => expect(freightForVariant({ variantFreightUsd: { a: 0 }, freightUsd: 6 }, 'a')).toBe(0));
  it('ignores a non-finite or negative size figure', () => {
    expect(freightForVariant({ variantFreightUsd: { a: NaN, b: -1 }, freightUsd: 6 }, 'a')).toBe(6);
    expect(freightForVariant({ variantFreightUsd: { a: NaN, b: -1 }, freightUsd: 6 }, 'b')).toBe(6);
  });
  it('is undefined with no figure at all', () => {
    expect(freightForVariant(null, 'a')).toBeUndefined();
    expect(freightForVariant({ freightUsd: NaN }, 'a')).toBeUndefined();
  });
});

describe('withVariantFreight', () => {
  it('attaches each size its own figure and omits an unknown one', () => {
    const out = withVariantFreight(detail2('a', 'b').variants, { variantFreightUsd: { a: 1.5 } });
    expect(out[0].freightUsd).toBe(1.5);
    expect('freightUsd' in out[1]).toBe(false);
  });
});

describe('setVariantFreight', () => {
  it('keeps only current sizes and sets freightUsd to the highest', () => {
    const d = setVariantFreight(detail2('a', 'b'), { a: 3, b: 7, gone: 99 }, '2026-12-03T04:20:00Z');
    expect(d.variantFreightUsd).toEqual({ a: 3, b: 7 });
    expect(d.freightUsd).toBe(7);
    expect(d.freightQuotedAt).toBe('2026-12-03T04:20:00Z');
  });
  it('replaces old size figures rather than merging them', () => {
    const d = setVariantFreight({ ...detail2('a', 'b'), variantFreightUsd: { a: 1, b: 2 } }, { a: 3 });
    expect(d.variantFreightUsd).toEqual({ a: 3 });
    expect(d.freightUsd).toBe(3);
  });
  it('leaves freight untouched when there is no figure', () => {
    const d = setVariantFreight({ ...detail2('a', 'b'), freightUsd: 5 }, {});
    expect(d.freightUsd).toBe(5);
    expect(d.freightQuotedAt).toBeUndefined();
    expect(d.variantFreightUsd).toBeUndefined();
  });
});

describe('quoteVariantFreight', () => {
  it('quotes real sizes cheapest first, skips default and known, counts failures', async () => {
    const calls: string[] = [];
    const d = detail2('c', 'a', 'default', 'b');
    // prices: c=2, a=5, default=9, b=11 -> re-price so c is the dearest
    d.variants[0].sellPriceUsd = 30;
    const r = await quoteVariantFreight(cjFake(calls, (vid) => (vid === 'c' ? null : 4.5)), d.variants, 'CN', { known: { b: 1 }, pause: noPause });
    expect(calls).toEqual(['a:CN:GB', 'c:CN:GB']);
    expect(r.quotes).toEqual({ a: 4.5 });
    expect(r.failed).toBe(1);
  });
  it('counts a thrown quote as a failure and carries on', async () => {
    const calls: string[] = [];
    const r = await quoteVariantFreight(cjFake(calls, (vid) => (vid === 'a' ? 'throw' : 2)), detail2('a', 'b').variants, 'GB', { pause: noPause });
    expect(r.quotes).toEqual({ b: 2 });
    expect(r.failed).toBe(1);
  });
  it('stops at maxQuotes', async () => {
    const calls: string[] = [];
    await quoteVariantFreight(cjFake(calls), detail2('a', 'b', 'c', 'd', 'e').variants, 'CN', { maxQuotes: 3, pause: noPause });
    expect(calls).toHaveLength(3);
  });
  it('stops when canSpend says no', async () => {
    const calls: string[] = [];
    await quoteVariantFreight(cjFake(calls), detail2('a', 'b', 'c').variants, 'CN', { canSpend: () => calls.length < 1, pause: noPause });
    expect(calls).toHaveLength(1);
  });
  it('pauses before every call', async () => {
    const calls: string[] = [];
    const gaps: number[] = [];
    await quoteVariantFreight(cjFake(calls), detail2('a', 'b', 'c').variants, 'CN', { pause: async (ms: number) => { gaps.push(ms); } });
    expect(gaps).toEqual([CJ_CALL_GAP_MS, CJ_CALL_GAP_MS, CJ_CALL_GAP_MS]);
    expect(CJ_CALL_GAP_MS).toBe(1100);
  });
});
