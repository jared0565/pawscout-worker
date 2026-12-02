# Pricing sync (Build 2): design

Date: 2026-12-02. Status: approved by the owner 2026-12-02.

## Intent

Every customer-facing price must follow the supplier's live numbers, put
through PawScout's own profit formula. Owner words: "all numbers must be
synced live with suppliers"; "UK orders from UK says free delivery. But the
customer facing cost is using PawScout formula for profitable transaction".

The customer never pays a separate delivery charge on a UK order. Delivery
cost is inside the price, so a price is only right when the delivery cost
inside it is current.

## What is wrong today (measured 2026-12-02 on production D1 and the code)

- Item cost already syncs every night: `syncStoreInventory` reads fresh CJ
  variant prices and writes landed cost into each Shopify variant's cost. The
  profit agent (`runProfitAgentSweep`, every 15 minutes, 8 products a pass)
  prices each size from that Shopify cost (`costPlusPriceGbp(v.costGbp)`,
  `src/profitability.ts` ~510). So cost into Shopify is the single feed for
  shelf prices.
- Delivery cost (freight) is NOT synced. It is quoted once, at import, on the
  product's FIRST size only (`variants[0]`, `src/proxy/import.ts` ~257), and
  stored as one `freightUsd` on `warehouse_products.detail`. Nothing ever
  refreshes it: `backfillWarehouseFreight` and `backfillOriginSignatures` only
  fill a MISSING figure. Every size of the product is costed and priced on the
  first size's delivery cost, however different its weight.
- The nightly sync already quotes freight on each product's first size when
  stock is known (for the delivery-days metafield, `src/jobs.ts` ~620-642)
  and throws the price away. Warehouse admission (`src/jobs.ts` ~1023) and
  the origin backfill (~782) also capture freight on the first size only.
- The stored dispatch origin is never refreshed. The sync works out the live
  origin (`src/jobs.ts` ~528) but does not save it; the backfills only fill a
  missing origin. Booking (`matchVariant`, `src/fulfil-run.ts` ~28) books from
  the stored origin.
- The profit agent does NOT carry every cost change into the price
  (`decideProfitAction`, `src/profitability.ts` ~341-438). With a market price
  (29 of 41 live products, production D1 2026-12-02) the price follows the
  competitor, and cost only decides whether the product still clears the
  floor. With no market price (12 of 41) it keeps any price that clears the
  floor, raises to cost-plus only when the floor is crossed, and never lowers.
- Search supplier cards price three different ways: stored freight (warehouse
  branch), no freight at all (live-feed branch, `src/proxy/search.ts` ~590),
  and the China route rate (overseas branch). None of them is the price the
  product would actually get.
- Inbox sourcing offers (`src/sourcing/offers.ts` ~118) price every size on
  the first size's freight, like the import.
- Live catalogue: 41 products, 88 sizes (CN 60, GB 27, 1 unknown origin).
  Stored sizes carry no weight, so sizes cannot be grouped by weight from
  stored data: each size needs its own quote.

## Decisions (owner, 2026-12-02)

1. A nightly refresh of each live product's delivery cost, per size, feeding
   the cost, so the profit agent carries rises and falls into the price (and
   flags a product that can no longer clear the floor). Approved.
2. Search supplier cards show NO price. The price first appears when the
   product page is opened.
3. Approach A (below): a separate nightly stage, just before the stock and
   cost sync.
4. Kept as is: the booking-time live freight check (`src/fulfil-run.ts`).

## Approaches considered

- **A. Separate nightly stage before the stock and cost sync. CHOSEN.** Quotes
  every size of every live product and stores the figures; the sync that
  follows writes per-size cost. Own retry, own time budget, own log line; the
  chain's cursor already resumes an interrupted stage. A slow supplier night
  delays only this stage.
- B. Fold the quotes into `syncStoreInventory`. Fewer parts, but the longest
  nightly stage grows by ~100 s now and more as the catalogue grows, and a
  slow freight API holds up stock updates.
- C. A rolling slice every 15 minutes. Gentler on CJ, but the owner approved
  nightly, and "tonight's prices are on tonight's costs" stops being true.

## Goals

- Every size of every live product carries its own delivery cost, refreshed
  nightly, from the product's current dispatch origin (read live) to GB.
- Shopify cost per size = item cost + that size's delivery cost (landed,
  existing `landedCostGbp`). The profit agent then moves the shelf price, as
  today, with no change to its rules.
- Every place that computes a price from supplier numbers uses the per-size
  figure: the import, the product preview, inbox sourcing offers, the
  admission gates, affiliate eligibility.
- Search supplier cards carry no price once the theme asks for that.

## Non-goals

- No change to the profit agent's floors, cadence or config, and no change to
  its market-price branch. Its no-market branch changes as in section 7.
- No change to the pricing formula or `cfg.pricing`.
- No Shopify CarrierService; checkout still charges no UK delivery.
- No change to the booking-time check's tolerance or hold logic.
- No non-GB destination pricing (UK is the priced market; the booking check
  uses the route rate elsewhere, as today).
- Not making the delivery-days metafield reuse the new quotes (possible later
  saving of ~41 calls a night; out of scope to keep this build small).

## Anti-goals (would make it a failure even if it runs)

- A failed or missing quote LOWERS a cost or price. Unknown must keep the last
  known figure, exactly like the existing freight-unknown guard.
- The new stage and the profit agent fight (sawtooth). The stage writes data,
  not prices; prices stay with the profit agent alone.
- A search card shows a blank, "£0", "£NaN" or broken layout because the
  worker dropped the price before the theme was ready.
- A per-person or per-product patch. Every rule applies to the whole
  catalogue.

## Design

### 1. Per-size delivery cost on the stored detail

`CjDetail` (`src/cj.ts`) gains:

- `variantFreightUsd?: Record<string, number>`: vid to cheapest USD freight
  for one unit, from `origin` to GB.
- `freightQuotedAt?: string`: ISO time of the last successful refresh.

`freightUsd` stays and keeps meaning "the product-level figure". It is the
fallback for any size without its own quote (a new size, a failed quote,
a legacy row). One helper is the only reader of freight for a size:

`freightForVariant(detail, vid): number | undefined` returns
`variantFreightUsd[vid]` when it is a finite number >= 0, else `freightUsd`.

Every current reader of `detail.freightUsd` that prices or costs a SIZE moves
to this helper. Readers that judge the whole product (net-after-ads floor,
affiliate eligibility) judge each size on its own figure, so the worst size
decides, as they already do for item cost.

### 2. The nightly stage `variant-freight`

New stage in the shop stage list, placed after `warehouse-freight` and
before the market seed lanes and `store-inventory`, so the same night's sync
writes the new costs.

For each imported link with a Shopify product and a warehouse row:

1. Read the stored detail and the live stock by origin
   (`cj.originsByPid`, one call). Origin = `chooseOrigin` on the live origins.
   If that read fails, keep the stored origin and stored figures for this
   product tonight (no quotes on a guessed origin). **My call:** the live
   origin is saved back to the stored detail, so the booking also ships from
   where the stock is now, and the priced-freight origin rule at booking
   compares like with like.
2. For each size with a real vid (not `default`): `cj.freightEstimate(vid,
   origin, 'GB')`, paced at `CJ_CALL_GAP_MS`.
3. A quote that returns a price replaces that size's figure. A failure or
   null keeps the old figure. A size no longer in the detail is dropped.
4. Write back with `store.updateWarehouseDetail` (detail-only; never touches
   stock or status). Set `freightQuotedAt` only when at least one size was
   quoted. Also set `freightUsd` to the highest per-size figure, so every
   product-level fallback is conservative (never prices a heavy size on a
   light size's freight).
5. Resumable: checkpoints a product offset through the chain cursor (`off`),
   like the catalogue-walking sweeps, so a large catalogue spreads over ticks
   without re-quoting finished products. Budget: `maxMs` 8 minutes per
   invocation.

Cost: one call per product for origins plus one per size. Today 129 calls,
about 2.5 minutes.

Products with no warehouse row are skipped and counted in the stage's log
line (the sync already has no stored freight for them; this build does not
change that).

### 3. The stock and cost sync

`syncStoreInventory` reads per-size freight with `freightForVariant` from the
stored detail, for:

- the cost write (`costUpdates`): landed cost per size on that size's figure;
- the price-lowering path (only when the profit agent does not own prices):
  rule price per size on that size's figure;
- affiliate eligibility.

The existing freight-unknown guard is kept per size: when a size has no
figure at all (neither its own nor the product's), its cost is never lowered.

### 4. Import, preview and inbox offers

- `confirmAndImport` (`src/proxy/import.ts`), warehouse admission
  (`tryAdmit`) and the origin backfill: when the detail has no per-size
  figures, quote every size (not just `variants[0]`) before the admission
  gates.
- **My call, a new product with failed quotes:** a size whose quote fails is
  priced on the highest quoted size of the same product. If no size could be
  quoted, the synced route rate from that origin to GB is used (a measured
  figure, better than today's no freight at all). If neither exists, the
  import behaves as today. Prices, costs, the net-after-ads gate, the market check
  and the affiliate tag all use the per-size figure.
- The product preview (`/proxy/product`, `buildPreview`): the page a shopper
  opens from a supplier card. It shows the price the product will get: the
  same per-size quotes as the import. The quotes are cached briefly (search
  cache, keyed by pid and origin) so the background import reuses them and
  the preview and the real product page agree. **My call, preview wait:**
  the preview quotes at most 3 sizes (lowest item cost first, which sets the
  "from" price); other sizes use the highest of those quotes until the import
  quotes them all. That keeps the wait to about 3 seconds. The overseas
  preview quotes CN to GB per size the same way; the single route rate it uses
  today only existed to match the card's price, and cards no longer carry one.
- Inbox sourcing offers (`src/sourcing/offers.ts`): same per-size quotes
  (via the same cache) for the offered price and the profit floor.

### 5. Booking-time check

`resolveLine` carries the matched SIZE's priced figure
(`freightForVariant(detail, m.vid)`) instead of the product figure. The
origin rule stays: only a figure measured from the origin the line ships from
is carried. `allowedFreight` is unchanged.

### 6. Search cards without a price

The worker drops `price` from supplier cards (all three branches, ghost and
imported) only when the theme asks: a query flag (`noprice=1`) the theme
sends once it renders a priceless card. Absent the flag, cards keep today's
price, so the worker can ship first and nothing looks broken.

- No owner switch is needed (unlike `overseas=1`): a visitor setting the flag
  only hides prices from themselves.
- The card type's `price` becomes optional; with the flag it is omitted.
- `ghostCardClearsFloor` still decides which ghosts appear, using the best
  figure available (stored product figure, else the route rate). That is an
  internal gate, never shown.

**Theme side (separate change, in the theme repo, not this build):** render
supplier cards with no price and send `noprice=1`. Until it lands, cards
behave as today.

## Constraints

- CJ rate limit: about one call per second; keep `CJ_CALL_GAP_MS` pacing.
- Daily chain lease and deadline rules (`src/jobs.ts` ~1571-2000).
- The profit agent is the sole price writer when live (`profitOwnsPrice`).
- No em or en dashes anywhere, code or text.
- Deploy: staging first, production only on the owner's go.
- Design for the whole catalogue; no per-product data fixes.

### 7. Profit agent: no market price means price follows cost (owner, 2026-12-02: "go")

Today's no-market branch keeps any price that clears the floor, so a delivery
cost rise or fall on those products (12 of 41 live) changed the margin, not
the price, unless the floor was crossed. Decided: with no market price
(no competitor, or only a low-confidence one), the agent reprices each size
to our cost-plus price on its current Shopify cost (`rulePriceGbp`), up or
down, skipping the product when no size moves by the 50p dead band. The
existing guards stay: below landed cost with no market is still a drop; a
cost-plus price that cannot clear the floor is still a flag. Products with a
market price stay just under the market, exactly as today.

## Left to the builder

- Exact cache key and lifetime for preview/import/offer quotes (a few hours
  is enough; it only needs to span preview to import).
- Whether the stage reads links via `listImportedLinks` or a new store query.
- Test fixtures and how the stage is unit-tested with a fake CJ client.

## How we will know it works

- After the first night on production: every live product's stored detail
  has `variantFreightUsd` for every real size and a fresh `freightQuotedAt`.
- Shopify cost per size equals `landedCostGbp(item, pricing,
  freightForVariant)` for that size.
- Within about five hours the profit agent has re-judged every product on the
  new costs (its pass log), with no price oscillation.
- A search with `noprice=1` returns cards with no `price`; without it, cards
  are unchanged.
