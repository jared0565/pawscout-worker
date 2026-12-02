import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';
import { supplierOffers } from '../src/sourcing/offers';
import { retailPriceGbp } from '../src/pricing';
import { productNetAfterAds } from '../src/profitability';
import { DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_FULFIL, DEFAULT_PROFIT, type TenantConfig } from '../src/types';
import type { CjClient, CjDetail, CjSearchItem } from '../src/cj';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
const CFG = { pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, fulfil: DEFAULT_FULFIL } as unknown as TenantConfig;
const noPause = async () => {};

function det(pid: string, nameEn: string, origins: Record<string, number>, usd = 12): CjDetail {
  return { pid, nameEn, images: [`https://i/${pid}.jpg`], descriptionHtml: '<p>GPS unit clips to the collar.</p>', variants: [{ vid: `${pid}-v`, name: 'Black', sellPriceUsd: usd, sku: `${pid}-SKU` }], listedNum: 10, categoryName: 'Pet', origins };
}
const item = (d: CjDetail): CjSearchItem => ({ pid: d.pid, nameEn: d.nameEn, image: d.images[0], sellPriceUsd: d.variants[0].sellPriceUsd, listedNum: d.listedNum, categoryName: 'Pet' });

const TRACKER = det('T1', 'Smart GPS Wireless Pet Tracker', { CN: 5429 });
const LOCAL_COLLAR = det('C1', 'Dog Collar GPS Tracker Holder', { GB: 40, CN: 900 });
const THIN = det('T2', 'Pet GPS Tracker Mini', { CN: 3 });
const NECKLACE = det('N1', 'Love Pendant Necklace', { CN: 999 });
const BRANDED = { ...det('B1', 'PawHut Pet GPS Tracker', { CN: 800 }), descriptionHtml: '<p>PawHut quality tracker.</p>' };

/** `live` overrides the stock by warehouse CJ reports NOW (the detail's own
 *  origins may be up to 30 days old in the cache). */
function fakeCj(details: CjDetail[], calls: string[] = [], live: Record<string, Record<string, number>> = {}): CjClient {
  const byPid = new Map(details.map((d) => [d.pid, d]));
  return {
    search: async (kw: string) => { calls.push(`search:${kw}`); return details.map(item); },
    detail: async (pid: string) => { calls.push(`detail:${pid}`); return byPid.get(pid) ?? null; },
    detailBySku: async (sku: string) => { calls.push(`sku:${sku}`); return sku === 'CJPC262132401AZ' ? TRACKER : null; },
    originsByPid: async (pid: string) => { calls.push(`origins:${pid}`); return live[pid] ?? byPid.get(pid)?.origins ?? {}; },
    freightEstimate: async () => ({ priceUsd: 4, days: '5-9', name: 'CJPacket' }),
  } as unknown as CjClient;
}

async function seededStore() {
  const store = new TenantStore(env.DB, 'a.myshopify.com');
  await store.upsertLogisticsRoute({ from: 'CN', to: 'GB', channel: 'CJPacket', transitMin: 5, transitMax: 9, agingRaw: '5-9', repVid: 'v', freightCostUsd: 4 });
  await store.upsertLogisticsRoute({ from: 'GB', to: 'GB', channel: 'UK Local', transitMin: 1, transitMax: 3, agingRaw: '1-3', repVid: 'v', freightCostUsd: 3 });
  return store;
}

describe('supplierOffers', () => {
  it('offers a China-only item overseas with the import price and a delivery band', async () => {
    const store = await seededStore();
    const offers = await supplierOffers(store, fakeCj([TRACKER]), CFG, 'gps tracker dog collar', 'GB', { limit: 3, pause: noPause });
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ pid: 'T1', overseas: true, origin: 'CN', handle: null });
    expect(offers[0].priceGbp).toBe(retailPriceGbp(12, DEFAULT_PRICING, 4));
    expect(offers[0].days).toMatch(/^\d+-\d+$/);
    expect(offers[0].descriptionText).toContain('GPS unit');
  });

  it('offers an item stocked locally as local', async () => {
    const store = await seededStore();
    const offers = await supplierOffers(store, fakeCj([LOCAL_COLLAR]), CFG, 'gps dog collar', 'GB', { limit: 3, pause: noPause });
    expect(offers[0]).toMatchObject({ pid: 'C1', overseas: false, origin: 'GB' });
  });

  it('skips China stock below the stock floor', async () => {
    const store = await seededStore();
    expect(await supplierOffers(store, fakeCj([THIN]), CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause })).toEqual([]);
  });

  it('drops a result that is not a pet product', async () => {
    const store = await seededStore();
    expect(await supplierOffers(store, fakeCj([NECKLACE]), CFG, 'love pendant', 'GB', { limit: 3, pause: noPause })).toEqual([]);
  });

  it('looks a pasted SKU up directly instead of searching', async () => {
    const store = await seededStore();
    const calls: string[] = [];
    const offers = await supplierOffers(store, fakeCj([TRACKER], calls), CFG, ' cjpc262132401az ', 'GB', { limit: 3, pause: noPause });
    expect(offers[0]?.pid).toBe('T1');
    expect(calls).toContain('sku:CJPC262132401AZ');
    expect(calls.some((c) => c.startsWith('search:'))).toBe(false);
  });

  // aramid 94b9b378 (2026-10-07): a SKU in a customer's email skipped the
  // pet-product filter the keyword search applies.
  it('offers nothing for a pasted SKU whose item is not a pet product', async () => {
    const store = await seededStore();
    const cj = fakeCj([NECKLACE]);
    (cj as unknown as { detailBySku: () => Promise<CjDetail> }).detailBySku = async () => NECKLACE;
    expect(await supplierOffers(store, cj, CFG, 'CJPC262132401AZ', 'GB', { limit: 3, pause: noPause })).toEqual([]);
  });

  it('offers nothing where no China route reaches the buyer', async () => {
    const store = await seededStore();
    expect(await supplierOffers(store, fakeCj([TRACKER]), CFG, 'gps tracker', 'AU', { limit: 3, pause: noPause })).toEqual([]);
  });

  it('offers nothing to a country with no lane', async () => {
    const store = await seededStore();
    expect(await supplierOffers(store, fakeCj([TRACKER]), CFG, 'gps tracker', 'NG', { limit: 3, pause: noPause })).toEqual([]);
  });

  it('links an item that is already imported', async () => {
    const store = await seededStore();
    await store.putLink({ cjPid: 'T1', state: 'imported', handle: 'smart-gps-pet-tracker' });
    const offers = await supplierOffers(store, fakeCj([TRACKER]), CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause });
    expect(offers[0]?.handle).toBe('smart-gps-pet-tracker');
  });

  it('judges stock on CJ live origins, not the cached detail', async () => {
    const store = await seededStore();
    const calls: string[] = [];
    const offers = await supplierOffers(store, fakeCj([TRACKER], calls, { T1: { CN: 0 } }), CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause });
    expect(offers).toEqual([]);
    expect(calls).toContain('origins:T1');
  });

  it('skips an item whose live stock cannot be read', async () => {
    const store = await seededStore();
    const cj = fakeCj([TRACKER]);
    (cj as unknown as { originsByPid: () => Promise<never> }).originsByPid = async () => { throw new Error('CJ 500'); };
    expect(await supplierOffers(store, cj, CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause })).toEqual([]);
  });

  it('strips maker brands from the title and the supplier notes', async () => {
    const store = await seededStore();
    const offers = await supplierOffers(store, fakeCj([BRANDED]), CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause });
    expect(offers[0]?.title).not.toContain('PawHut');
    expect(offers[0]?.descriptionText).not.toContain('PawHut');
  });

  it('skips an item the import gates already refused on its merits', async () => {
    const store = await seededStore();
    await store.putLink({ cjPid: 'T1', state: 'failed', failReason: 'not-pet-relevant' });
    expect(await supplierOffers(store, fakeCj([TRACKER]), CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause })).toEqual([]);
  });

  it('still offers an item whose earlier import failed on stock or an error', async () => {
    const store = await seededStore();
    await store.putLink({ cjPid: 'T1', state: 'failed', failReason: 'no-local-stock' });
    await store.putLink({ cjPid: 'C1', state: 'failed', failReason: 'import-error' });
    const offers = await supplierOffers(store, fakeCj([TRACKER, LOCAL_COLLAR]), CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause });
    expect(offers.map((o) => o.pid).sort()).toEqual(['C1', 'T1']);
  });

  describe('the import profit floor', () => {
    // Production's shape: profit gating on, hard block, 10% ad share. At USD 5 the
    // item nets GBP 2.10 with no freight but GBP 1.38 once the quoted USD 4 freight
    // is counted, so only the freight decides the verdict.
    const PROFIT_CFG = { ...CFG, profit: { ...DEFAULT_PROFIT, enabled: true, hardBlock: true, adShareOfRevenue: 0.1 } } as unknown as TenantConfig;
    const THIN_MARGIN = det('M1', 'Pet GPS Tracker Tag', { CN: 900 }, 5);

    it('skips an item the import would refuse, judged with the quoted freight', async () => {
      const store = await seededStore();
      expect(await supplierOffers(store, fakeCj([THIN_MARGIN]), PROFIT_CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause })).toEqual([]);
    });

    it('offers an item that clears the floor', async () => {
      const store = await seededStore();
      const offers = await supplierOffers(store, fakeCj([TRACKER]), PROFIT_CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause });
      expect(offers.map((o) => o.pid)).toEqual(['T1']);
    });

    it('still offers it when the floor only flags for review (no hard block)', async () => {
      const store = await seededStore();
      const review = { ...PROFIT_CFG, profit: { ...PROFIT_CFG.profit, hardBlock: false } } as unknown as TenantConfig;
      const offers = await supplierOffers(store, fakeCj([THIN_MARGIN]), review, 'gps tracker', 'GB', { limit: 3, pause: noPause });
      expect(offers.map((o) => o.pid)).toEqual(['M1']);
    });
  });

  describe('a query that names a feature (Aloha: "trackable dog collar")', () => {
    const PLAIN = det('P1', 'Adjustable Nylon Dog Collar', { CN: 700 });
    /** CJ search answering per keyword, so the main and the family search differ. */
    function byKeyword(results: Record<string, CjDetail[]>, calls: string[] = []): CjClient {
      const all = new Map(Object.values(results).flat().map((d) => [d.pid, d]));
      return {
        search: async (kw: string) => { calls.push(`search:${kw}`); return (results[kw] ?? []).map(item); },
        detail: async (pid: string) => all.get(pid) ?? null,
        detailBySku: async () => null,
        originsByPid: async (pid: string) => all.get(pid)?.origins ?? {},
        freightEstimate: async () => ({ priceUsd: 4, days: '5-9', name: 'CJPacket' }),
      } as unknown as CjClient;
    }

    it('never offers a title without the feature, even when nothing else is found', async () => {
      const store = await seededStore();
      const offers = await supplierOffers(store, byKeyword({ 'trackable dog collar': [PLAIN], 'pet gps tracker': [PLAIN] }), CFG, 'trackable dog collar', 'GB', { limit: 3, pause: noPause });
      expect(offers).toEqual([]);
    });

    it('finds the tracker through the feature family when the main search has none', async () => {
      const store = await seededStore();
      const calls: string[] = [];
      const offers = await supplierOffers(store, byKeyword({ 'trackable dog collar': [PLAIN], 'pet gps tracker': [TRACKER] }, calls), CFG, 'trackable dog collar', 'GB', { limit: 3, pause: noPause });
      expect(offers.map((o) => o.pid)).toEqual(['T1']);
      expect(calls).toEqual(['search:trackable dog collar', 'search:pet gps tracker']);
    });

    it('does not search the family again when the main search already has the feature', async () => {
      const store = await seededStore();
      const calls: string[] = [];
      await supplierOffers(store, byKeyword({ 'trackable dog collar': [PLAIN, TRACKER] }, calls), CFG, 'trackable dog collar', 'GB', { limit: 3, pause: noPause });
      expect(calls).toEqual(['search:trackable dog collar']);
    });

    it('leaves a query that names no feature family as it was', async () => {
      const store = await seededStore();
      const calls: string[] = [];
      const offers = await supplierOffers(store, byKeyword({ 'led dog collar': [PLAIN] }, calls), CFG, 'led dog collar', 'GB', { limit: 3, pause: noPause });
      expect(offers.map((o) => o.pid)).toEqual(['P1']);
      expect(calls).toEqual(['search:led dog collar']);
    });
  });

  it('keeps CJ relevance order when two items answer the query equally well', async () => {
    // Aloha: the tracker and a far more popular plain collar each carry one of
    // the query words; CJ ranks the tracker first, and popularity must not flip it.
    const store = await seededStore();
    const plain = { ...det('P1', 'Adjustable Nylon Dog Collar', { CN: 700 }), listedNum: 5000 };
    const offers = await supplierOffers(store, fakeCj([TRACKER, plain]), CFG, 'trackable dog collar', 'GB', { limit: 1, pause: noPause });
    expect(offers.map((o) => o.pid)).toEqual(['T1']);
  });

  it('offers an item already imported before one CJ ranks higher', async () => {
    // Aloha, 2026-10-01: the owner imported the GPS collar, but CJ ranked an
    // unimported tracker first, so the one-offer draft quoted the wrong item.
    const store = await seededStore();
    const collar = det('G1', 'Pet GPS Tracker Collar', { CN: 7000 });
    await store.putLink({ cjPid: 'G1', state: 'imported', handle: 'gps-tracker-collar-for-dogs-and-cats' });
    const offers = await supplierOffers(store, fakeCj([TRACKER, collar]), CFG, 'gps tracker', 'GB', { limit: 1, pause: noPause });
    expect(offers.map((o) => [o.pid, o.handle])).toEqual([['G1', 'gps-tracker-collar-for-dogs-and-cats']]);
  });
});

describe('supplierOffers: prohibited items and tracker honesty (owner 2026-10-02)', () => {
  it('never offers an item whose supplier text names a shock mode', async () => {
    const store = await seededStore();
    const shock = { ...det('S1', 'Smart Dog Bark Control Collar', { CN: 900 }), descriptionHtml: '<p>Modes: sound, vibration, shock</p>' };
    const plain = { ...det('S2', 'Dog Bark Control Collar Vibration', { CN: 900 }), descriptionHtml: '<p>Modes: sound, vibration</p>' };
    const offers = await supplierOffers(store, fakeCj([shock, plain]), CFG, 'dog bark collar', 'GB', { limit: 3, pause: noPause });
    expect(offers.map((o) => o.pid)).toEqual(['S2']);
  });

  it('offers no AirTag holder and nothing under USD 5 for a tracker query', async () => {
    const store = await seededStore();
    const holder = det('H1', 'AirTag Holder GPS Tracker Pet Collar', { CN: 900 }, 3);
    const cheap = det('C9', 'GPS Tracker For Pet Cats And Dogs', { CN: 900 }, 1);
    const offers = await supplierOffers(store, fakeCj([holder, cheap, TRACKER]), CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause });
    expect(offers.map((o) => o.pid)).toEqual(['T1']);
  });

  it('skips an item the import already refused as prohibited', async () => {
    const store = await seededStore();
    await store.putLink({ cjPid: 'T1', state: 'failed', failReason: 'prohibited-item' });
    expect(await supplierOffers(store, fakeCj([TRACKER]), CFG, 'gps tracker', 'GB', { limit: 3, pause: noPause })).toEqual([]);
  });
});

describe('supplierOffers: per-size freight (pricing sync)', () => {
  // Two sizes: the cheaper item is the heavier parcel.
  const COAT: CjDetail = {
    ...det('K1', 'Dog Coat Waterproof', { CN: 900 }),
    variants: [
      { vid: 'k-small', name: 'S', sellPriceUsd: 10, sku: 'K-S' },
      { vid: 'k-big', name: 'XL', sellPriceUsd: 12, sku: 'K-XL' },
    ],
  };
  function sizedCj(freight: Record<string, number>, d: CjDetail = COAT): CjClient {
    return {
      search: async () => [item(d)],
      detail: async () => d,
      detailBySku: async () => null,
      originsByPid: async () => d.origins,
      freightEstimate: async (vid: string) => ({ priceUsd: freight[vid], days: '5-9', name: 'CJPacket' }),
    } as unknown as CjClient;
  }

  it('offer price is the cheapest size on its own freight', async () => {
    const store = await seededStore();
    const offers = await supplierOffers(store, sizedCj({ 'k-small': 20, 'k-big': 1 }), CFG, 'dog coat', 'GB', { limit: 3, pause: noPause });
    expect(offers).toHaveLength(1);
    expect(offers[0].priceGbp).toBe(Math.min(retailPriceGbp(10, DEFAULT_PRICING, 20), retailPriceGbp(12, DEFAULT_PRICING, 1)));
  });

  it('offer floor judges each size on its own freight', async () => {
    const store = await seededStore();
    const profitCfg = { ...CFG, profit: { ...DEFAULT_PROFIT, enabled: true, hardBlock: true, adShareOfRevenue: 0.1 } } as unknown as TenantConfig;
    // Sanity: the heavy size alone is below the floor, the light one is not.
    expect(productNetAfterAds([{ sellPriceUsd: 10, freightUsd: 80 }], DEFAULT_PRICING, undefined, profitCfg.profit!)?.belowFloor).toBe(true);
    expect(productNetAfterAds([{ sellPriceUsd: 12, freightUsd: 1 }], DEFAULT_PRICING, undefined, profitCfg.profit!)?.belowFloor).toBe(false);
    // The light size is listed FIRST, so a first-size-only freight would pass the floor.
    const lightFirst = { ...COAT, variants: [COAT.variants[1], COAT.variants[0]] };
    const offers = await supplierOffers(store, sizedCj({ 'k-small': 80, 'k-big': 1 }, lightFirst), profitCfg, 'dog coat', 'GB', { limit: 3, pause: noPause });
    expect(offers).toEqual([]);
  });
});
