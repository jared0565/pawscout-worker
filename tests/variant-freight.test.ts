/// <reference types="@cloudflare/vitest-plugin" />
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { freightForVariant, withVariantFreight, setVariantFreight, quoteVariantFreight, cachedVariantFreight, freightedDetail, previewPricedDetail, CJ_CALL_GAP_MS, IMPORT_MAX_QUOTES, PREVIEW_BUDGET_MS } from '../src/variant-freight';
import { TenantStore } from '../src/tenant-store';
import { DEFAULT_FULFIL, DEFAULT_FLOORS, type TenantConfig } from '../src/types';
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

describe('cachedVariantFreight and freightedDetail (D1)', () => {
  beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
  const store = () => new TenantStore(env.DB, 'a.myshopify.com');
  const CFG = { fulfil: DEFAULT_FULFIL, floors: DEFAULT_FLOORS } as unknown as TenantConfig;

  it('cachedVariantFreight reuses a cached quote instead of calling CJ', async () => {
    const s = store();
    const calls: string[] = [];
    const first = await cachedVariantFreight(s, cjFake(calls, (vid) => (vid === 'a' ? 2 : 6)), detail2('a', 'b'), 'CN', { pause: noPause });
    expect(first).toEqual({ a: 2, b: 6 });
    expect(calls).toHaveLength(2);
    const again: string[] = [];
    const second = await cachedVariantFreight(s, cjFake(again), detail2('a', 'b'), 'CN', { pause: noPause });
    expect(again).toHaveLength(0);
    expect(second).toEqual({ a: 2, b: 6 });
  });

  it('cachedVariantFreight ignores stored figures from another origin', async () => {
    const calls: string[] = [];
    const d = { ...detail2('a'), origin: 'GB', variantFreightUsd: { a: 1 } };
    const out = await cachedVariantFreight(store(), cjFake(calls, () => 5), d, 'CN', { pause: noPause });
    expect(calls).toEqual(['a:CN:GB']);
    expect(out).toEqual({ a: 5 });
  });

  it('cachedVariantFreight trusts stored figures from the same origin', async () => {
    const calls: string[] = [];
    const d = { ...detail2('a', 'b'), origin: 'CN', variantFreightUsd: { a: 1 } };
    const out = await cachedVariantFreight(store(), cjFake(calls, () => 5), d, 'CN', { pause: noPause });
    expect(calls).toEqual(['b:CN:GB']);
    expect(out).toEqual({ a: 1, b: 5 });
  });

  it('freightedDetail prices from the quotes and sets the origin', async () => {
    const out = await freightedDetail(store(), cjFake([], (vid) => (vid === 'a' ? 2 : 6)), CFG, detail2('a', 'b'), 'CN', { pause: noPause });
    expect(out.origin).toBe('CN');
    expect(out.variantFreightUsd).toEqual({ a: 2, b: 6 });
    expect(out.freightUsd).toBe(6);
  });

  it('freightedDetail falls back to the route rate when no size can be quoted', async () => {
    const s = store();
    await s.upsertLogisticsRoute({ from: 'CN', to: 'GB', channel: 'CJPacket', transitMin: 5, transitMax: 9, agingRaw: '5-9', repVid: 'v1', freightCostUsd: 6.1 });
    const out = await freightedDetail(s, cjFake([], () => null), CFG, detail2('a', 'b'), 'CN', { pause: noPause });
    expect(out.freightUsd).toBe(6.1);
    expect(out.variantFreightUsd).toBeUndefined();
  });

  it("freightedDetail keeps today's behaviour with no quote and no route", async () => {
    const out = await freightedDetail(store(), cjFake([], () => null), CFG, detail2('a', 'b'), 'CN', { pause: noPause });
    expect(out.freightUsd).toBeUndefined();
    expect(out.origin).toBe('CN');
  });

  it("freightedDetail drops another origin's size figures when nothing could be quoted", async () => {
    const d = { ...detail2('a'), origin: 'GB', variantFreightUsd: { a: 0 } };
    const out = await freightedDetail(store(), cjFake([], () => null), CFG, d, 'CN', { pause: noPause });
    expect(out.origin).toBe('CN');
    expect(out.variantFreightUsd).toBeUndefined();
  });

  it('freightedDetail quotes at most maxQuotes sizes', async () => {
    const calls: string[] = [];
    const out = await freightedDetail(store(), cjFake(calls, () => 3), CFG, detail2('a', 'b', 'c', 'd', 'e', 'f'), 'CN', { maxQuotes: 3, pause: noPause });
    expect(calls).toHaveLength(3);
    expect(Object.keys(out.variantFreightUsd ?? {})).toHaveLength(3);
  });
});

describe('review fixes: cut-off safety, preview budget, route-read guard', () => {
  beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
  const store = () => new TenantStore(env.DB, 'a.myshopify.com');
  const CFG = { fulfil: DEFAULT_FULFIL, floors: DEFAULT_FLOORS } as unknown as TenantConfig;

  it('keeps each quote in the cache as it lands, so a cut-off run is not lost', async () => {
    const s = store();
    const d = detail2('a', 'b', 'c', 'd');
    let pauses = 0;
    // The runtime cancelling the import mid-loop: the third pause never returns.
    const cutOff = async () => { if (++pauses === 3) throw new Error('cancelled'); };
    await expect(cachedVariantFreight(s, cjFake([]), d, 'CN', { pause: cutOff })).rejects.toThrow('cancelled');
    const retry: string[] = [];
    const all = await cachedVariantFreight(s, cjFake(retry), d, 'CN', { pause: noPause });
    expect(retry.map((c) => c.split(':')[0])).toEqual(['c', 'd']); // a and b came from the cache
    expect(Object.keys(all).sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('an import quotes at most IMPORT_MAX_QUOTES sizes (the nightly stage fills the rest)', async () => {
    const vids = Array.from({ length: IMPORT_MAX_QUOTES + 4 }, (_, i) => `s${i}`);
    const calls: string[] = [];
    await freightedDetail(store(), cjFake(calls), CFG, detail2(...vids), 'CN', { pause: noPause, maxQuotes: IMPORT_MAX_QUOTES });
    expect(calls).toHaveLength(IMPORT_MAX_QUOTES);
    expect(IMPORT_MAX_QUOTES).toBeLessThanOrEqual(8); // about 1.2 s each inside a 30 s waitUntil
  });

  it('the preview stops quoting when its time budget is spent', async () => {
    let t = 0;
    const now = () => t;
    const calls: string[] = [];
    // Each quote takes 2.5 s on the fake clock: quotes start at 0 s and 2.5 s, none at 5 s.
    const slow = async () => { t += 2500; };
    await previewPricedDetail(store(), cjFake(calls), CFG, { ...detail2('a', 'b', 'c'), origin: 'CN' }, { pause: slow, now });
    expect(PREVIEW_BUDGET_MS).toBe(4000);
    expect(calls).toHaveLength(2);
  });

  it('a route read that throws never fails the preview: it prices as before', async () => {
    const broken = {
      getSearchCache: async () => null,
      putSearchCache: async () => undefined,
      getLogisticsRoute: async () => { throw new Error('D1 down'); },
    } as unknown as TenantStore;
    const d = { ...detail2('a'), origin: 'CN' };
    const out = await freightedDetail(broken, cjFake([], () => null), CFG, d, 'CN', { pause: noPause });
    expect(out.freightUsd).toBeUndefined();
    expect(out.origin).toBe('CN');
  });
});
