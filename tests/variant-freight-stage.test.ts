/// <reference types="@cloudflare/vitest-plugin" />
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';
import { refreshVariantFreight } from '../src/jobs';
import type { CjClient, CjDetail } from '../src/cj';
import { DEFAULT_GATES, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL, type TenantConfig } from '../src/types';
import { DEFAULT_INBOX } from '../src/inbox/types';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
const SHOP = 'a.myshopify.com';
const CFG: TenantConfig = {
  collectionMap: {}, gates: DEFAULT_GATES, pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS,
  llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12
};
const noPause = async () => undefined;
function store() { return new TenantStore(env.DB, SHOP); }

function detailOf(pid: string, vids: string[], extra: Partial<CjDetail> = {}): CjDetail {
  return {
    pid, nameEn: `Product ${pid}`, images: [], descriptionHtml: '', listedNum: 3, categoryName: '', stock: 20,
    variants: vids.map((vid, i) => ({ vid, name: vid, sku: `sku-${vid}`, sellPriceUsd: 8 + i, stock: 20 })),
    ...extra,
  };
}

async function seed(s: TenantStore, pid: string, detail: CjDetail): Promise<void> {
  await s.putLink({ cjPid: pid, state: 'imported', shopifyProductId: `gid://shopify/Product/${pid}` });
  await s.putWarehouseProduct({ cjPid: pid, category: 'pet-toys', title: detail.nameEn, detailJson: JSON.stringify(detail), priceUsd: 8, listedNum: 3, stock: 20 });
}

async function stored(s: TenantStore, pid: string): Promise<CjDetail> {
  return JSON.parse((await s.getWarehouseProduct(pid))!.detail) as CjDetail;
}

function cjMock(
  opts: { origins?: Record<string, Record<string, number> | 'throw'>; quote?: (vid: string, origin: string) => number | null } = {},
  calls: string[] = []
): CjClient {
  return {
    originsByPid: async (pid: string) => {
      calls.push(`origins:${pid}`);
      const o = opts.origins?.[pid] ?? { CN: 500 };
      if (o === 'throw') throw new Error('CJ down');
      return o;
    },
    freightEstimate: async (vid: string, origin: string, to: string) => {
      calls.push(`freight:${vid}:${origin}:${to}`);
      const q = opts.quote ? opts.quote(vid, origin) : 4;
      return q === null ? null : { name: 'Line', priceUsd: q, days: '4-7' };
    },
  } as unknown as CjClient;
}

describe('refreshVariantFreight (nightly per-size freight)', () => {
  it('quotes every real size from the live origin and stores them', async () => {
    const s = store();
    await seed(s, 'p1', detailOf('p1', ['v1', 'v2'], { origin: 'GB', origins: { GB: 50 } }));
    await s.setWarehouseStock('p1', 2, 'low_stock');
    const calls: string[] = [];
    const r = await refreshVariantFreight(
      s, cjMock({ origins: { p1: { CN: 500 } }, quote: (vid) => (vid === 'v1' ? 3.1 : 5.4) }, calls), CFG,
      { pause: noPause, now: () => Date.parse('2026-12-03T04:20:00Z') }
    );
    expect(r).toMatchObject({ next: null, products: 1, quoted: 2, failed: 0, noRow: 0 });
    expect(calls).toEqual(['origins:p1', 'freight:v1:CN:GB', 'freight:v2:CN:GB']);
    const d = await stored(s, 'p1');
    expect(d.variantFreightUsd).toEqual({ v1: 3.1, v2: 5.4 });
    expect(d.freightUsd).toBe(5.4);
    expect(d.freightQuotedAt).toBe('2026-12-03T04:20:00.000Z');
    expect(d.origin).toBe('CN');
    // Spec 2.1: only `origin` is saved back. The stored origins map drives delivery
    // profiles and market visibility later the same night, so the stage leaves it.
    expect(d.origins).toEqual({ GB: 50 });
    const wh = await s.getWarehouseProduct('p1');
    expect(wh!.stock).toBe(2);
    expect(wh!.status).toBe('low_stock');
  });

  it("a failed quote keeps that size's last figure", async () => {
    const s = store();
    await seed(s, 'p1', detailOf('p1', ['v1', 'v2'], { origin: 'CN', variantFreightUsd: { v1: 3, v2: 4 }, freightUsd: 4 }));
    await refreshVariantFreight(s, cjMock({ quote: (vid) => (vid === 'v1' ? 3.5 : null) }), CFG, { pause: noPause });
    const d = await stored(s, 'p1');
    expect(d.variantFreightUsd).toEqual({ v1: 3.5, v2: 4 });
    expect(d.freightUsd).toBe(4);
  });

  it('drops a size the supplier no longer lists', async () => {
    const s = store();
    await seed(s, 'p1', detailOf('p1', ['v1'], { origin: 'CN', variantFreightUsd: { v1: 3, gone: 9 }, freightUsd: 9 }));
    await refreshVariantFreight(s, cjMock({ quote: () => 3 }), CFG, { pause: noPause });
    const d = await stored(s, 'p1');
    expect(d.variantFreightUsd).toEqual({ v1: 3 });
    expect(d.freightUsd).toBe(3);
  });

  it('keeps the stored origin and figures when the origin moved but nothing could be quoted', async () => {
    const s = store();
    const before = detailOf('p1', ['v1', 'v2'], { origin: 'GB', origins: { GB: 50 }, variantFreightUsd: { v1: 0, v2: 0 }, freightUsd: 0 });
    await seed(s, 'p1', before);
    const r = await refreshVariantFreight(s, cjMock({ origins: { p1: { CN: 500 } }, quote: () => null }), CFG, { pause: noPause });
    expect(r.failed).toBeGreaterThan(0);
    expect((await s.getWarehouseProduct('p1'))!.detail).toBe(JSON.stringify(before));
  });

  it('replaces old-origin figures when the origin moved and quotes came back', async () => {
    const s = store();
    await seed(s, 'p1', detailOf('p1', ['v1', 'v2'], { origin: 'GB', variantFreightUsd: { v1: 0, v2: 0 }, freightUsd: 0 }));
    await refreshVariantFreight(s, cjMock({ origins: { p1: { CN: 500 } }, quote: (vid) => (vid === 'v1' ? 4 : 6) }), CFG, { pause: noPause });
    const d = await stored(s, 'p1');
    expect(d.variantFreightUsd).toEqual({ v1: 4, v2: 6 });
    expect(d.origin).toBe('CN');
    expect(d.freightUsd).toBe(6);
  });

  it('an origins read failure leaves the product untouched', async () => {
    const s = store();
    const before = detailOf('p1', ['v1'], { origin: 'CN', variantFreightUsd: { v1: 3 }, freightUsd: 3 });
    await seed(s, 'p1', before);
    const calls: string[] = [];
    const r = await refreshVariantFreight(s, cjMock({ origins: { p1: 'throw' } }, calls), CFG, { pause: noPause });
    expect(calls).toEqual(['origins:p1']);
    expect(r.failed).toBe(1);
    expect((await s.getWarehouseProduct('p1'))!.detail).toBe(JSON.stringify(before));
  });

  it('skips a product stocked nowhere', async () => {
    const s = store();
    const before = detailOf('p1', ['v1'], { origin: 'CN' });
    await seed(s, 'p1', before);
    const calls: string[] = [];
    await refreshVariantFreight(s, cjMock({ origins: { p1: {} } }, calls), CFG, { pause: noPause });
    expect(calls).toEqual(['origins:p1']);
    expect((await s.getWarehouseProduct('p1'))!.detail).toBe(JSON.stringify(before));
  });

  it('returns the offset of the first unprocessed product at the deadline', async () => {
    const s = store();
    for (const pid of ['p1', 'p2', 'p3']) await seed(s, pid, detailOf(pid, [`${pid}v`]));
    // A clock that moves 20 ms per read: the first check is before the deadline,
    // every later one is past it.
    let t = 0;
    const tick = () => { const v = t; t += 20; return v; };
    const calls: string[] = [];
    const r1 = await refreshVariantFreight(s, cjMock({}, calls), CFG, { pause: noPause, deadline: 10, now: tick });
    expect(r1.next).toBe(1);
    expect(calls.filter((c) => c.startsWith('origins:'))).toEqual(['origins:p1']);
    const more: string[] = [];
    const r2 = await refreshVariantFreight(s, cjMock({}, more), CFG, { pause: noPause, offset: 1 });
    expect(r2.next).toBeNull();
    expect(more.filter((c) => c.startsWith('origins:'))).toEqual(['origins:p2', 'origins:p3']);
  });

  it('counts imported links without a warehouse row', async () => {
    const s = store();
    await s.putLink({ cjPid: 'p-norow', state: 'imported', shopifyProductId: 'gid://shopify/Product/n' });
    await s.putLink({ cjPid: 'p-ghost', state: 'ghost' });
    const r = await refreshVariantFreight(s, cjMock(), CFG, { pause: noPause });
    expect(r).toMatchObject({ next: null, products: 0, noRow: 1 });
  });
});
