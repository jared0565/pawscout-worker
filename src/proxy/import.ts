import type { AdminGraphql } from '../shopify-admin';
import { chooseOrigin, type CjClient, type CjDetail } from '../cj';
import type { Curation, HeroPick } from '../llm';
import type { TenantStore } from '../tenant-store';
import type { TenantConfig } from '../types';
import { retailPriceGbp, landedCostGbp } from '../pricing';
import { AFFILIATE_ELIGIBLE_TAG, productAffiliateEligible } from '../affiliate';
import { isLikelyPetProduct, signaledCategory } from './search';
import { prohibitedInDetail } from '../prohibited';
import { getPrimaryLocationId, setSupplierMetafields, MAX_TRACKED_QTY } from './inventory';
import { bestLocalQty, HOME_MARKET_WAREHOUSES } from '../local-markets';
import { debrandTitle, capTitle } from '../debrand';
import { productNetAfterAds, undercutTarget, liveNetGbp, type CompetitorSignal } from '../profitability';
import { freightForVariant, freightedDetail, withVariantFreight, IMPORT_MAX_QUOTES } from '../variant-freight';

export const IMPORT_TAG = 'cj-import';
/** W-ADDON: hidden basket-fillers - buyable, but never browsable/searchable. */
export const ADDON_TAG = 'cj-addon';
export const ADDON_CATEGORY = 'addons';
const MAX_IMAGES = 8;
// Curated-hero cache lifetime. Keyed by `hero:<pid>` in search_cache; lets the
// search grid reuse the vision-vetted hero so cards self-heal after one preview.
const HERO_CACHE_TTL_DAYS = 30;

export interface PreviewVariant { name: string; price: number }
export interface PreviewProduct {
  pid: string;
  title: string;
  images: string[];
  descriptionText: string; // plain text - CJ HTML is never sent to the storefront
  priceFrom: number;
  variants: PreviewVariant[];
  state: string;
  url: string | null;
  /** Set only for an overseas=1 preview: the note the theme shows. */
  delivery?: { overseas: boolean; days: string | null } | null;
}

/** CJ descriptions are untrusted HTML; the preview renders text only. */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
}

/** Map a CJ product onto a configured collection: keyword match, else more-to-love, else none. */
export function resolveCategory(cfg: TenantConfig, detail: { categoryName: string; nameEn: string }): string | null {
  const hay = `${detail.categoryName} ${detail.nameEn}`.toLowerCase();
  for (const key of Object.keys(cfg.collectionMap)) {
    const words = key.split('-').filter((w) => w !== 'pet' && w.length > 2);
    if (words.length && words.every((w) => hay.includes(w))) return key;
  }
  return cfg.collectionMap['more-to-love'] ? 'more-to-love' : null;
}

export function buildPreview(detail: CjDetail, cfg: TenantConfig, state: string, handle: string | null): PreviewProduct {
  const variants = dedupeVariantNames(detail.variants).map((v) => ({
    name: v.name,
    price: retailPriceGbp(v.sellPriceUsd, cfg.pricing, freightForVariant(detail, v.vid))
  }));
  return {
    pid: detail.pid,
    title: detail.nameEn,
    images: detail.images.slice(0, MAX_IMAGES),
    descriptionText: stripHtml(detail.descriptionHtml),
    priceFrom: Math.min(...variants.map((v) => v.price)),
    variants,
    state,
    url: handle ? `/products/${handle}` : null
  };
}

function dedupeVariantNames<T extends { name: string }>(variants: T[]): T[] {
  const seen = new Map<string, number>();
  return variants.map((v) => {
    const n = seen.get(v.name) ?? 0;
    seen.set(v.name, n + 1);
    return n === 0 ? v : { ...v, name: `${v.name} (${n + 1})` };
  });
}

/** Detail lookups share the 30-day search cache (key `pid:<pid>`). */
export async function getCachedDetail(store: TenantStore, cj: CjClient, pid: string): Promise<CjDetail | null> {
  const cached = await store.getSearchCache(`pid:${pid}`);
  if (cached) return JSON.parse(cached) as CjDetail;
  const detail = await cj.detail(pid);
  if (detail) await store.putSearchCache(`pid:${pid}`, JSON.stringify(detail), 30);
  return detail;
}

/** W1: the warehouse is the primary detail source - zero CJ calls when stocked. */
export async function getDetailPreferWarehouse(store: TenantStore, cj: CjClient, pid: string): Promise<CjDetail | null> {
  const row = await store.getWarehouseProduct(pid);
  if (row) {
    try { return JSON.parse(row.detail) as CjDetail; } catch { /* corrupt row - fall through */ }
  }
  return getCachedDetail(store, cj, pid);
}

/** Indices to KEEP from a gallery given a vision verdict, hero first, dropping
 * incongruent images. Empty = no image is congruent with the title. */
export function vetOrder(images: string[], vet: HeroPick): number[] {
  const drop = new Set((vet.drop ?? []).filter((i) => i >= 0 && i < images.length));
  let keep = images.map((_, i) => i).filter((i) => !drop.has(i));
  if (vet.index !== null && vet.index >= 0 && vet.index < images.length && keep.includes(vet.index)) {
    keep = [vet.index, ...keep.filter((i) => i !== vet.index)];
  }
  return keep;
}

/**
 * Curate a detail's images via the vision pass, CACHED by image-set signature in
 * `hero:<pid>` so it's at most one vision call per product per media state. Used
 * by both the supplier preview (`/proxy/product`) and the background import, and
 * the cached hero feeds the search-grid cards (so a "cat on a dog listing" self-
 * heals after the first preview). Returns the (possibly reordered/filtered)
 * detail and whether ANY image is congruent with the title (`false` = the import
 * path should reject the listing). Best-effort: any failure leaves images as-is.
 */
export async function curateDetailImages(
  store: TenantStore,
  detail: CjDetail,
  pickHero?: (title: string, imageUrls: string[]) => Promise<HeroPick>
): Promise<{ detail: CjDetail; congruent: boolean }> {
  if (detail.images.length < 2) return { detail, congruent: true };
  const sig = mediaSignature(detail.images.slice(0, MAX_IMAGES));
  const key = `hero:${detail.pid}`;
  const cached = await store.getSearchCache(key);
  if (cached) {
    try {
      const c = JSON.parse(cached) as { sig?: string; images?: string[] };
      if (c.sig === sig && Array.isArray(c.images) && c.images.length) return { detail: { ...detail, images: c.images }, congruent: true };
    } catch { /* corrupt cache - re-curate */ }
  }
  if (!pickHero) return { detail, congruent: true }; // no LLM - leave raw, don't cache
  let vet: HeroPick;
  try { vet = await pickHero(detail.nameEn, detail.images); } catch (e) { console.warn(`image vet failed for ${detail.pid}: ${(e as Error).message}`); return { detail, congruent: true }; }
  if (!vet.ok) return { detail, congruent: true }; // undecided (LLM down) - retry later, don't cache
  const keep = vetOrder(detail.images, vet);
  if (keep.length === 0) return { detail, congruent: false }; // nothing matches the title
  const images = keep.map((i) => detail.images[i]).slice(0, MAX_IMAGES);
  await store.putSearchCache(key, JSON.stringify({ sig, images }), HERO_CACHE_TTL_DAYS);
  return { detail: { ...detail, images }, congruent: true };
}

/**
 * The single CJ call left near the request path: a live stock confirmation
 * before the (background) import, so we never list something CJ can't fulfil.
 * Stock-unknown (endpoint failure) proceeds - the W2 daily sync corrects it.
 *
 * Returns the gate-ENRICHED detail (curated copy, per-country origins, chosen
 * origin, freightUsd) when the import was attempted, null when a gate rejected -
 * so callers that persist the candidate (the seed lane's warehouse cache) store
 * the SAME numbers the gates judged, freight included (2026-07-10 audit fix:
 * a freight-less cached row makes the nightly cost sync freight-blind).
 */
export async function confirmAndImport(
  store: TenantStore,
  cj: CjClient,
  admin: AdminGraphql,
  cfg: TenantConfig,
  detail: CjDetail,
  category?: string | null,
  curate?: (detail: CjDetail, context: string) => Promise<Curation | null>,
  pickHero?: (title: string, imageUrls: string[]) => Promise<HeroPick>,
  opts: {
    publish?: boolean; localWarehouses?: string[]; marketTag?: string; extraTags?: string[];
    /** LLM+web market lookup for the entry competition check (cached per pid, so
     *  the 15-min agent reuses the same signal later at no extra spend). Only
     *  consulted when profit.competitionCheckOnImport is on. */
    competitorCheck?: (detail: CjDetail, ourRetailGbp: number) => Promise<CompetitorSignal | null>;
    /** CJ pacing between per-size freight quotes (tests pass a no-op). */
    pause?: (ms: number) => Promise<void>;
  } = {}
): Promise<CjDetail | null> {
  // Prohibited items first (owner 2026-10-02): an aversive training device is
  // refused on everything the supplier says, before any curation spend or
  // Shopify call, whichever path asked for the import.
  const prohibited = prohibitedInDetail(detail);
  if (prohibited) {
    console.warn(`import refused (prohibited item) for ${detail.pid}: "${prohibited}"`);
    await store.putLink({
      cjPid: detail.pid, state: 'failed', failReason: 'prohibited-item', category: category ?? null,
      failDetail: `matched "${prohibited}" in the supplier listing`.slice(0, 500),
    });
    return null;
  }
  // Ghost-click curation gate (added 2026-06-12 after a "pet food" search
  // imported a kitchen vacuum sealer): clicked ghosts must pass the SAME
  // LLM relevance gate as warehouse admissions. Already-curated details
  // (llmScore present) skip; a failed LLM degrades to mechanical gates.
  if (curate && detail.llmScore === undefined) {
    try {
      const curated = await curate(detail, category ?? detail.categoryName);
      if (curated) {
        if (curated.relevanceScore < cfg.llm.scoreThreshold) {
          console.warn(`import rejected by curation for ${detail.pid}: score ${curated.relevanceScore} < ${cfg.llm.scoreThreshold}`);
          // Keep the MARGIN, not just the verdict: 58-against-60 and 12-against-60
          // are the same fail_reason and completely different evidence about
          // whether the threshold is set right.
          await store.putLink({
            cjPid: detail.pid, state: 'failed', failReason: 'curation-score', category: category ?? null,
            failDetail: `score ${curated.relevanceScore} < threshold ${cfg.llm.scoreThreshold}`,
          });
          return null;
        }
        detail = {
          ...detail,
          nameEn: curated.title,
          descriptionHtml: curated.descriptionHtml,
          originalNameEn: detail.nameEn,
          llmScore: curated.relevanceScore,
          petClass: curated.petClass
        };
        if (curated.category) category = curated.category;
      }
    } catch (e) {
      console.warn(`import curation failed for ${detail.pid}: ${(e as Error).message}`);
    }
  }
  // Mechanical pet-relevance floor: if the LLM didn't admit this (no llmScore -
  // curation absent or failed), reject clearly non-pet items the mechanical
  // gates would otherwise pass (the kitchen/garden/human-tool class).
  if (detail.llmScore === undefined && !isLikelyPetProduct(`${detail.nameEn} ${detail.categoryName ?? ''}`)) {
    console.warn(`import blocked (not pet-relevant) for ${detail.pid}: ${detail.nameEn}`);
    // The title IS the evidence here: reviewing whether this gate is too blunt
    // means reading what it actually turned away.
    await store.putLink({
      cjPid: detail.pid, state: 'failed', failReason: 'not-pet-relevant', category: category ?? null,
      failDetail: `no pet signal in "${detail.nameEn}"${detail.categoryName ? ` (CJ category ${detail.categoryName})` : ''}`.slice(0, 500),
    });
    return null;
  }
  // Image QA (vision): CJ's first image is often a single component or a
  // packaging shot, and CJ galleries can include images of a DIFFERENT animal
  // than the title (a cat photo on a "dog" listing). Promote the best on-title
  // image to the front AND drop incongruent images so they never enter Shopify.
  // Cached + shared with the supplier preview; never blocks on an LLM failure.
  if (pickHero && detail.images.length > 1) {
    const { detail: curated, congruent } = await curateDetailImages(store, detail, pickHero);
    if (!congruent) { // no image matches the title - don't list a mislabelled product
      console.warn(`import rejected (no congruent image) for ${detail.pid}: ${detail.nameEn}`);
      await store.putLink({
        cjPid: detail.pid, state: 'failed', failReason: 'no-congruent-image', category: category ?? null,
        failDetail: `no image matched "${detail.nameEn}" across ${detail.images.length} CJ images`.slice(0, 500),
      });
      return null;
    }
    detail = curated;
  }
  // Freight-aware floor + origin badge (pricing sync 2026-12-02): every size is
  // priced on its OWN freight quote from the dispatch origin. Sizes already known
  // (stored from the same origin, or quoted moments ago by the product preview and
  // held in the short cache) are reused; a size whose quote fails prices on the
  // highest quoted size; with no quote at all the synced route rate stands in.
  try {
    detail = await freightedDetail(store, cj, cfg, detail, detail.origin ?? chooseOrigin(detail, cfg.floors.stockFloor), { pause: opts.pause, maxQuotes: IMPORT_MAX_QUOTES });
  } catch (e) {
    // Unknown freight degrades to the product-cost-only floor - never block the sale path.
    console.warn(`freight estimate failed for ${detail.pid}: ${(e as Error).message}`);
  }
  // Local-for-local gate (the owner's governing model, locked 2026-07-05):
  // every import lane is bound to a set of LOCAL warehouses - the home
  // market's GB by default, or the target market's warehouses when a market
  // seed lane passes localWarehouses (e.g. ['US'] for the US+CA fill). This
  // is THE choke point - refill promotions, keyword replenishment, market
  // seeds and ghost-click imports all pass through here, so nothing
  // non-local can enter the catalog by any path. Fails CLOSED when the
  // origin cannot be verified: "probably shippable from somewhere" is
  // exactly the CN-era ambiguity this gate exists to end.
  const locals = opts.localWarehouses ?? HOME_MARKET_WAREHOUSES;
  let origins = detail.origins;
  if (!origins) {
    try {
      origins = await cj.originsByPid(detail.pid);
    } catch (e) {
      console.warn(`origins lookup failed for ${detail.pid}: ${(e as Error).message}`);
    }
  }
  const localQty = bestLocalQty(origins, locals);
  if (localQty < cfg.floors.stockFloor) {
    console.warn(`import blocked (no local-warehouse stock for lane ${locals.join('/')}) for ${detail.pid}: ${detail.nameEn}`);
    // Distinguishes the two very different causes this gate conflates: the
    // product IS local but thin (localQty below the floor), versus origins came
    // back empty so the gate failed closed on unverifiable provenance. The
    // second is a supply-data problem, not a stock problem, and the counts alone
    // cannot tell them apart. See [[cj-eu-uk-warehouse-sourcing]].
    await store.putLink({
      cjPid: detail.pid, state: 'failed', failReason: 'no-local-stock', category: category ?? null,
      failDetail: `local qty ${localQty} < floor ${cfg.floors.stockFloor} for lane ${locals.join('/')}`
        + (origins
          ? ` (stock by country: ${Object.entries(origins).map(([cc, q]) => `${cc}:${q}`).slice(0, 6).join(',') || 'none'})`
          : ' (origins UNVERIFIED - failed closed)'),
    });
    return null;
  }
  // Origin evidence rides the detail into importProduct and the warehouse
  // cache so downstream gates and per-buyer search filters can read it.
  detail = { ...detail, origins };
  let live: number | null = null;
  try {
    const m = await cj.stockByPid(detail.pid);
    live = m.size ? Math.max(...m.values()) : 0;
  } catch {
    live = null; // unknown - the local gate above already verified real stock
  }
  if (live !== null) {
    await store.setWarehouseStock(detail.pid, live, live >= cfg.floors.stockFloor ? 'available' : 'low_stock');
    if (live < cfg.floors.stockFloor) {
      console.warn(`import blocked for ${detail.pid}: CJ stock ${live} < floor ${cfg.floors.stockFloor}`);
      await store.putLink({
        cjPid: detail.pid, state: 'failed', failReason: 'stock-below-floor', category: category ?? null,
        failDetail: `CJ stock ${live} < floor ${cfg.floors.stockFloor}`,
      });
      return null;
    }
  }
  // Profitability gate (DORMANT unless cfg.profit.enabled). The DETERMINISTIC
  // net-after-ads check always runs. The LLM+web competition check additionally
  // runs when profit.competitionCheckOnImport is on AND the caller wired a
  // competitorCheck closure (2026-07-10, audit gap #3: the flag previously
  // existed but nothing read it, so a product entered at cost-plus and only met
  // its market when the 15-min agent reached it hours later). The signal is
  // cached per pid, so the agent's later sweep reuses it - checking here is not
  // extra spend, just earlier. Fail-OPEN on a missing/low-confidence signal:
  // absence of market data is not a profitability failure.
  // enabled + hardBlock => REJECT a failing product. enabled without hardBlock
  // => import it as a REVIEW DRAFT (observe mode), never hard-reject.
  const profit = cfg.profit;
  if (profit?.enabled) {
    const net = productNetAfterAds(withVariantFreight(detail.variants, detail), cfg.pricing, detail.freightUsd, profit);
    let failReason: string | null = null;
    if (net?.belowFloor) {
      failReason = `net GBP ${net.worstNetGbp.toFixed(2)} (${Math.round(net.worstNetPct * 100)}%) at our rule price`;
    } else if (net && profit.competitionCheckOnImport && opts.competitorCheck) {
      try {
        const signal = await opts.competitorCheck(detail, net.fromRetailGbp);
        if (signal && signal.estimateGbp > 0 && (signal.confidence === 'high' || signal.confidence === 'medium')) {
          // The same test the active agent applies (decideProfitAction's
          // competitor branch), at the rule stickers: scale the product to just
          // under the market's delivered price and require the WORST variant to
          // still clear the net floor there. Failing means we could only compete
          // below the floor (or at a loss) - what the entry gate exists to stop.
          const target = undercutTarget(signal.estimateGbp, profit.undercutPct);
          const scale = target / net.fromRetailGbp;
          const sellable = detail.variants.filter((v) => Number.isFinite(v.sellPriceUsd) && v.sellPriceUsd > 0);
          const worstAtBest = Math.min(...sellable.map((v) => liveNetGbp(
            retailPriceGbp(v.sellPriceUsd, cfg.pricing, freightForVariant(detail, v.vid)) * scale,
            landedCostGbp(v.sellPriceUsd, cfg.pricing, freightForVariant(detail, v.vid)),
            profit
          )));
          if (worstAtBest < profit.minNetAfterAdsGbp) {
            failReason = `cannot clear GBP ${profit.minNetAfterAdsGbp} under the market (~GBP ${signal.estimateGbp.toFixed(2)} delivered, ${signal.confidence} confidence; best sub-market net ~GBP ${worstAtBest.toFixed(2)})`;
          }
        }
      } catch (e) {
        console.warn(`import competition check failed for ${detail.pid}: ${(e as Error).message}`);
      }
    }
    if (failReason) {
      if (profit.hardBlock) {
        console.warn(`import blocked (below profit floor) for ${detail.pid}: ${failReason}`);
        // `failReason` here is the rich sentence built above - it already names
        // the floor, the observed market price and the best achievable net. It
        // was going only to console.warn, where short log retention destroyed it
        // before anyone could ask how far off these products actually were.
        await store.putLink({
          cjPid: detail.pid, state: 'failed', failReason: 'below-profit-floor', category: category ?? null,
          failDetail: failReason,
        });
        return null;
      }
      console.warn(`import flagged for review (below profit floor) for ${detail.pid}: ${failReason}`);
      opts = { ...opts, publish: false, extraTags: [...(opts.extraTags ?? []), 'cj-profit-review'] };
    }
  }
  await importProduct(store, admin, cfg, detail, category, opts);
  return detail;
}

const PRODUCT_SET = `mutation pawscoutImport($input: ProductSetInput!) {
  productSet(input: $input, synchronous: true) {
    product { id handle }
    userErrors { field message }
  }
}`;

const PRODUCT_STATUS = `mutation pawscoutStatus($input: ProductInput!) {
  productUpdate(input: $input) { product { id } userErrors { field message } }
}`;

const PUBLICATIONS = `query pawscoutPublications { publications(first: 20) { nodes { id name } } }`;

const PUBLISH = `mutation pawscoutPublish($id: ID!, $input: [PublicationInput!]!) {
  publishablePublish(id: $id, input: $input) { userErrors { field message } }
}`;

function firstUserError(data: Record<string, unknown>, op: string): string | null {
  const errs = (data[op] as { userErrors?: { message: string }[] } | undefined)?.userErrors ?? [];
  return errs.length ? errs.map((e) => e.message).join('; ') : null;
}

/**
 * Create (or re-activate) the Shopify product for a CJ item and record the link.
 * Called in the background on PDP click and from the refill cron.
 */
export async function importProduct(
  store: TenantStore,
  admin: AdminGraphql,
  cfg: TenantConfig,
  detail: CjDetail,
  category?: string | null,
  opts: { publish?: boolean; localWarehouses?: string[]; marketTag?: string; extraTags?: string[] } = {}
): Promise<void> {
  const publish = opts.publish ?? true;
  const cat = category !== undefined ? category : resolveCategory(cfg, detail);
  try {
    const existing = await store.getLink(detail.pid);
    if (existing?.state === 'imported') return;

    // Revival: a previously culled product gets un-archived, not duplicated.
    if (existing?.shopify_product_id) {
      const data = await admin(PRODUCT_STATUS, { input: { id: existing.shopify_product_id, status: publish ? 'ACTIVE' : 'DRAFT' } });
      const err = firstUserError(data, 'productUpdate');
      if (err) throw new Error(err);
      await store.putLink({ cjPid: detail.pid, state: publish ? 'imported' : 'draft' });
      return;
    }

    const variants = dedupeVariantNames(detail.variants);
    const multi = variants.length > 1;
    const optionName = multi ? 'Style' : 'Title';

    // W-ADDON visibility: a suppressed add-on carries NO collection tag and is
    // hidden from search; a VISIBLE add-on (toggle off) joins a real resolved
    // collection so it appears in browsing & search like any product. Non-addon
    // imports use their given category unchanged.
    const isAddon = cat === ADDON_CATEGORY;
    const addonVisible = isAddon && !cfg.addons.suppressFromBrowse;
    const browseCat = isAddon ? (addonVisible ? resolveCategory(cfg, detail) : null) : cat;

    // W2: tracked inventory with policy DENY - Shopify itself blocks orders
    // beyond last-known CJ stock. Unknown stock (or no location) imports
    // untracked rather than tracked-at-zero, which would be unbuyable.
    const productStock = detail.stock ?? 0;
    const locationId = productStock > 0 ? await getPrimaryLocationId(admin) : null;

    const input = {
      // De-brand incoming titles: strip manufacturer/supplier brands (e.g.
      // PawHut) so we never list stock under a competitor's name. See src/debrand.ts.
      title: capTitle(debrandTitle(detail.nameEn)),
      descriptionHtml: detail.descriptionHtml,
      status: publish ? 'ACTIVE' : 'DRAFT',
      tags: [IMPORT_TAG, `cj-pid-${detail.pid}`, ...(opts.marketTag ? [opts.marketTag] : []), ...(opts.extraTags ?? []), ...(isAddon ? [ADDON_TAG] : []), ...(detail.petClass ? [`cj-species-${detail.petClass}`] : []), ...(browseCat && cfg.collectionMap[browseCat] ? [cfg.collectionMap[browseCat].tag] : []), ...(!isAddon && productAffiliateEligible(withVariantFreight(variants, detail), cfg.pricing, detail.freightUsd) ? [AFFILIATE_ELIGIBLE_TAG] : [])],
      files: detail.images.slice(0, MAX_IMAGES).map((src) => ({ originalSource: src, contentType: 'IMAGE' })),
      productOptions: [{ name: optionName, values: multi ? variants.map((v) => ({ name: v.name })) : [{ name: 'Default Title' }] }],
      variants: variants.map((v) => ({
        optionValues: [{ optionName, name: multi ? v.name : 'Default Title' }],
        price: retailPriceGbp(v.sellPriceUsd, cfg.pricing, freightForVariant(detail, v.vid)).toFixed(2),
        sku: v.sku || undefined,
        // Honest landed COGS → Shopify "Cost per item" at import (admin-only).
        inventoryItem: { cost: landedCostGbp(v.sellPriceUsd, cfg.pricing, freightForVariant(detail, v.vid)).toFixed(2), ...(locationId ? { tracked: true } : {}) },
        ...(locationId
          ? {
              inventoryPolicy: 'DENY',
              inventoryQuantities: [{
                locationId,
                name: 'available',
                quantity: Math.min(v.stock ?? productStock, MAX_TRACKED_QTY)
              }]
            }
          : {})
      }))
    };

    const data = await admin(PRODUCT_SET, { input });
    const err = firstUserError(data, 'productSet');
    if (err) throw new Error(err);
    const product = (data.productSet as { product?: { id: string; handle: string } }).product;
    if (!product?.id) throw new Error('productSet returned no product');

    // Publish to the Online Store channel (best-effort: an unpublished import
    // still exists in admin and the link records success).
    if (publish) {
      try {
        const pubs = (await admin(PUBLICATIONS)) as { publications?: { nodes?: { id: string; name: string }[] } };
        const online = pubs.publications?.nodes?.find((p) => p.name === 'Online Store');
        if (online) {
          const pubData = await admin(PUBLISH, { id: product.id, input: [{ publicationId: online.id }] });
          const pubErr = firstUserError(pubData, 'publishablePublish');
          if (pubErr) console.warn(`publish failed for ${detail.pid}: ${pubErr}`);
        }
      } catch (e) {
        console.warn(`publish failed for ${detail.pid}: ${(e as Error).message}`);
      }
    }

    await store.putLink({
      cjPid: detail.pid,
      state: publish ? 'imported' : 'draft',
      shopifyProductId: product.id,
      handle: product.handle,
      category: cat
    });

    // W-ADDON: hide a suppressed add-on from storefront search + sitemap while
    // it stays buyable (surfaces only via the add-on widgets). A visible
    // add-on is explicitly un-hidden. Best-effort.
    if (isAddon) {
      try {
        await setSeoHidden(admin, product.id, cfg.addons.suppressFromBrowse);
      } catch (e) {
        console.warn(`seo.hidden failed for ${detail.pid}: ${(e as Error).message}`);
      }
    }

    // Supplier metafields (the theme's PDP renders these) - best-effort.
    try {
      // Import only happens at/above the stock floor (or stock-unknown), so
      // 'available' is correct here; the daily sync keeps it honest after.
      await setSupplierMetafields(admin, product.id, {
        status: 'available',
        qty: productStock,
        checkedAt: new Date().toISOString(),
        origin: detail.origin
      });
    } catch (e) {
      console.warn(`supplier metafields failed for ${detail.pid}: ${(e as Error).message}`);
    }
  } catch (e) {
    console.warn(`import failed for ${detail.pid}: ${(e as Error).message}`);
    // The most valuable detail of the seven. 'exception' is a BUG, not a policy
    // outcome, and without the message a count of them says only "something is
    // wrong" - by the time anyone reads the funnel, the log carrying the actual
    // error is long expired.
    await store.putLink({
      cjPid: detail.pid, state: 'failed', failReason: 'exception', category: cat,
      failDetail: (e as Error).message?.slice(0, 500) ?? null,
    });
  }
}


/** Set the seo.hidden metafield (1 = hidden from storefront search + sitemap). */
async function setSeoHidden(admin: AdminGraphql, productId: string, hidden: boolean): Promise<void> {
  const data = await admin(
    `mutation pawscoutHide($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { userErrors { field message } }
    }`,
    { metafields: [{ ownerId: productId, namespace: 'seo', key: 'hidden', type: 'number_integer', value: hidden ? '1' : '0' }] }
  );
  const errs = (data.metafieldsSet as { userErrors?: { message: string }[] } | undefined)?.userErrors ?? [];
  if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
}

/** Add or remove storefront tags on an existing product. */
export async function setProductTags(admin: AdminGraphql, productId: string, tags: string[], add: boolean): Promise<void> {
  if (!tags.length) return;
  const mut = add
    ? `mutation pawscoutTagsAdd($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }`
    : `mutation pawscoutTagsRemove($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { userErrors { field message } } }`;
  const data = await admin(mut, { id: productId, tags });
  const key = add ? 'tagsAdd' : 'tagsRemove';
  const errs = (data[key] as { userErrors?: { message: string }[] } | undefined)?.userErrors ?? [];
  if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
}

/**
 * Align EXISTING add-on products to the current `addons.suppressFromBrowse`
 * flag (the toggle changing affects already-imported fillers, not just new
 * ones). Idempotent: sets seo.hidden and adds/removes the resolved collection
 * tag. Pool is capped (≤ poolSize), so this is cheap. Called nightly.
 */
export async function reconcileAddonVisibility(
  store: TenantStore,
  admin: AdminGraphql,
  cfg: TenantConfig
): Promise<number> {
  const suppress = cfg.addons.suppressFromBrowse;
  const links = (await store.listImportedLinks(500)).filter(
    (l) => l.category === ADDON_CATEGORY && l.shopify_product_id
  );
  let reconciled = 0;
  for (const link of links) {
    // Resolve the collection tag this filler would carry when visible.
    let browseTag: string | null = null;
    const wh = await store.getWarehouseProduct(link.cj_pid);
    if (wh) {
      try {
        const d = JSON.parse(wh.detail) as CjDetail;
        const bc = resolveCategory(cfg, d);
        browseTag = bc && cfg.collectionMap[bc] ? cfg.collectionMap[bc].tag : null;
      } catch { /* no detail → seo.hidden flip only */ }
    }
    try {
      await setSeoHidden(admin, link.shopify_product_id!, suppress);
      if (browseTag) await setProductTags(admin, link.shopify_product_id!, [browseTag], !suppress);
      reconciled++;
    } catch (e) {
      console.warn(`addon visibility reconcile failed for ${link.cj_pid}: ${(e as Error).message}`);
    }
  }
  return reconciled;
}

const PRODUCT_MEDIA = `query pawscoutMedia($id: ID!) {
  product(id: $id) {
    title
    featuredMedia { ... on MediaImage { id } }
    metafield(namespace: "pawscout", key: "hero_sig") { value }
    media(first: 12) { nodes { ... on MediaImage { id image { url } } } }
  }
}`;

const REORDER_MEDIA = `mutation pawscoutReorder($id: ID!, $moves: [MoveInput!]!) {
  productReorderMedia(id: $id, moves: $moves) {
    mediaUserErrors { field message }
    userErrors { field message }
  }
}`;

const SET_HERO_SIG = `mutation pawscoutHeroSig($mf: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $mf) { userErrors { field message } }
}`;

const DELETE_MEDIA = `mutation pawscoutDeleteMedia($productId: ID!, $mediaIds: [ID!]!) {
  productDeleteMedia(productId: $productId, mediaIds: $mediaIds) {
    deletedMediaIds
    mediaUserErrors { field message }
    userErrors { field message }
  }
}`;

// One page of the whole live catalog for the image/title reconcile. Fetches the
// tags (cj-pid-<pid> is our universal supplier mapping - set by both the worker
// import and the legacy scripts app), current media, and both pawscout markers
// in a single request so a page needs no per-product round trips.
const CATALOG_PAGE = `query pawscoutCatalogPage($cursor: String) {
  products(first: 8, after: $cursor, query: "status:active", sortKey: ID) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      title
      tags
      featuredMedia { ... on MediaImage { id } }
      heroSig: metafield(namespace: "pawscout", key: "hero_sig") { value }
      reimaged: metafield(namespace: "pawscout", key: "cj_reimaged") { value }
      media(first: 15) { nodes { ... on MediaImage { id image { url } } } }
    }
  }
}`;

// Append a supplier image to an existing product (used to inject a clean shot
// when the current gallery is all promotional overlays). Shopify re-hosts the
// image at its own CDN, so the returned media id - not the source URL - is the
// durable handle; a cj_reimaged marker (not a URL match) prevents re-adding.
const CREATE_MEDIA = `mutation pawscoutCreateMedia($productId: ID!, $media: [CreateMediaInput!]!) {
  productCreateMedia(productId: $productId, media: $media) {
    media { ... on MediaImage { id } }
    mediaUserErrors { field message }
  }
}`;

const TAGS_ADD = `mutation pawscoutTagsAdd($id: ID!, $tags: [String!]!) {
  tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
}`;

/** Owner worklist: an all-overlay product whose supplier gallery also has no
 *  clean shot (or that carries no cj-pid mapping). Filter this tag in Shopify
 *  admin to find the products that need a real image sourced by hand. */
export const NEEDS_IMAGE_TAG = 'needs-clean-image';

/** The universal CJ product-id mapping: both the worker import and the legacy
 *  scripts app tag every CJ-sourced product `cj-pid-<pid>`. */
export function cjPidFromTags(tags: string[] | undefined): string | null {
  for (const t of tags ?? []) {
    if (typeof t === 'string' && t.startsWith('cj-pid-')) {
      const pid = t.slice('cj-pid-'.length).trim();
      if (pid) return pid;
    }
  }
  return null;
}

// Bump when the vision logic changes meaning (v1 only reordered the hero; v2
// also DROPS incongruent images; v3 also drops PROMOTIONAL-OVERLAY images -
// baked-in marketing/price banners, watermarks, heavy borders - that the
// shopping feed disapproves) so every product is re-checked once under the new
// rules instead of being skipped by a stale cached signature.
const VET_VERSION = 'v3';

/**
 * Order-independent fingerprint of a product's media set, prefixed with the
 * vetting-logic version. Reordering (which the sweep itself does) leaves the
 * hash unchanged; adding/removing an image, or bumping VET_VERSION, changes it.
 * Stored in the pawscout.hero_sig metafield so the sweep can skip a product it
 * has already vision-checked at this exact media state under this logic - the
 * spend saver. A VET_VERSION bump invalidates all cached signatures once.
 */
export function mediaSignature(mediaIds: string[]): string {
  const s = [...mediaIds].sort().join(',');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `${VET_VERSION}:${(h >>> 0).toString(16)}`;
}

/**
 * Maintenance sweep (vision): re-pick the hero image for already-imported
 * products and promote it to the featured slot when CJ's first image isn't the
 * best representation of the title (e.g. a "set" whose default shot is one
 * component). Best-effort per product; one bad product never aborts the run.
 * `pickHero` is injected (same closure the import path uses) for testability.
 *
 * Batched (offset/limit) so each call finishes well inside a request's time
 * budget - the console loops with `next` for progress; the cron drains it.
 */
export async function reconcileHeroImages(
  store: TenantStore,
  admin: AdminGraphql,
  _cfg: TenantConfig,
  pickHero: (title: string, imageUrls: string[]) => Promise<HeroPick>,
  opts: { offset?: number; limit?: number } = {}
): Promise<{ scanned: number; fixed: number; total: number; next: number | null }> {
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = opts.limit ?? 8;
  const all = (await store.listImportedLinks(500)).filter((l) => l.shopify_product_id);
  const total = all.length;
  const links = all.slice(offset, offset + limit);
  let scanned = 0;
  let fixed = 0;
  for (const link of links) {
    scanned++;
    try {
      const data = await admin(PRODUCT_MEDIA, { id: link.shopify_product_id }) as {
        product?: {
          title?: string;
          featuredMedia?: { id?: string } | null;
          metafield?: { value?: string } | null;
          media?: { nodes?: { id?: string; image?: { url?: string } }[] };
        };
      };
      const p = data.product;
      // Title-length cap (independent of the image checks below): Google truncates
      // a title past MAX_TITLE_LEN ("Value truncated [title]"). Fix an over-long
      // one in place, whatever the image count or vet state.
      const curTitle = p?.title ?? '';
      const capped = capTitle(curTitle);
      if (capped && capped !== curTitle) {
        const u = await admin(UPDATE_DESC, { input: { id: link.shopify_product_id, title: capped } }) as {
          productUpdate?: { userErrors?: { message: string }[] };
        };
        if (!(u.productUpdate?.userErrors ?? []).length) fixed++;
      }
      const nodes = (p?.media?.nodes ?? []).filter(
        (n): n is { id: string; image: { url: string } } => !!n?.id && !!n?.image?.url
      );
      if (nodes.length < 2) continue;
      const sig = mediaSignature(nodes.map((n) => n.id));
      if (p?.metafield?.value === sig) continue; // already vision-checked at this media state (sig carries VET_VERSION) - no LLM call
      const hero = await pickHero(p?.title ?? '', nodes.map((n) => n.image.url));
      if (!hero.ok) continue; // couldn't decide (LLM down/failed) - don't cache, retry next run
      // All-overlay set: deleting overlays here would strip the gallery toward a
      // single still-overlaid image, and recording a signature would make the
      // catalog re-image sweep skip it. Leave it entirely for that sweep, which
      // injects a clean supplier shot (no delete). Don't record the signature.
      if (hero.heroClean === false) continue;

      // 1) Delete incongruent media (wrong animal vs title, etc.) so it never
      // shows in the store. Never empties the gallery; the hero is never dropped.
      const dropIds = [...new Set((hero.drop ?? []).filter((i) => i >= 0 && i < nodes.length).map((i) => nodes[i].id))];
      if (dropIds.length && dropIds.length < nodes.length) {
        const d = await admin(DELETE_MEDIA, { productId: link.shopify_product_id, mediaIds: dropIds }) as {
          productDeleteMedia?: { mediaUserErrors?: { message: string }[]; userErrors?: { message: string }[] };
        };
        const derrs = [...(d.productDeleteMedia?.mediaUserErrors ?? []), ...(d.productDeleteMedia?.userErrors ?? [])];
        if (derrs.length) throw new Error(derrs.map((e) => e.message).join('; '));
        fixed++;
      }
      // 2) Promote the hero (by media id - valid even after deletions).
      if (hero.index !== null && hero.index < nodes.length && !dropIds.includes(nodes[hero.index].id) && p?.featuredMedia?.id !== nodes[hero.index].id) {
        const r = await admin(REORDER_MEDIA, { id: link.shopify_product_id, moves: [{ id: nodes[hero.index].id, newPosition: '0' }] }) as {
          productReorderMedia?: { mediaUserErrors?: { message: string }[]; userErrors?: { message: string }[] };
        };
        const errs = [...(r.productReorderMedia?.mediaUserErrors ?? []), ...(r.productReorderMedia?.userErrors ?? [])];
        if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
        if (!dropIds.length) fixed++;
      }
      // Record the check against the KEPT media set so the next run (which sees
      // the reduced gallery) skips it - no re-vision after a clean pass.
      const keptSig = mediaSignature(nodes.map((n) => n.id).filter((id) => !dropIds.includes(id)));
      await admin(SET_HERO_SIG, { mf: [{ ownerId: link.shopify_product_id, namespace: 'pawscout', key: 'hero_sig', type: 'single_line_text_field', value: keptSig }] });
    } catch (e) {
      console.warn(`hero-image reconcile failed for ${link.cj_pid}: ${(e as Error).message}`);
    }
  }
  return { scanned, fixed, total, next: offset + limit < total ? offset + limit : null };
}

export interface CatalogImageResult {
  scanned: number; titleFixed: number; reordered: number; reimaged: number; worklisted: number;
  nextCursor: string | null;
}

/** Injected hero picker (the same closure the import path builds), extended with
 *  the optional larger cap the CJ re-pick needs. */
export type PickHeroFn = (title: string, urls: string[], opts?: { maxImages?: number }) => Promise<HeroPick>;

/**
 * Full-catalog image/title reconcile (vision) - the sibling of reconcileHeroImages
 * that walks the ENTIRE live Shopify catalog by cursor, not just the ~worker-tracked
 * product_links. Its job is to clear Google Merchant "promotional overlay on image"
 * and "value truncated [title]" across the bulk-imported catalog:
 *
 *   1) capTitle in place (fixes truncated titles) - always, cheap, no vision.
 *   2) If a clean product photo exists in the CURRENT gallery, promote it to the
 *      primary slot (Google keys the overlay disapproval on the PRIMARY image only).
 *   3) If the current gallery is ALL overlays (no clean shot), re-fetch the FULL
 *      supplier gallery via the cj-pid tag and inject a clean shot the import
 *      missed (CJ buries the clean one past the import's #8 cap). A cj_reimaged
 *      marker makes this once-only; the next pass promotes the now-present clean
 *      image to primary and records the signature.
 *   4) If neither the gallery nor the supplier has a clean shot (or there is no
 *      cj-pid), tag `needs-clean-image` so the owner can source one by hand.
 *
 * NO deletes - unattended deletion across thousands of live products is the wrong
 * blast radius; promote/add only. Idempotent + resumable via the pawscout.hero_sig
 * fingerprint: a product already handled at its current media state costs one cheap
 * catalog read and no vision call. One page per call; the caller loops with
 * nextCursor and the nightly stage drains it against the deadline. Best-effort per
 * product; one failure never aborts the page.
 */
export async function reconcileCatalogImages(
  admin: AdminGraphql,
  cj: Pick<CjClient, 'detail'> | null,
  pickHero: PickHeroFn,
  opts: { after?: string | null; pageSize?: number } = {}
): Promise<CatalogImageResult> {
  const page = await admin(CATALOG_PAGE, { cursor: opts.after ?? null }) as {
    products?: {
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
      nodes?: {
        id: string; title?: string; tags?: string[];
        featuredMedia?: { id?: string } | null;
        heroSig?: { value?: string } | null;
        reimaged?: { value?: string } | null;
        media?: { nodes?: { id?: string; image?: { url?: string } }[] };
      }[];
    };
  };
  const nodes = page.products?.nodes ?? [];
  const pageInfo = page.products?.pageInfo ?? {};
  const nextCursor = pageInfo.hasNextPage ? (pageInfo.endCursor ?? null) : null;
  let scanned = 0, titleFixed = 0, reordered = 0, reimaged = 0, worklisted = 0;

  const setMeta = (id: string, key: string, value: string) =>
    admin(SET_HERO_SIG, { mf: [{ ownerId: id, namespace: 'pawscout', key, type: 'single_line_text_field', value }] });

  for (const p of nodes) {
    scanned++;
    const id = p.id;
    try {
      // 1) Title cap - independent of any image work.
      const curTitle = p.title ?? '';
      const capped = capTitle(curTitle);
      if (capped && capped !== curTitle) {
        const u = await admin(UPDATE_DESC, { input: { id, title: capped } }) as { productUpdate?: { userErrors?: { message: string }[] } };
        if (!(u.productUpdate?.userErrors ?? []).length) titleFixed++;
      }

      const media = (p.media?.nodes ?? []).filter(
        (n): n is { id: string; image: { url: string } } => !!n?.id && !!n?.image?.url
      );
      if (media.length < 2) continue; // single/no image: nothing to reorder; leave as-is
      const sig = mediaSignature(media.map((n) => n.id));
      if (p.heroSig?.value === sig) continue; // already vetted at this media state

      // Judge the WHOLE fetched gallery (the page query caps media at 15) so a
      // clean shot appended by a prior pass's CJ re-image is always seen here and
      // promoted, never stranded past a smaller cap.
      const pick = await pickHero(p.title ?? '', media.map((n) => n.image.url), { maxImages: 15 });
      if (!pick.ok) continue; // LLM down/failed - don't record; retry next pass

      if (pick.heroClean !== false) {
        // A clean shot exists in the current gallery - make it primary if it isn't.
        if (pick.index !== null && pick.index < media.length && p.featuredMedia?.id !== media[pick.index].id) {
          const r = await admin(REORDER_MEDIA, { id, moves: [{ id: media[pick.index].id, newPosition: '0' }] }) as {
            productReorderMedia?: { mediaUserErrors?: { message: string }[]; userErrors?: { message: string }[] };
          };
          const errs = [...(r.productReorderMedia?.mediaUserErrors ?? []), ...(r.productReorderMedia?.userErrors ?? [])];
          if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
          reordered++;
        }
        await setMeta(id, 'hero_sig', sig);
        continue;
      }

      // All-overlay gallery: try to inject a clean supplier shot the import missed.
      const cjPid = cjPidFromTags(p.tags);
      const alreadyReimaged = !!p.reimaged?.value;
      if (cjPid && cj && !alreadyReimaged) {
        const detail = await cj.detail(cjPid).catch(() => null);
        const cjImgs = (detail?.images ?? []).filter((u): u is string => typeof u === 'string' && !!u);
        if (cjImgs.length) {
          const cjPick = await pickHero(p.title ?? '', cjImgs, { maxImages: 16 });
          if (cjPick.ok && cjPick.heroClean) {
            const url = cjImgs[cjPick.index ?? 0];
            const c = await admin(CREATE_MEDIA, { productId: id, media: [{ originalSource: url, alt: capTitle(p.title ?? ''), mediaContentType: 'IMAGE' }] }) as {
              productCreateMedia?: { media?: { id?: string }[]; mediaUserErrors?: { message: string }[] };
            };
            const cerrs = c.productCreateMedia?.mediaUserErrors ?? [];
            if (!cerrs.length) {
              await setMeta(id, 'cj_reimaged', '1'); // once-only; next pass promotes the now-present clean image
              reimaged++;
              // Do NOT record hero_sig: the media set changed, so the next pass
              // re-vets the enlarged gallery, finds the clean shot, and promotes it.
              continue;
            }
          }
        }
      }

      // No clean shot anywhere (or no cj-pid): surface for a hand-sourced image.
      await admin(TAGS_ADD, { id, tags: [NEEDS_IMAGE_TAG] });
      await setMeta(id, 'hero_sig', sig); // nothing more to do here - stop re-vetting
      worklisted++;
    } catch (e) {
      console.warn(`catalog-image reconcile failed for ${id}: ${(e as Error).message}`);
    }
  }
  return { scanned, titleFixed, reordered, reimaged, worklisted, nextCursor };
}

export const PRODUCT_DESC = `query pawscoutDesc($id: ID!) { product(id: $id) { title descriptionHtml } }`;

export const UPDATE_DESC = `mutation pawscoutDescSet($input: ProductInput!) {
  productUpdate(input: $input) { product { id } userErrors { field message } }
}`;

/**
 * True when a description still carries raw supplier copy that must not ship:
 * hotlinked CJ images, CJ editor artifacts, supplier shipping/refund policy, or
 * CJ boilerplate headings. Clean (LLM-rewritten) descriptions match none of these.
 */
export function needsDescriptionRewrite(html: string): boolean {
  return /cjdropshipping|data-src=|data-uploadossfail|cj-description|working days|business days|returns? and refunds?|\brefunds?\b|packing list|applicable object|keywords:/i.test(html);
}

/**
 * Maintenance sweep: rewrite legacy/raw product descriptions into clean,
 * claim-safe copy. Only products whose current description still smells of raw
 * CJ text are touched (so already-clean listings cost no LLM calls). `rewrite`
 * is injected for testability. One product's failure never aborts the run.
 *
 * Batched (offset/limit) so each call finishes inside a request's time budget -
 * the console loops with `next` for progress; the cron drains it.
 */
export async function reconcileDescriptions(
  store: TenantStore,
  admin: AdminGraphql,
  _cfg: TenantConfig,
  rewrite: (title: string, rawHtml: string) => Promise<string | null>,
  opts: { offset?: number; limit?: number } = {}
): Promise<{ scanned: number; rewritten: number; total: number; next: number | null }> {
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = opts.limit ?? 8;
  const all = (await store.listImportedLinks(500)).filter((l) => l.shopify_product_id);
  const total = all.length;
  const links = all.slice(offset, offset + limit);
  let scanned = 0;
  let rewritten = 0;
  for (const link of links) {
    scanned++;
    try {
      const data = await admin(PRODUCT_DESC, { id: link.shopify_product_id }) as {
        product?: { title?: string; descriptionHtml?: string };
      };
      const html = data.product?.descriptionHtml ?? '';
      if (!needsDescriptionRewrite(html)) continue;
      const clean = await rewrite(data.product?.title ?? '', html);
      if (!clean) continue;
      const r = await admin(UPDATE_DESC, { input: { id: link.shopify_product_id, descriptionHtml: clean } }) as {
        productUpdate?: { userErrors?: { message: string }[] };
      };
      const errs = r.productUpdate?.userErrors ?? [];
      if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
      rewritten++;
    } catch (e) {
      console.warn(`description reconcile failed for ${link.cj_pid}: ${(e as Error).message}`);
    }
  }
  return { scanned, rewritten, total, next: offset + limit < total ? offset + limit : null };
}

const PRODUCT_TITLE = `query pawscoutTitle($id: ID!) { product(id: $id) { title } }`;

/**
 * Category re-audit (LLM-free): files an imported product under the SINGLE
 * collection its title unambiguously signals (`signaledCategory`) when that
 * differs from where it sits - and ALSO assigns an ORPHAN (a product in no
 * mapped collection) the same way, so an import that arrived without a
 * collection tag doesn't stay invisible in nav. Conservative: a product with
 * mixed or no signal is left exactly where it is (an orphan with no signal
 * stays orphaned), so this never fights a reasonable LLM placement. Add-ons are
 * never filed. Batched; one product's failure never aborts the run.
 */
export async function reconcileCategories(
  store: TenantStore,
  admin: AdminGraphql,
  cfg: TenantConfig,
  opts: { offset?: number; limit?: number } = {}
): Promise<{ scanned: number; moved: number; total: number; next: number | null }> {
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = opts.limit ?? 25;
  const all = (await store.listImportedLinks(500)).filter((l) => l.shopify_product_id);
  const total = all.length;
  const links = all.slice(offset, offset + limit);
  let scanned = 0;
  let moved = 0;
  for (const link of links) {
    scanned++;
    try {
      const current = link.category;
      if (current === ADDON_CATEGORY) continue; // hidden add-on lane - never auto-file into a browse collection
      // The collection it currently sits in, IF that's a real mapped collection.
      // Orphans (no category) and products in an unmapped/removed lane have none.
      const mappedCurrent = current && cfg.collectionMap[current] ? current : null;
      const data = await admin(PRODUCT_TITLE, { id: link.shopify_product_id }) as { product?: { title?: string } };
      const signaled = signaledCategory(data.product?.title ?? '');
      if (!signaled || !cfg.collectionMap[signaled] || signaled === mappedCurrent) continue; // no clear target, or already correct
      // Move: drop the old collection tag first. Assign (orphan): nothing to drop.
      if (mappedCurrent) await setProductTags(admin, link.shopify_product_id!, [cfg.collectionMap[mappedCurrent].tag], false);
      await setProductTags(admin, link.shopify_product_id!, [cfg.collectionMap[signaled].tag], true);
      await store.putLink({ cjPid: link.cj_pid, state: 'imported', category: signaled });
      moved++;
    } catch (e) {
      console.warn(`category reconcile failed for ${link.cj_pid}: ${(e as Error).message}`);
    }
  }
  return { scanned, moved, total, next: offset + limit < total ? offset + limit : null };
}
