# Pricing sync (Build 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every size of every live product carries its own nightly-refreshed delivery cost, every price computed from supplier numbers uses it, the profit agent follows cost both ways when there is no market price, and search cards can drop their price.

**Architecture:** One new module, `src/variant-freight.ts`, owns per-size freight: the reader (`freightForVariant`), the writer (`setVariantFreight`), the quoting loop, a short D1 cache and the route-rate fallback. A new resumable nightly stage `variant-freight` refreshes the stored figures before `store-inventory`, which then writes per-size landed cost into Shopify; the profit agent reprices from that cost. Every other price site (import, admission, origin backfill, preview, inbox offers, booking check) switches to the same helpers.

**Tech Stack:** TypeScript, Cloudflare Workers, D1, Vitest with `@cloudflare/vitest-plugin` (`cloudflare:test` env), Shopify Admin GraphQL, CJ API.

**Spec:** `docs/superpowers/specs/2026-12-02-pricing-sync-design.md` (owner approved 2026-12-02). Read it first; this plan cites its sections as "spec 1" to "spec 7".

## Global Constraints

- No em or en dashes anywhere, code, comments, tests or commit messages (`sanitizeOutbound` exists for runtime text; source is checked by hand: `LC_ALL=C.UTF-8 grep -nP "[\x{2013}\x{2014}]" <files>` must print nothing).
- CJ pacing: one call per `CJ_CALL_GAP_MS` = 1100 ms. Every new CJ loop takes an injectable `pause` so tests pass `async () => undefined`.
- A failed or missing quote never lowers a cost or a price: unknown keeps the last known figure.
- The new stage writes data only (`store.updateWarehouseDetail`), never prices, stock or status.
- `freightUsd` keeps meaning "product-level figure" and is the fallback for any size without its own figure.
- Destination for every quote in this build is `'GB'`.
- Gate before every commit: `npm run typecheck`, `npm run lint`, the task's tests; `aramid check --staged`; never `--no-verify`. Push after every commit (standing rule).
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Deploy: `npm run deploy -- --env staging` only. Production is the owner's go, not part of this plan.
- Design for the whole catalogue: no per-product data fixes.

## Review Focus

1. **Origin changes overnight and every quote fails** (UK stock runs out, CN quotes time out). Expected: the stored origin and figures stay as they were; the product is retried next night. Writing the new origin over old-origin figures would make the booking check carry a figure from the wrong warehouse. Test: Task 4, `keeps the stored origin and figures when the origin moved but nothing could be quoted`.
2. **A size added at CJ after the last refresh** (its vid is in the fresh detail but not in `variantFreightUsd`). Expected: costed on `freightUsd`, which is the highest per-size figure, never on 0. Test: Task 5, `costs a size with no own figure on the product figure`.
3. **A legitimate zero quote on a domestic route** (GB to GB, Royal Mail at $0). Expected: 0 is a real figure and is used, not treated as missing. Test: Task 1, `freightForVariant accepts 0`.
4. **The stage is cut off by its deadline mid-catalogue.** Expected: it returns the next product offset, the next tick resumes there, and finished products are not quoted again. Test: Task 4, `returns the offset of the first unprocessed product at the deadline`.
5. **A product with many sizes opened from a search card.** Expected: the preview quotes at most 3 sizes (cheapest item cost first) so the page opens in about 3 seconds; the other sizes show the highest of those quotes. Test: Task 7, `preview quotes at most 3 sizes`.

---

### Task 1: Per-size freight core (types, reader, writer, quoting loop)

**Files:**
- Modify: `src/cj.ts:142-164` (`CjDetail`)
- Create: `src/variant-freight.ts`
- Test: `tests/variant-freight.test.ts`

**Interfaces:**
- Produces:
  - `CjDetail.variantFreightUsd?: Record<string, number>` and `CjDetail.freightQuotedAt?: string` (spec 1).
  - `freightForVariant(detail: Pick<CjDetail, 'variantFreightUsd' | 'freightUsd'> | null | undefined, vid: string): number | undefined`
  - `withVariantFreight<V extends { vid: string }>(variants: V[], detail: Pick<CjDetail, 'variantFreightUsd' | 'freightUsd'> | null | undefined): (V & { freightUsd?: number })[]`
  - `setVariantFreight(detail: CjDetail, figures: Record<string, number>, quotedAt?: string): CjDetail`
  - `quoteVariantFreight(cj: Pick<CjClient, 'freightEstimate'>, variants: CjVariant[], origin: string, opts?: { known?: Record<string, number>; maxQuotes?: number; pause?: (ms: number) => Promise<void>; canSpend?: () => boolean }): Promise<{ quotes: Record<string, number>; failed: number }>`
  - `export const CJ_CALL_GAP_MS = 1100` (moved here; `src/jobs.ts` imports it instead of its local const).

Rules the code must follow:
- `freightForVariant`: `variantFreightUsd[vid]` when it is a finite number `>= 0`, else `freightUsd` when finite `>= 0`, else `undefined`.
- `withVariantFreight`: each variant gets `freightUsd: freightForVariant(detail, v.vid)` (key omitted when undefined).
- `setVariantFreight` replaces, never merges: `variantFreightUsd` = `figures` restricted to vids present in `detail.variants`; when that is non-empty, `freightUsd` = its max, otherwise `freightUsd` and `variantFreightUsd` are left as they were. `freightQuotedAt` is set only when `quotedAt` is given.
- `quoteVariantFreight` walks variants sorted by `sellPriceUsd` ascending, skips `vid` empty or `'default'` and vids already in `known`, stops at `maxQuotes` new attempts or when `canSpend()` is false, calls `pause(CJ_CALL_GAP_MS)` before EVERY call (callers usually made a CJ call just before, such as `originsByPid`, and admission's `spend` must count each quote), calls `cj.freightEstimate(vid, origin, 'GB')`, records `priceUsd` for a non-null answer, and counts a null or a throw in `failed`. Default `pause` is a real `setTimeout`.

- [ ] **Step 1: Write the failing tests** in `tests/variant-freight.test.ts` (pure, no D1 needed for this task's describe block):

```ts
describe('freightForVariant', () => {
  it('prefers the size figure', () => expect(freightForVariant({ variantFreightUsd: { a: 4.2 }, freightUsd: 6 }, 'a')).toBe(4.2));
  it('falls back to the product figure', () => expect(freightForVariant({ variantFreightUsd: { a: 4.2 }, freightUsd: 6 }, 'b')).toBe(6));
  it('freightForVariant accepts 0', () => expect(freightForVariant({ variantFreightUsd: { a: 0 }, freightUsd: 6 }, 'a')).toBe(0));
  it('ignores a non-finite or negative size figure', () => expect(freightForVariant({ variantFreightUsd: { a: NaN, b: -1 }, freightUsd: 6 }, 'a')).toBe(6));
  it('is undefined with no figure at all', () => expect(freightForVariant(null, 'a')).toBeUndefined());
});
describe('setVariantFreight', () => {
  it('keeps only current sizes and sets freightUsd to the highest', () => {
    const d = setVariantFreight(detail2('a', 'b'), { a: 3, b: 7, gone: 99 }, '2026-12-03T04:20:00Z');
    expect(d.variantFreightUsd).toEqual({ a: 3, b: 7 });
    expect(d.freightUsd).toBe(7);
    expect(d.freightQuotedAt).toBe('2026-12-03T04:20:00Z');
  });
  it('leaves freight untouched when there is no figure', () => {
    const d = setVariantFreight({ ...detail2('a', 'b'), freightUsd: 5 }, {});
    expect(d.freightUsd).toBe(5); expect(d.freightQuotedAt).toBeUndefined();
  });
});
describe('quoteVariantFreight', () => {
  it('quotes real sizes cheapest first, skips default and known, counts failures', async () => { /* variants c(9), a(2), default, b(5); known {b}; cj fails on c; expect calls ['a','c'], quotes {a}, failed 1 */ });
  it('stops at maxQuotes', async () => { /* 5 sizes, maxQuotes 3 -> 3 calls */ });
  it('stops when canSpend says no', async () => { /* canSpend false after 1 call -> 1 call */ });
  it('pauses before every call', async () => { /* 3 sizes -> pause called 3 times with 1100 */ });
});
```

`detail2(...vids)` is a local fixture: a `CjDetail` whose variants have those vids and `sellPriceUsd` 2, 5, 9 in order.

- [ ] **Step 2: Run and confirm they fail**
Run: `npx vitest run tests/variant-freight.test.ts`
Expected: FAIL, cannot resolve `../src/variant-freight`.

- [ ] **Step 3: Add the two `CjDetail` fields in `src/cj.ts`, write `src/variant-freight.ts`, and replace `const CJ_CALL_GAP_MS = 1100` in `src/jobs.ts:82` with an import from `./variant-freight`.**

- [ ] **Step 4: Run the tests and the type check**
Run: `npx vitest run tests/variant-freight.test.ts && npm run typecheck`
Expected: PASS, no type errors.

- [ ] **Step 5: Commit** `feat(pricing): per-size freight reader, writer and quoting loop`

---

### Task 2: Product-level judges read per-size freight

**Files:**
- Modify: `src/profitability.ts:82-98` (`productNetAfterAds`), `src/affiliate.ts:18-31` (`productAffiliateEligible`)
- Test: `tests/profitability.test.ts`, `tests/affiliate.test.ts`

**Interfaces:**
- Consumes: Task 1 `withVariantFreight` (callers use it; these functions only read the field).
- Produces: both functions accept `variants: { sellPriceUsd: number; freightUsd?: number }[]`; each variant is judged on `v.freightUsd ?? freightUsd ?? 0` (net) and `v.freightUsd ?? freightUsd` (affiliate). Existing call shapes stay valid.

- [ ] **Step 1: Write the failing tests**
  - `productNetAfterAds judges each size on its own freight`: variants `[{ sellPriceUsd: 8, freightUsd: 1 }, { sellPriceUsd: 8, freightUsd: 9 }]`, product freight `undefined`; expect `worstNetGbp` equal to `netAfterAdsGbp(8, 9, pricing, profit).netGbp`.
  - `productAffiliateEligible fails when one heavy size cannot clear the floor`: two sizes at `sellPriceUsd` 10, freight 0.5 and 40; expect `false`, while both at 0.5 expect `true`.
- [ ] **Step 2: Run** `npx vitest run tests/profitability.test.ts tests/affiliate.test.ts`. Expected: the two new tests FAIL (freight per size ignored).
- [ ] **Step 3: Implement** the per-variant fallback in both functions.
- [ ] **Step 4: Run** the same command. Expected: PASS, including all existing tests unchanged.
- [ ] **Step 5: Commit** `feat(pricing): product judges read each size's freight`

---

### Task 3: Route-rate fallback, short quote cache, priced detail

**Files:**
- Modify: `src/sourcing/lane-route.ts:57-65` (replace `overseasCardFreightUsd`), `src/proxy/search.ts` (its one caller, ~612)
- Modify: `src/variant-freight.ts`
- Test: `tests/variant-freight.test.ts` (D1 block, `cloudflare:test` env as in `tests/warehouse-freight.test.ts`), `tests/sourcing-lane-route.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:
  - `routeFreightUsd(store: TenantStore, cfg: TenantConfig, origin: string, dest?: string): Promise<number | undefined>` in `src/sourcing/lane-route.ts`; `dest` defaults to `'GB'`; returns the fresh `cj_logistics` row's `freight_cost_usd` or undefined. `overseasCardFreightUsd` is deleted; its caller uses `routeFreightUsd(store, cfg, 'CN')`.
  - `VARIANT_FREIGHT_CACHE_DAYS = 0.25` (six hours; spans preview to import, spec "Left to the builder").
  - `cachedVariantFreight(store: TenantStore, cj: Pick<CjClient, 'freightEstimate'>, detail: CjDetail, origin: string, opts?: { maxQuotes?: number; pause?: (ms: number) => Promise<void> }): Promise<Record<string, number>>`. Known figures = `detail.variantFreightUsd` only when `detail.origin === origin`, plus the cache entry `vfreight:<pid>:<origin>`; quotes the rest through `quoteVariantFreight`; writes the union back to the cache when anything new was quoted; returns the union.
  - `freightedDetail(store, cj, cfg: TenantConfig, detail: CjDetail, origin: string, opts?: { maxQuotes?: number; pause?: (ms: number) => Promise<void> }): Promise<CjDetail>`. Figures non-empty: `setVariantFreight({ ...detail, origin }, figures)`. Empty: `{ ...detail, origin, freightUsd: detail.freightUsd ?? await routeFreightUsd(store, cfg, origin) }` (spec 4, "My call").

- [ ] **Step 1: Write the failing tests**
  - `cachedVariantFreight reuses a cached quote instead of calling CJ`: first call quotes `a`, `b`; second call with a fresh detail (no stored figures) makes 0 CJ calls and returns the same map.
  - `cachedVariantFreight ignores stored figures from another origin`: detail `origin: 'GB'`, `variantFreightUsd: { a: 1 }`, asked for `'CN'`; expects a CJ call for `a`.
  - `freightedDetail falls back to the route rate when no size can be quoted`: CJ returns null; a seeded `CN -> GB` logistics row with `freight_cost_usd` 6.1; expect `freightUsd` 6.1 and no `variantFreightUsd`.
  - `freightedDetail keeps today's behaviour with no quote and no route`: expect `freightUsd` undefined, `origin` set.
  - In `tests/sourcing-lane-route.test.ts`, rename the existing `overseasCardFreightUsd` cases to `routeFreightUsd(store, cfg, 'CN')` and add one for `'GB'`.
- [ ] **Step 2: Run** `npx vitest run tests/variant-freight.test.ts tests/sourcing-lane-route.test.ts`. Expected: FAIL on missing exports.
- [ ] **Step 3: Implement** the three functions and swap the search caller.
- [ ] **Step 4: Run** the same command plus `npx vitest run tests/search.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(pricing): route-rate fallback and short per-size quote cache`

---

### Task 4: Nightly stage `variant-freight`

**Files:**
- Modify: `src/jobs.ts` (new exported function next to `backfillWarehouseFreight` ~868; stage entry after `warehouse-freight` ~1753)
- Test: `tests/variant-freight-stage.test.ts` (new, harness copied from `tests/warehouse-freight.test.ts`), `tests/daily-chain.test.ts`

**Interfaces:**
- Consumes: Task 1 `quoteVariantFreight`, `setVariantFreight`, `CJ_CALL_GAP_MS`; `chooseOrigin`; `store.listImportedLinks`, `store.getWarehouseProduct`, `store.updateWarehouseDetail`.
- Produces: `refreshVariantFreight(store: TenantStore, cj: CjClient, cfg: TenantConfig, opts?: { offset?: number; deadline?: number; pause?: (ms: number) => Promise<void>; now?: () => number }): Promise<{ next: number | null; products: number; quoted: number; failed: number; noRow: number }>` and `VARIANT_FREIGHT_MAX_MS = 8 * MIN_MS`.

Behaviour (spec 2):
- Links: `listImportedLinks(500)` with a `shopify_product_id`, sorted by `cj_pid` so offsets are stable across ticks. Start at `offset`.
- Before each product: if `now() >= deadline`, return `{ next: index, ... }`.
- No warehouse row: `noRow++`, continue. Unparseable detail: continue.
- `pause(CJ_CALL_GAP_MS)`, then `cj.originsByPid(pid)`; a throw, or no origin with stock above 0: keep everything stored, `failed++`, continue.
- `origin = chooseOrigin({ ...detail, origins }, cfg.floors.stockFloor)`.
- Known figures: `detail.variantFreightUsd` when `origin === detail.origin`, else `{}`.
- Quote every real size: `quoteVariantFreight(cj, detail.variants, origin, { pause })` (no `known`, no cap: every size is re-quoted nightly).
- Figures = known overlaid with new quotes.
- If the origin moved and nothing was quoted: write nothing (Review Focus 1).
- Otherwise `updateWarehouseDetail(pid, JSON.stringify(setVariantFreight({ ...detail, origins, origin }, figures, quotes non-empty ? new Date(now()).toISOString() : undefined)))`.
- End: one log line `variant freight: <products> product(s), <quoted> size quote(s), <failed> failed, <noRow> without a warehouse row`, return `next: null`.

Stage entry: `{ name: 'variant-freight', maxMs: VARIANT_FREIGHT_MAX_MS, async run(ctx, offset, deadline) { const r = await refreshVariantFreight(ctx.store, ctx.cj!, ctx.cfg, { offset, deadline: Math.min(deadline, Date.now() + VARIANT_FREIGHT_MAX_MS - 60_000) }); if (r.next !== null) return r.next; } }`. The 60 s margin keeps the last product inside the stage lease.

- [ ] **Step 1: Write the failing tests**
  - `quotes every real size from the live origin and stores them`: two sizes, CJ quotes 3.1 and 5.4; expect `variantFreightUsd` `{ v1: 3.1, v2: 5.4 }`, `freightUsd` 5.4, `freightQuotedAt` set, `origin` from live origins, and warehouse `stock`/`status` unchanged.
  - `a failed quote keeps that size's last figure`: stored `{ v1: 3, v2: 4 }`, same origin; CJ fails `v2`, quotes `v1` 3.5; expect `{ v1: 3.5, v2: 4 }`, `freightUsd` 4.
  - `drops a size the supplier no longer lists`.
  - `keeps the stored origin and figures when the origin moved but nothing could be quoted`: stored `origin: 'GB'`, live origins `{ CN: 500 }`, CJ fails all; detail unchanged byte for byte.
  - `replaces old-origin figures when the origin moved and quotes came back`: stored GB `{ v1: 0, v2: 0 }`, live CN, quotes 4 and 6; expect `{ v1: 4, v2: 6 }`, `origin: 'CN'`.
  - `an origins read failure leaves the product untouched`.
  - `returns the offset of the first unprocessed product at the deadline`: three products, `now` that crosses the deadline after the first; expect `next: 1`; a second call with `offset: 1` quotes only products 2 and 3.
  - `counts imported links without a warehouse row`.
  - In `tests/daily-chain.test.ts`: `variant-freight runs after warehouse-freight and before store-inventory` (index order in `DAILY_SHOP_STAGES`).
- [ ] **Step 2: Run** `npx vitest run tests/variant-freight-stage.test.ts tests/daily-chain.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `refreshVariantFreight` and the stage entry.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(pricing): nightly per-size freight refresh stage`

---

### Task 5: Stock and cost sync writes per-size landed cost

**Files:**
- Modify: `src/jobs.ts:513-618` (`syncStoreInventory`)
- Test: `tests/jobs.test.ts`

**Interfaces:**
- Consumes: Task 1 `freightForVariant`, `withVariantFreight`; Task 2 judges.
- Produces: no new exports.

Changes (spec 3): keep the parsed stored detail (`stored: CjDetail | null`) instead of only `stored.freightUsd`. For each Shopify variant, `vid = skuToVid.get(v.sku)` and `f = vid ? freightForVariant(stored, vid) : stored?.freightUsd` (finite `>= 0` only). Use `f` in the price-lowering path (`retailPriceGbp(cost, pricing, f)`) and the cost write (`landedCostGbp(cost, pricing, f)`). The freight-unknown guard becomes per size: `f === undefined && current !== '' && landed < current` skips. Affiliate: `productAffiliateEligible(withVariantFreight(eligSource, stored), cfg.pricing, stored?.freightUsd)`.

- [ ] **Step 1: Write the failing tests** (follow the existing `syncStoreInventory` fakes in `tests/jobs.test.ts`):
  - `writes each size's landed cost on its own freight`: stored `variantFreightUsd { v1: 2, v2: 10 }`, both sizes item cost 8; expect the two `updateVariantCosts` entries to equal `landedCostGbp(8, pricing, 2)` and `landedCostGbp(8, pricing, 10)`.
  - `costs a size with no own figure on the product figure`: stored `{ v1: 2 }`, `freightUsd` 10, fresh detail has `v1` and `v3`; `v3` costed at freight 10.
  - `never lowers a size's cost when it has no figure at all`: no stored row; current cost above the item-only landed cost; expect no cost write for that size.
- [ ] **Step 2: Run** `npx vitest run tests/jobs.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command. Expected: PASS, existing sync tests unchanged.
- [ ] **Step 5: Commit** `feat(pricing): nightly sync costs each size on its own freight`

---

### Task 6: Import, admission, origin backfill and preview price per size

**Files:**
- Modify: `src/proxy/import.ts` (`buildPreview` ~62, `confirmAndImport` opts ~172 and freight block ~255-268, profit gate ~337-362, `importProduct` ~437-470), `src/jobs.ts` (admission freight ~1023-1032, `backfillOriginSignatures` ~782-793)
- Test: `tests/import.test.ts`, `tests/jobs.test.ts` (admission), `tests/warehouse-freight.test.ts` (origin backfill cases live with the backfills)

**Interfaces:**
- Consumes: Tasks 1 to 3.
- Produces: `confirmAndImport` opts gains `pause?: (ms: number) => Promise<void>`.

Changes (spec 4):
- `buildPreview`: each variant priced `retailPriceGbp(v.sellPriceUsd, pricing, freightForVariant(detail, v.vid))`.
- `confirmAndImport`: replace the `if (detail.freightUsd === undefined)` block with `detail = await freightedDetail(store, cj, cfg, detail, detail.origin ?? chooseOrigin(detail, cfg.floors.stockFloor), { pause: opts.pause })`, in a try/catch that logs and keeps the detail (never blocks the sale path, as today). The profit gate and competition check use `withVariantFreight(detail.variants, detail)`.
- `importProduct`: price and cost per variant on `freightForVariant(detail, v.vid)`; the affiliate tag uses `productAffiliateEligible(withVariantFreight(variants, detail), cfg.pricing, detail.freightUsd)`.
- Admission (`tryAdmit` block): `quoteVariantFreight(cj, admittedDetail.variants, origin, { pause: async () => { await spend(); }, canSpend: () => cjCalls < maxCjCalls })`, then `setVariantFreight`. Admission does NOT use the route fallback; the import fills any gap.
- `backfillOriginSignatures`: when the detail has no `variantFreightUsd`, quote every size the same way with its `pause`, then `setVariantFreight`.

- [ ] **Step 1: Write the failing tests**
  - `buildPreview prices each size on its own freight` (pure).
  - `confirmAndImport quotes every size and prices each on its own figure`: two sizes, CJ quotes 2 and 9; expect the `productCreate` variants' price and cost to differ by size accordingly and the returned detail to carry `variantFreightUsd`.
  - `confirmAndImport prices an unquoted size on the highest quoted size`: CJ fails the second size; both priced on the first size's figure.
  - `confirmAndImport uses the route rate when no size can be quoted`.
  - `admission stops quoting sizes when the CJ budget is spent`.
  - `origin backfill quotes every size`.
- [ ] **Step 2: Run** `npx vitest run tests/import.test.ts tests/jobs.test.ts tests/warehouse-freight.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command plus every suite that drives `confirmAndImport` (refill, seed lanes, `sourcing-inquiry-import`). Expected: PASS. Existing tests WILL need updating: multi-size fixtures now make one quote per size and get `freightUsd` as the highest size figure, not the first. Update any assertion on a single freight call or the first-size figure, and pass `pause: async () => undefined` from every test caller of `confirmAndImport` so the real 1.1 s gap does not turn into vitest timeouts.
- [ ] **Step 5: Commit** `feat(pricing): import, admission and preview price each size on its own freight`

---

### Task 7: Product preview route and inbox offers

**Files:**
- Modify: `src/index.ts` (`/proxy/product`, ~2222-2275), `src/sourcing/lane-route.ts` (delete `previewDetail`, `OverseasClickPlan.previewFreightUsd`), `src/sourcing/offers.ts:115-133`
- Test: `tests/search.test.ts` (the `previewDetail` cases), `tests/sourcing-offers.test.ts`, `tests/sourcing-inquiry-import.test.ts`

**Interfaces:**
- Consumes: Task 3 `freightedDetail`; `PREVIEW_MAX_QUOTES = 3` and `OFFER_MAX_QUOTES = 3`, exported from `src/variant-freight.ts`.

Changes (spec 4):
- `/proxy/product`: after `overseasClickPlan`, BEFORE starting the background import, `const priced = await freightedDetail(p.store, cj, p.cfg, plan.detail, plan.detail.origin ?? chooseOrigin(plan.detail, p.cfg.floors.stockFloor), { maxQuotes: PREVIEW_MAX_QUOTES })`. Pass `priced` to `confirmAndImport` (it quotes the remaining sizes, reusing the cache) and to `buildPreview`. The overseas preview no longer uses the route rate: delete `previewDetail` and `previewFreightUsd` and their tests, and replace them with one test that an overseas preview is priced on per-size CN quotes.
- `offers.ts`: replace the first-size freight block with `freightedDetail(store, cj, cfg, priced, priced.origin ?? chooseOrigin(priced, cfg.floors.stockFloor), { maxQuotes: OFFER_MAX_QUOTES, pause })`. Prices are `withVariantFreight(...)` mapped through `retailPriceGbp`; the floor check uses `productNetAfterAds(withVariantFreight(...), cfg.pricing, freighted.freightUsd, profit)`.

- [ ] **Step 1: Write the failing tests**
  - `preview quotes at most 3 sizes`: six sizes, a counting CJ fake; exactly 3 `freightEstimate` calls before the response, and the unquoted sizes are priced on the highest of the 3.
  - `offer price is the cheapest size on its own freight`: two sizes, the cheaper item with the heavier freight; `priceGbp` equals the lower of the two per-size retail prices.
  - `offer floor judges each size on its own freight`: a heavy size below the floor with `hardBlock` drops the offer.
- [ ] **Step 2: Run** `npx vitest run tests/search.test.ts tests/sourcing-offers.test.ts tests/sourcing-inquiry-import.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(pricing): preview and inbox offers price each size on its own freight`

---

### Task 8: Booking check carries the matched size's figure

**Files:**
- Modify: `src/fulfil-run.ts:40-50` (`resolveLine`)
- Test: `tests/fulfil-run.test.ts`

**Interfaces:**
- Consumes: Task 1 `freightForVariant`.

Change (spec 5): `pricedFreightUsd = detail.origin === m.origin ? freightForVariant(detail, m.vid) : undefined`. `allowedFreight` is unchanged.

- [ ] **Step 1: Write the failing test** `carries the matched size's freight, not the product figure`: stored `variantFreightUsd { v1: 2, v2: 9 }`, `freightUsd` 9, line SKU of `v1`; the allowance is computed on 2 (a live quote of 5 is held as a mismatch, where the product figure 9 would have let it through).
- [ ] **Step 2: Run** `npx vitest run tests/fulfil-run.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command. Expected: PASS, existing origin-rule tests unchanged.
- [ ] **Step 5: Commit** `feat(fulfil): booking check compares against the size's priced freight`

---

### Task 9: Search cards drop the price on `noprice=1`

**Files:**
- Modify: `src/proxy/search.ts` (`GhostCard.price` optional ~20; new `stripCardPrices`; ghost gate freight in the warehouse ~523-530 and live-feed ~585 branches), `src/index.ts` (`/proxy/search` response ~2210)
- Test: `tests/search.test.ts`, `tests/search-profit-gate.test.ts`

**Interfaces:**
- Consumes: Task 3 `routeFreightUsd`.
- Produces: `stripCardPrices(cards: GhostCard[]): GhostCard[]` returns copies without the `price` key.

Changes (spec 6):
- Route: `const noPrice = c.req.query('noprice') === '1'`; respond with `noPrice ? stripCardPrices(products) : products`. No owner switch.
- Ghost gate only (card prices without the flag stay exactly as today): warehouse branch gates on `stored.freightUsd ?? await routeFreightUsd(store, cfg, stored.origin ?? 'CN')`, memoised per origin within one search; live-feed branch gates on `routeFreightUsd(store, cfg, home)`, read once before the loop.

- [ ] **Step 1: Write the failing tests**
  - `stripCardPrices removes price from ghost and imported cards and keeps every other field`.
  - Route-level, if `tests/search.test.ts` already drives `/proxy/search`: `noprice=1 returns cards with no price; without it cards are unchanged`.
  - `search-profit-gate`: `a live-feed ghost is gated on the route rate`: an item that clears the floor at freight 0 but not at the seeded route rate is hidden.
- [ ] **Step 2: Run** `npx vitest run tests/search.test.ts tests/search-profit-gate.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(search): cards carry no price when the theme asks with noprice=1`

---

### Task 10: Profit agent follows cost both ways with no market price

**Files:**
- Modify: `src/profitability.ts:398-437` (no-market branch of `decideProfitAction`)
- Test: `tests/profitability.test.ts`

**Interfaces:** none new. `LiveVariant.rulePriceGbp` is already supplied by the runner.

The no-market branch, in order (spec 7):
1. Below landed cost: `drop`, unchanged.
2. Every sellable size has `rulePriceGbp > 0`:
   - Cost-plus clears the floor (`worstAtRule >= floor`): set every size to its `rulePriceGbp`. When no size moves by `REPRICE_DEADBAND_GBP` (0.5), return `keep` with reason `already at our cost-plus price, net >= GBP <floor>/unit (no market data)`. Otherwise return `reprice` with reason `<raise|lower> to our cost-plus price GBP <min target> (no market data - our standard markup on real cost), net >= GBP <floor>/unit`; the direction compares the min target with the current from-price.
   - Cost-plus cannot clear the floor: `keep` when `worstNow >= floor` (reason: net clears the floor at its current price and the cost-plus price would not), else `flag` (existing reason). **OWNER QUESTION, open (asked 2026-12-02):** the spec says "a cost-plus price that cannot clear the floor is still a flag"; this keeps a product whose CURRENT price clears the floor instead of flagging it. Do not start this task until the owner answers; if the answer is "flag", this bullet becomes `flag` in both cases.
3. No cost-plus price available: `keep` when `worstNow >= floor`, else `flag`, unchanged.

- [ ] **Step 1: Update and add tests**
  - Rewrite `KEEPS a healthy no-competitor item at its current price` as `LOWERS a healthy no-competitor item to our cost-plus price`: price 30, cost 5, rule 12.99; expect `reprice` to 12.99 and the reason containing `lower`.
  - Add `KEEPS within the 50p dead band`: price 13.20, rule 12.99; expect `keep`.
  - Add `KEEPS a floor-clearing price when cost-plus would not clear the floor`.
  - Add `low-confidence market with a rule price follows cost`: confidence `low`, price 30, rule 12.99; expect `reprice`.
  - Keep `RAISES a thin no-competitor item ...`, `FLAGS ... cannot clear the floor`, `DROPS ... below landed cost` and `LOW-confidence ... (keeps a >= GBP2 item, no reprice)` (no rule price there) passing unchanged.
- [ ] **Step 2: Run** `npx vitest run tests/profitability.test.ts tests/profit-agent.test.ts`. Expected: the rewritten and new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(profit): no market price means the price follows cost both ways`

---

### Task 11: Whole-branch gate, PR, staging

- [ ] **Step 1: Full gate.** Run `npm run typecheck`, `npm run lint`, and `npx vitest run > "$TEMP/vitest.log" 2>&1; echo rc=$?` (read `rc` directly, never through a pipe). Expected: all three exit 0.
- [ ] **Step 2: Dash check.** `LC_ALL=C.UTF-8 grep -rnP "[\x{2013}\x{2014}]" src tests docs/superpowers/plans/2026-12-02-pricing-sync.md`. Expected: no output.
- [ ] **Step 3: Graph impact check.** `python -P -m graphite impact src/variant-freight.ts` and `python -P -m graphite impact src/profitability.ts`; read every flagged call site not covered by a task above, and report any that remain.
- [ ] **Step 4: PR.** Push `feat/pricing-sync`, open a PR to `master` linking the spec and this plan, and wait for CI to go green.
- [ ] **Step 5: Staging.** `npm run deploy -- --env staging` (needs no go). Expected: the guarded script reports success and `/healthz` on staging reports the branch commit.
- [ ] **Step 6: Stop for the owner.** Report the PR, CI and staging results. Merge and production deploy wait for the owner's go. After production, the spec's "How we will know it works" checks run the next morning (D1: every live product has `variantFreightUsd` for every real size and a fresh `freightQuotedAt`; the profit agent's pass log shows re-judged products with no oscillation).

**Out of this repo:** the theme change (render supplier cards with no price and send `noprice=1`) lives in the demo-store2 theme repo and is a separate change after this build is live.
