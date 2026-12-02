import { chooseOrigin, type CjClient, type CjDetail, type CjVariant } from './cj';
import type { TenantStore } from './tenant-store';
import type { TenantConfig } from './types';
import { routeFreightUsd } from './sourcing/lane-route';

/**
 * Per-size delivery cost (Build 2 pricing sync, spec 2026-12-02-pricing-sync-design.md).
 * Every size carries its own freight, refreshed nightly; `freightUsd` stays as the
 * product-level fallback. This module is the ONLY reader and writer of the per-size
 * figures, so every price, cost and judge agrees on which number a size uses.
 */

export const CJ_CALL_GAP_MS = 1100; // CJ allows about one request a second

type FreightSource = Pick<CjDetail, 'variantFreightUsd' | 'freightUsd'> | null | undefined;

const usable = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** The freight a size is priced and costed on: its own figure, else the product's.
 *  0 is a real figure (a domestic carrier); undefined means unknown. */
export function freightForVariant(detail: FreightSource, vid: string): number | undefined {
  const own = detail?.variantFreightUsd?.[vid];
  if (usable(own)) return own;
  return usable(detail?.freightUsd) ? detail!.freightUsd : undefined;
}

/** Each variant with the freight it is judged on attached (key omitted when unknown). */
export function withVariantFreight<V extends { vid: string }>(variants: V[], detail: FreightSource): (V & { freightUsd?: number })[] {
  return variants.map((v) => {
    const f = freightForVariant(detail, v.vid);
    return f === undefined ? { ...v } : { ...v, freightUsd: f };
  });
}

/**
 * Store a size-to-freight map on the detail. REPLACES the old per-size figures
 * (the caller decides what still holds, e.g. only figures from the same origin),
 * keeps only sizes the detail still lists, and sets `freightUsd` to the highest
 * figure so every product-level fallback is conservative. With no figure the
 * detail's freight is left exactly as it was. `quotedAt` stamps a real refresh.
 */
export function setVariantFreight(detail: CjDetail, figures: Record<string, number>, quotedAt?: string): CjDetail {
  const vids = new Set(detail.variants.map((v) => v.vid));
  const kept: Record<string, number> = {};
  for (const [vid, usd] of Object.entries(figures)) if (vids.has(vid) && usable(usd)) kept[vid] = usd;
  const values = Object.values(kept);
  if (!values.length) return quotedAt ? { ...detail, freightQuotedAt: quotedAt } : { ...detail };
  return {
    ...detail,
    variantFreightUsd: kept,
    freightUsd: Math.max(...values),
    ...(quotedAt ? { freightQuotedAt: quotedAt } : {}),
  };
}

/**
 * Quote freight for each real size, cheapest item cost first (that size sets the
 * "from" price), skipping sizes already known. Pauses before EVERY call: callers
 * usually made a CJ call just before, and admission's pause is what counts its
 * budget. A null answer or a throw is a failure, never a zero.
 */
export async function quoteVariantFreight(
  cj: Pick<CjClient, 'freightEstimate'>,
  variants: CjVariant[],
  origin: string,
  opts: {
    known?: Record<string, number>; maxQuotes?: number; pause?: (ms: number) => Promise<void>; canSpend?: () => boolean;
    /** Called after each usable quote, so a caller can keep it before the next pause. */
    onQuote?: (quotes: Record<string, number>) => Promise<void>;
  } = {}
): Promise<{ quotes: Record<string, number>; failed: number }> {
  const pause = opts.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const known = opts.known ?? {};
  const todo = variants
    .filter((v) => v.vid && v.vid !== 'default' && !usable(known[v.vid]))
    .sort((a, b) => (a.sellPriceUsd ?? 0) - (b.sellPriceUsd ?? 0));
  const quotes: Record<string, number> = {};
  let failed = 0;
  let attempts = 0;
  for (const v of todo) {
    if (opts.maxQuotes !== undefined && attempts >= opts.maxQuotes) break;
    if (opts.canSpend && !opts.canSpend()) break;
    attempts++;
    await pause(CJ_CALL_GAP_MS);
    try {
      const f = await cj.freightEstimate(v.vid, origin, 'GB');
      if (f && usable(f.priceUsd)) {
        quotes[v.vid] = f.priceUsd;
        if (opts.onQuote) await opts.onQuote(quotes);
      } else failed++;
    } catch {
      failed++;
    }
  }
  return { quotes, failed };
}

/** Six hours: a quote only needs to span a preview (or inbox offer) to its import. */
export const VARIANT_FREIGHT_CACHE_DAYS = 0.25;
/** A product page opened from a search card quotes at most this many sizes (about 3 s). */
export const PREVIEW_MAX_QUOTES = 3;
/** An inbox offer quotes at most this many sizes per item. */
export const OFFER_MAX_QUOTES = 3;
/** A background import quotes at most this many sizes (about 1.2 s each), so it
 *  finishes inside the 30 s waitUntil after curation; the nightly stage fills the rest. */
export const IMPORT_MAX_QUOTES = 6;
/** Wall-clock budget for a preview's quotes, CJ retries included. */
export const PREVIEW_BUDGET_MS = 4000;

const cacheKey = (pid: string, origin: string) => `vfreight:${pid}:${origin}`;

/**
 * Every per-size figure known for `detail` from `origin`: the stored figures
 * (only when they were measured from the same origin), the short cache shared by
 * preview, inbox offers and import, and fresh quotes for the rest (up to
 * `maxQuotes`). New quotes are written back to the cache.
 */
export async function cachedVariantFreight(
  store: TenantStore,
  cj: Pick<CjClient, 'freightEstimate'>,
  detail: CjDetail,
  origin: string,
  opts: { maxQuotes?: number; pause?: (ms: number) => Promise<void>; canSpend?: () => boolean } = {}
): Promise<Record<string, number>> {
  const key = cacheKey(detail.pid, origin);
  let cached: Record<string, number> = {};
  try {
    const raw = await store.getSearchCache(key);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object') {
        for (const [vid, usd] of Object.entries(parsed as Record<string, unknown>)) if (usable(usd)) cached[vid] = usd;
      }
    }
  } catch { cached = {}; } // an unreadable cache is just a miss
  const stored = detail.origin === origin ? detail.variantFreightUsd ?? {} : {};
  const known = { ...cached, ...stored };
  // Each quote is cached as it lands: a run the runtime cuts off (the import's
  // waitUntil) keeps what it paid for, and the retry quotes only the rest.
  const keep = async (quotes: Record<string, number>) => {
    try { await store.putSearchCache(key, JSON.stringify({ ...cached, ...quotes }), VARIANT_FREIGHT_CACHE_DAYS); } catch { /* cache only */ }
  };
  const { quotes } = await quoteVariantFreight(cj, detail.variants, origin, { known, maxQuotes: opts.maxQuotes, pause: opts.pause, canSpend: opts.canSpend, onQuote: keep });
  return { ...known, ...quotes };
}

/**
 * The detail priced per size from `origin`: each quoted size on its own figure,
 * an unquoted size on the highest quoted one (via `freightUsd`). With no size
 * quoted, the synced route rate from `origin` to GB stands in when the detail has
 * no freight of its own; with neither, the detail prices as it did before.
 */
export async function freightedDetail(
  store: TenantStore,
  cj: Pick<CjClient, 'freightEstimate'>,
  cfg: TenantConfig,
  detail: CjDetail,
  origin: string,
  opts: { maxQuotes?: number; pause?: (ms: number) => Promise<void>; canSpend?: () => boolean } = {}
): Promise<CjDetail> {
  const figures = await cachedVariantFreight(store, cj, detail, origin, opts);
  if (Object.keys(figures).length) return setVariantFreight({ ...detail, origin }, figures);
  // Size figures measured from another warehouse never price this origin.
  const base: CjDetail = { ...detail, origin };
  if (detail.origin !== origin) delete base.variantFreightUsd;
  // An unreadable route is no route: the page prices as it did before.
  const freightUsd = detail.freightUsd ?? await routeFreightUsd(store, cfg, origin).catch(() => undefined);
  return freightUsd === undefined ? base : { ...base, freightUsd };
}

/**
 * The detail a product page opened from a search card is priced from: per-size
 * quotes from the product's dispatch origin, at most PREVIEW_MAX_QUOTES of them
 * (cheapest item first, which sets the "from" price) so the page opens in about
 * three seconds. The quotes land in the short cache, so the background import
 * reuses them and quotes only the remaining sizes.
 */
export async function previewPricedDetail(
  store: TenantStore,
  cj: Pick<CjClient, 'freightEstimate'>,
  cfg: TenantConfig,
  detail: CjDetail,
  opts: { pause?: (ms: number) => Promise<void>; now?: () => number; budgetMs?: number } = {}
): Promise<CjDetail> {
  const origin = detail.origin ?? chooseOrigin(detail, cfg.floors.stockFloor);
  // A shopper is waiting: stop starting quotes once the budget is spent (CJ
  // retries on a 429 can stretch one quote to several seconds).
  const now = opts.now ?? Date.now;
  const start = now();
  const budget = opts.budgetMs ?? PREVIEW_BUDGET_MS;
  return freightedDetail(store, cj, cfg, detail, origin, { maxQuotes: PREVIEW_MAX_QUOTES, pause: opts.pause, canSpend: () => now() - start < budget });
}
