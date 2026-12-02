import type { CjClient, CjDetail, CjVariant } from './cj';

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
  opts: { known?: Record<string, number>; maxQuotes?: number; pause?: (ms: number) => Promise<void>; canSpend?: () => boolean } = {}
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
      if (f && usable(f.priceUsd)) quotes[v.vid] = f.priceUsd;
      else failed++;
    } catch {
      failed++;
    }
  }
  return { quotes, failed };
}
