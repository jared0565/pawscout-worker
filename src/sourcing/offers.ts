import type { TenantStore } from '../tenant-store';
import type { TenantConfig } from '../types';
import { chooseOrigin, looksLikeCjSku, type CjClient, type CjDetail } from '../cj';
import { retailPriceGbp } from '../pricing';
import { productNetAfterAds } from '../profitability';
import { bestLocalQty, inquiryWarehouses } from '../local-markets';
import { getDetailPreferWarehouse, stripHtml } from '../proxy/import';
import { isPetProductStrict, titleAnswersQuery, queryTermHits, titleHasFamilies, familySearchPhrases, trackerClaimMisleads } from '../proxy/search';
import { prohibitedItemReason, prohibitedInDetail } from '../prohibited';
import { debrandTitle, debrandText, capTitle } from '../debrand';
import { laneRouteFor } from './lane-route';
import { freightedDetail, withVariantFreight, OFFER_MAX_QUOTES } from '../variant-freight';

const CJ_GAP_MS = 1100; // CJ allows about one request a second

/** Import refusals on the item's merits (confirmAndImport's content and profit
 *  gates). Offering such an item promises a customer something the Import
 *  button refuses again; stock and error failures stay retryable. */
const GATE_VERDICTS = new Set(['curation-score', 'not-pet-relevant', 'no-congruent-image', 'below-profit-floor', 'prohibited-item']);

/** One supplier item we could sell this buyer, with the figures the import would use. */
export interface SupplierOffer {
  pid: string;
  title: string;
  image: string;
  /** Lowest variant price under the import's own pricing rule (GBP). */
  priceGbp: number;
  /** Warehouse country it would ship from (internal only). */
  origin: string;
  overseas: boolean;
  /** Door-to-door band as the product page shows it, or null. */
  days: string | null;
  /** Supplier copy, stripped, at most 600 characters (grounding only, never pasted to a customer). */
  descriptionText: string;
  /** Set when the item is already in the catalog. */
  handle: string | null;
}

/**
 * Supplier items that answer `query` and can reach `dest` (owner rule
 * 2026-09-30: local stock when it exists, otherwise the real overseas facts).
 * A pasted SKU is looked up directly; anything else runs CJ's relevance search,
 * kept to pet products whose titles answer the query, closest first. Each
 * candidate needs live stock at or above the stock floor in the buyer's
 * inquiry warehouses and a fresh route to `dest`.
 */
export async function supplierOffers(
  store: TenantStore,
  cj: CjClient,
  cfg: TenantConfig,
  query: string,
  dest: string,
  opts: { limit: number; pause?: (ms: number) => Promise<void> }
): Promise<SupplierOffer[]> {
  const pause = opts.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const warehouses = inquiryWarehouses(dest);
  if (!warehouses.length) return [];

  const sku = looksLikeCjSku(query);
  const skuDetail = sku ? await cj.detailBySku(sku) : null;
  let pids: string[];
  if (sku) {
    // The same pet-product rule as the search below: a SKU can come from a
    // customer's email. (prohibitedInDetail still runs on it further down.)
    pids = skuDetail && isPetProductStrict(skuDetail.nameEn) ? [skuDetail.pid] : [];
  } else {
    let items = await cj.search(query, 40);
    // A feature the customer asked for ("trackable") must be in the title; when
    // the query's own words find no such title, search the feature itself once.
    const phrases = familySearchPhrases(query);
    if (phrases.length && !items.some((i) => titleHasFamilies(query, i.nameEn))) {
      for (const phrase of phrases) {
        await pause(CJ_GAP_MS);
        items = [...items, ...(await cj.search(phrase, 40))];
      }
      items = [...new Map(items.map((i) => [i.pid, i])).values()];
    }
    pids = items
      .filter((i) => isPetProductStrict(i.nameEn) && titleAnswersQuery(query, i.nameEn, 'title') && titleHasFamilies(query, i.nameEn)
        && !prohibitedItemReason(i.nameEn) && !trackerClaimMisleads(query, i.nameEn, i.sellPriceUsd))
      .map((i) => ({ i, hits: queryTermHits(query, i.nameEn) }))
      // A stable sort: equal hits keep CJ's relevance order. Popularity is no
      // tie-break (a best-selling plain collar would beat the tracker asked for).
      .sort((a, b) => b.hits - a.hits)
      .map((r) => r.i.pid);
  }

  // An item the owner already imported answers before one we would still have
  // to source (Aloha, 2026-10-01: the imported GPS collar ranked behind an
  // unimported tracker, so the one-offer draft quoted the wrong item). The rest
  // keep their order.
  const links = await store.getLinks(pids);
  const imported = (pid: string) => links.get(pid)?.state === 'imported';
  pids = [...pids.filter(imported), ...pids.filter((pid) => !imported(pid))];

  const offers: SupplierOffer[] = [];
  for (const pid of pids.slice(0, opts.limit * 3)) {
    if (offers.length >= opts.limit) break;
    const link = links.get(pid);
    if (link?.state === 'failed' && GATE_VERDICTS.has(link.fail_reason ?? '')) continue;
    await pause(CJ_GAP_MS);
    const detail: CjDetail | null = skuDetail?.pid === pid ? skuDetail : await getDetailPreferWarehouse(store, cj, pid);
    if (!detail) continue;
    // The full listing, not only the title: a shock mode is often named only in
    // the description or a variant (owner 2026-10-02).
    if (prohibitedInDetail(detail)) continue;
    // Owner rule: the ACTUAL information from CJ. The detail may come from the
    // warehouse row or the 30-day cache, so stock by warehouse is always read
    // live; an unreadable answer skips the item rather than trusting the cache.
    await pause(CJ_GAP_MS);
    const origins = await cj.originsByPid(pid).catch(() => null);
    if (!origins || bestLocalQty(origins, warehouses) < cfg.floors.stockFloor) continue;
    const route = await laneRouteFor(store, cfg, origins, dest);
    if (!route) continue;

    // The import's own pricing chain (confirmAndImport): origin by chooseOrigin,
    // each size on its own freight quoted from that origin (pricing sync; at most
    // OFFER_MAX_QUOTES sizes, the rest on the highest quote, shared with the import
    // through the short cache), retail from the variant's CJ price.
    const priced = await freightedDetail(store, cj, cfg, { ...detail, origins }, detail.origin ?? chooseOrigin({ ...detail, origins }, cfg.floors.stockFloor), { maxQuotes: OFFER_MAX_QUOTES, pause });
    const sized = withVariantFreight(priced.variants, priced);
    const prices = sized.filter((v) => Number.isFinite(v.sellPriceUsd) && v.sellPriceUsd > 0)
      .map((v) => retailPriceGbp(v.sellPriceUsd, cfg.pricing, v.freightUsd));
    if (!prices.length) continue;
    // The import's own profit floor, on the same variants and freight: an item
    // it would refuse is never offered (the Aloha tracker netted GBP 1.54 at its
    // rule price). The import's market check is not run here (it needs the LLM
    // and eBay), so the import can still refuse on that.
    const profit = cfg.profit;
    if (profit?.enabled && profit.hardBlock && productNetAfterAds(sized, cfg.pricing, priced.freightUsd, profit)?.belowFloor) continue;

    offers.push({
      pid,
      // The import's own title treatment; maker brands never reach a customer.
      title: capTitle(debrandTitle(detail.nameEn)),
      image: detail.images[0] ?? '',
      priceGbp: Math.min(...prices),
      origin: route.origin,
      overseas: route.overseas,
      days: route.days,
      descriptionText: debrandText(stripHtml(detail.descriptionHtml ?? '')).slice(0, 600),
      handle: link?.state === 'imported' ? link.handle : null,
    });
  }
  return offers;
}
