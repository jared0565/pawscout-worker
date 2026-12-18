# Order flow, delivery 0 and part 1a ("See the money"): Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status: APPROVED BY THE OWNER on 2026-12-17 ("go"), to be built by a fresh implementer and a fresh reviewer per task. Merges and production deploys are still asked for one at a time.** Audited once by an independent reader on 2026-12-17 (2 blockers, 5 major and 10 minor findings, all in this plan's own steps; each was checked in the code and is fixed below).

**Goal:** Fix two faults that are live today (delivery 0), then make every order show its own profit sum, Shopify's raw fraud verdict and CJ's bill, without acting on any of it (part 1a).

**Architecture:** Delivery 0 is two small, separate fixes. Part 1a adds a pure profit module, one read of Shopify, one read of CJ, one new table, and an observer step that runs at the END of the existing 15 minute order run in its own guard. `processDueOrders`, the function that creates and pays CJ orders, is not touched; the one change on its side is that its two "failures in a row" counters step over the new trail line.

**Tech Stack:** Cloudflare Worker (TypeScript, Hono), D1, vitest with `@cloudflare/vitest-plugin`, Shopify Admin GraphQL pinned at `2026-04` (`src/shopify-admin.ts`).

**Spec:** `docs/superpowers/specs/2026-12-17-order-flow-design.md`. Sections used here: 4 (findings F2, F3, F9, F19, F20, F21, F26), 7.3 (the sum), 7.4 (the verdict is recorded from part 1a), 7.7 steps 3 and 5 (CJ's numbers and payment date, settled on #1004), 8 (deliveries 0 and 1a), 9 (constraints).

**What this plan does not cover.** Parts 1b, 1c and 1d, and deliveries 2, 3 and 4. Each gets its own plan when its turn comes (spec section 8). The old plan `docs/superpowers/plans/2026-12-16-order-tracking.md` stays NOT READY and is never executed; delivery 2's plan replaces it.

## Global Constraints

- No em dash or en dash anywhere: code, comments, tests, documents, commit messages.
- The worker is the only thing that calls the Shopify Admin API. No script, no other connector.
- Part 1a acts on nothing: no hold, no cancel, no refund, no email, no change to what any existing step decides.
- No personal data (name, address, email, phone) in `order_events.detail`, in the new table, or in any log line added here. A country code is allowed.
- No new `new Function(` in any test. Each one is a BLOCK finding at the commit gate that `aramid override` refuses (`.aramid-suppressions.toml`). Logic that needs a unit test is written in a TypeScript module, not inside the console page's script.
- ESLint reports an unused import or variable as an error, in tests too (`eslint.config.mjs:53`). Import only what a file uses.
- Never stage `GRAPHITE-HANDOVER.md`, `cart-summary.png`, `how-we-bundle.png`, or `docs/superpowers/plans/2026-12-16-order-tracking.md`.
- Before every commit: `aramid check --staged`. Never `--no-verify`. `git push` after every commit. Work on a branch, never on `master`.
- Before editing a shared file (`src/index.ts`, `src/tenant-store.ts`, `src/cj.ts`, `src/fulfil-run.ts`, `src/console/page.ts`, `src/shopify-orders.ts`): `python -P -m graphite context <file>` and `python -P -m graphite impact <file>`, and read the call sites they name.
- `src/console/page.ts` and `src/console/views/*.ts` are template literals: after every edit run `npx vitest run tests/console.test.ts` and `npm run lint`. Backslashes inside them are doubled.
- A migration file is never edited once any environment has applied it. The next number is `0051`.
- Deploy only with `npm run deploy -- --env staging`, then `npm run deploy -- --env production` ONLY on the owner's explicit go. Never `wrangler deploy`.
- Test commands: one file with `npx vitest run tests/<file>`; everything with `npm test`, `npm run typecheck`, `npm run lint`. Read the exit code directly; never pipe test output through `tail` or `head`.
- Money is worked in whole pence (`Math.round(x * 100)`) so the figures shown always add up.

## Review Focus

The five conditions the spec implies and a person is most likely to hit. Each has its test in the task named.

1. **Shopify refuses a field of the new query at the pinned API version.** Expected: the read answers "could not tell", the order row says so, nothing throws, and it is tried again in an hour. Tests: Task 4 `a refused field is "could not tell", never a throw`; Task 7 `a failed Shopify read is counted, changes nothing else, and is retried after an hour`.
2. **An order whose fee Shopify records in another currency, or not at all** (US and Canada through Managed Markets, F26). Expected: the fee is estimated and the sum says so; a foreign-currency fee is never added to pounds. Tests: Task 3 `works the spec example` (estimated fee); Task 4 `has no fee when Shopify records none, and never adds a fee in another currency`.
3. **An order with a line PawScout cannot match to a stored CJ size.** Expected: "no CJ cost yet", never a profit worked out on part of the basket. Test: Task 7 `one line that cannot be matched gives "no CJ cost yet", never a profit on the rest`.
4. **A partly refunded order.** Expected: the sum uses what the customer has paid NOW and says how much was refunded. Tests: Task 3 `a partly refunded order is judged on what is paid now`; Task 4 `carries a refund`.
5. **Two runs at once** (the 15 minute schedule and the console's "Run fulfilment" button). Expected: one read and one trail line, not two. Tests: Task 6 `a second claim in the same moment is refused`; Task 7 `two runs in the same moment read an order once`.

---

## File structure

| File | Responsibility | Task |
|---|---|---|
| `src/index.ts` (`/api/fulfil`, `/api/orders`) | settings route keeps the mode when none is sent; orders list carries the money view and its text | 1, 8 |
| `src/console/page.ts`, `src/console/views/ops.ts` | "Save alert email" sends the address alone, only after the stored one is loaded; the order row prints the money text | 1, 8 |
| `src/tracking-link.ts` | the carrier name and link a customer may be given | 2 |
| `src/shopify-orders.ts`, `src/inbox/agents/order-status.ts` | the inbox's carrier name and link go through the same rule, at the read and at the print | 2 |
| `src/fulfil-run.ts` | `pollTracking` passes the customer-safe carrier name; a failure counter steps over the new trail line; `runOrderPipelineForShop` calls the observer last | 2, 7 |
| `src/order-money.ts` (new) | pure: types, the profit sum, its settings, its two texts | 3 |
| `src/shopify-order-money.ts` (new) | one read of an order's money facts and raw fraud verdict | 4 |
| `src/cj.ts` | `getOrderBill`: CJ's amounts and payment date, nothing personal | 5 |
| `migrations/0051_order_money.sql` (new) | the `order_money` table | 6 |
| `src/tenant-store.ts` | the table's methods; the `'money-read'` event kind; erasure; the other failure counter | 6 |
| `src/freight-trail.ts` | read the live quote back from the trail | 7 |
| `src/order-money-run.ts` (new) | the observer step | 7 |
| `docs/RUNBOOK-ORDERS.md` | what the money line means; the new timeline label | 8 |

Two branches, two pull requests: `fix/order-live-faults` (Tasks 1 and 2) and `feat/order-money-observe` (Tasks 3 to 8). Task 9 is the proof on the live shop.

---

# Delivery 0: two live faults

### Task 1: Saving the alert email can never change the mode, or wipe the saved address (F21)

Two faults in the same button. (a) `saveAlertEmail` sends `mode: currentMode`, and `currentMode` is `'manual'` until Refresh has been pressed, so the save writes Manual over the live mode. (b) The address box ships with a hard-coded address as its value (`src/console/views/ops.ts:24`) and the stored one is filled in only by Refresh, so the same press also writes that hard-coded address over the stored one.

**Files:**
- Modify: `src/index.ts:1365-1388` (`/api/fulfil`)
- Modify: `src/console/page.ts:813-822` (`toggleCreateOnly`), `:846-856` (`saveAlertEmail`), `:941-948` (`loadOrders`), and the page variables at `:795`
- Modify: `src/console/views/ops.ts:24` (the input)
- Test: `tests/fulfil-settings-route.test.ts`, `tests/console.test.ts`

**Interfaces:**
- Produces: `POST /api/fulfil` accepts a body with exactly one of `mode`, `createOnly`, `alertEmail`. A key left out keeps its stored value. Answers `{ ok: true, mode, createOnly, alertEmail }` as today.
- Changed on 2026-12-18 by the whole-branch review of pull request 37 (the steps below were written for "any of"): a body that names more than one of the three is refused with 400 `This page is out of date. Reload it and try again.`, because only a console tab left open from before the deploy sends two together, and that tab still carries the fault. `createOnly` must be a boolean and `alertEmail` a string when sent. The page loads the Orders card's settings when it opens, as every other card does, and the "Press Refresh first" guard stays as the fallback.

- [ ] **Step 1: Write the route tests** in `tests/fulfil-settings-route.test.ts`, inside the existing top-level `describe`, using its `seed`, `post` and `storedFulfil` helpers. All three fail today. A mode that is sent and is not one of the three is already refused, and the file's existing test `a refused request writes nothing` already pins that; it must keep passing and is not duplicated.

```ts
it('saving the alert email alone keeps the stored mode', async () => {
  const store = await seed();
  await store.saveFulfil({ ...LIVE, mode: 'pawscout' });
  const res = await post({ alertEmail: 'new@example.com' });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, mode: 'pawscout', createOnly: true, alertEmail: 'new@example.com' });
  expect(await storedFulfil()).toMatchObject({ mode: 'pawscout', createOnly: true, alertEmail: 'new@example.com', gbFreeUkLive: true });
});

it('changing create-only alone keeps the stored mode', async () => {
  const store = await seed();
  await store.saveFulfil({ ...LIVE, mode: 'pawscout' });
  const res = await post({ createOnly: false });
  expect(await res.json()).toMatchObject({ ok: true, mode: 'pawscout', createOnly: false });
});

it('refuses a body that names nothing to change', async () => {
  await seed();
  const res = await post({});
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ ok: false, error: 'Nothing to change' });
});
```

- [ ] **Step 2: Run them**

Run: `npx vitest run tests/fulfil-settings-route.test.ts`
Expected: three FAIL (the first two answer 400 `Bad mode`; the last answers `Bad mode`, not `Nothing to change`).

- [ ] **Step 3: Change `/api/fulfil`.** `mode` becomes optional: `undefined` keeps `cfg.fulfil.mode`; any other value must be `'manual'`, `'pawscout'` or `'cj'`, else 400 `Bad mode`. When `mode`, `createOnly` and `alertEmail` are all `undefined`, answer 400 `{ ok: false, error: 'Nothing to change' }` before reading the config. Everything else in the route stays (the merge that keeps `gbFreeUkLive`, `logistics` and the rest).

- [ ] **Step 4: Run the route tests**

Run: `npx vitest run tests/fulfil-settings-route.test.ts`
Expected: PASS, including every test that was already there.

- [ ] **Step 5: Write the failing console tests** in `tests/console.test.ts`.

```ts
// 2026-12-17 (F21): "Save alert email" sent the page's own idea of the mode,
// which is Manual until Refresh has been pressed, and so switched the live
// mode. The box also shipped with a hard-coded address, which the same press
// wrote over the stored one. A setting is saved by itself, and only after the
// stored value has been loaded.
it('Save alert email and Create-only each send their own setting and never the mode', async () => {
  const html = await consolePage('test-api-key').text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  expect(scripts).toContain("api('/fulfil',{alertEmail:to})");
  expect(scripts).toContain("api('/fulfil',{createOnly:next})");
  expect(scripts).not.toContain('mode:currentMode');
});
it('the alert email box ships empty and is not saved before the stored address is loaded', async () => {
  const html = await consolePage('test-api-key').text();
  expect(html).toMatch(/<input id="alertemail"[^>]*value=""/);
  expect(html).not.toMatch(/<input id="alertemail"[^>]*@/);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  expect(scripts).toContain('var settingsLoaded=false;');
  expect(scripts).toContain('Press Refresh first, so the saved address is loaded before you change it.');
});
```

- [ ] **Step 6: Run and see them fail**

Run: `npx vitest run tests/console.test.ts`
Expected: FAIL on both new tests.

- [ ] **Step 7: Change the page.**
  - `src/console/views/ops.ts:24`: the input becomes `<input id="alertemail" type="email" placeholder="alerts address" value="" ...>` (style unchanged). No address in the source.
  - `src/console/page.ts`: beside `var currentMode='manual';` add `var settingsLoaded=false;`. In `loadOrders`, on a good answer, set `settingsLoaded=true;` and always set the box from the answer: `if(el('alertemail')) el('alertemail').value=r.alertEmail||'';`.
  - `saveAlertEmail`: first line after reading `to`: `if(!settingsLoaded){ setMsg('ordmsg','Press Refresh first, so the saved address is loaded before you change it.','no'); return; }`. It calls `api('/fulfil',{alertEmail:to})`, and on a good answer sets `currentMode=r.mode; currentCreateOnly=!!r.createOnly; renderMode();` before its message.
  - `toggleCreateOnly` calls `api('/fulfil',{createOnly:next})`. Its guard on `currentMode` stays.

- [ ] **Step 8: Run the console tests and lint**

Run: `npx vitest run tests/console.test.ts` then `npm run lint`
Expected: both PASS.

- [ ] **Step 9: Commit**

The branch `fix/order-live-faults` already exists and is checked out (it starts with the commit that adds the design and this plan).

```bash
git add src/index.ts src/console/page.ts src/console/views/ops.ts tests/fulfil-settings-route.test.ts tests/console.test.ts
aramid check --staged
git commit -m "fix(orders): saving the alert email can never change the mode or wipe the saved address"
git push
```

### Task 2: CJ's channel name and CJ's links never reach a customer (F20)

Today `pollTracking` writes CJ's channel name (for example "CJPacket Special line", which the test fixtures record for order #1004) to Shopify as the carrier with the customer notified, the inbox's order-status reply repeats whatever carrier Shopify holds, and any `http` link CJ returns is kept for the customer.

**Files:**
- Modify: `src/tracking-link.ts`
- Modify: `src/fulfil-run.ts:1126` (the `writeTracking` call in `pollTracking`)
- Modify: `src/shopify-orders.ts:37` (where the inbox's order read builds `tracking`)
- Modify: `src/inbox/agents/order-status.ts:109` and `:115`
- Test: `tests/tracking-link.test.ts`, `tests/fulfil-run.test.ts`, `tests/shopify-orders.test.ts`, `tests/agents/order-status-agent.test.ts`

**Interfaces:**
- Produces, in `src/tracking-link.ts`:
  - `namesSupplier(text: string | null | undefined): boolean`: true when the text contains `cj` in any case.
  - `isSupplierLink(url: string | null | undefined): boolean`: true when the link's host contains `cj` in any case (a trailing dot on the host is ignored). Changed on 2026-12-18 by the whole-branch review of pull request 37: the first version named two hosts (`cjpacket.com`, `cjdropshipping.com`) and so let any other supplier host through, while the name rule already dropped anything containing `cj`. Both rules now fail the same, safe way. The test values in Step 1 that used a host containing `cj` as a customer-safe link were changed to match.
  - `customerCarrierName(trackNumber: string | null | undefined, storedCompany?: string | null): string`: `storedCompany` trimmed, when it is not empty and `namesSupplier` is false (a real carrier a hand fulfilment stored always wins: Parcelforce also issues numbers ending GB); otherwise `'Royal Mail'` for a Royal Mail number; otherwise `''`.
  - `customerTrackingUrl` (same signature): a link for which `isSupplierLink` is true is treated as no link.

- [ ] **Step 1: Write the failing tests** in `tests/tracking-link.test.ts`. The import line becomes `import { customerTrackingUrl, isRoyalMailNumber, customerCarrierName, namesSupplier, isSupplierLink } from '../src/tracking-link';`.

```ts
describe('customerCarrierName', () => {
  it('keeps a real carrier that a hand fulfilment stored, even on a GB number', () => {
    expect(customerCarrierName('PB123456789GB', 'Parcelforce')).toBe('Parcelforce');
    expect(customerCarrierName('TRK2', ' DPD ')).toBe('DPD');
    expect(customerCarrierName('QP343982701GB', 'Royal Mail')).toBe('Royal Mail');
  });
  it('names Royal Mail for a Royal Mail number when nothing usable is stored', () => {
    expect(customerCarrierName('QP343982701GB', 'CJPacket Special line')).toBe('Royal Mail');
    expect(customerCarrierName(' qp343982701gb ')).toBe('Royal Mail');
    expect(customerCarrierName('QP343982701GB', '')).toBe('Royal Mail');
  });
  it('never repeats a stored name that names the supplier', () => {
    expect(customerCarrierName('TRK1', 'CJPacket Ordinary')).toBe('');
    expect(customerCarrierName('TRK1', 'cj packet sensitive')).toBe('');
  });
  it('gives nothing when nothing is known', () => {
    expect(customerCarrierName('TRK1')).toBe('');
    expect(customerCarrierName('TRK1', null)).toBe('');
    expect(customerCarrierName(null, '')).toBe('');
  });
});

describe('the supplier never reaches a customer', () => {
  it('knows a name and a link that are the supplier\'s', () => {
    expect(namesSupplier('CJPacket Special line')).toBe(true);
    expect(namesSupplier('Royal Mail')).toBe(false);
    expect(namesSupplier(null)).toBe(false);
    expect(isSupplierLink('https://www.cjpacket.com/?trackingNumber=TRK1')).toBe(true);
    expect(isSupplierLink('https://cjdropshipping.com/track/TRK1')).toBe(true);
    expect(isSupplierLink('https://track.cj.example/TRK9')).toBe(true);
    expect(isSupplierLink('https://cjpacket.com./x')).toBe(true);
    expect(isSupplierLink('https://track.carrier.example/cjpacket')).toBe(false);
    expect(isSupplierLink('not a link')).toBe(false);
    expect(isSupplierLink('https://www.royalmail.com/track-your-item')).toBe(false);
    expect(isSupplierLink(null)).toBe(false);
  });
  it('never hands a customer a link on a CJ address', () => {
    expect(customerTrackingUrl('TRK1', 'https://www.cjpacket.com/?trackingNumber=TRK1')).toBe('https://t.17track.net/en#nums=TRK1');
    expect(customerTrackingUrl('QP343982701GB', 'https://www.cjpacket.com/?trackingNumber=QP343982701GB')).toBe(RM('QP343982701GB'));
  });
});
```

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run tests/tracking-link.test.ts`
Expected: FAIL, the three new names are not exported.

- [ ] **Step 3: Implement the functions in `src/tracking-link.ts`** to the Interfaces block. Add one paragraph to the file's header comment: the supplier's channel name and addresses are never given to a customer (owner's standing rule; F20 in the spec).

- [ ] **Step 4: Run and see them pass**

Run: `npx vitest run tests/tracking-link.test.ts`
Expected: PASS, every older test included.

- [ ] **Step 5: Add the failing assertions to the two existing `pollTracking` tests** in `tests/fulfil-run.test.ts`: in `uses CJ's own tracking url when present` add `expect(fulfil!.v.f.trackingInfo.company).toBeUndefined();` (its fake channel is `'CJPacket'`), and in `links a Royal Mail number to Royal Mail` add `expect(fulfil!.v.f.trackingInfo.company).toBe('Royal Mail');`.

- [ ] **Step 6: Add the failing inbox tests.** In `tests/agents/order-status-agent.test.ts`, inside `describe('orderStatusAgent.ground')`, after the existing #1004 case:

```ts
it('never repeats the supplier channel name as the carrier (#1004 was stored as "CJPacket Special line")', async () => {
  vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
    { name: '#1004', displayFulfillmentStatus: 'FULFILLED', financialStatus: 'PAID', createdAt: '2026-11-30', tracking: { number: 'QP343982701GB', company: 'CJPacket Special line', url: 'https://t.17track.net/en#nums=QP343982701GB' } }
  ]);
  const appendix = orderStatusAgent.deterministicAppendix(await orderStatusAgent.ground(ctx(async () => ({}), 'where is my order #1004?')))!;
  expect(appendix).toContain('(Royal Mail)');
  expect(appendix).not.toMatch(/cj/i);
});
it('drops a supplier channel name and a supplier link it cannot replace', async () => {
  vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([
    { name: '#1007', displayFulfillmentStatus: 'FULFILLED', financialStatus: 'PAID', createdAt: '2026-12-01', tracking: { number: 'TRK7', company: 'CJPacket Ordinary', url: 'https://www.cjpacket.com/?trackingNumber=TRK7' } }
  ]);
  expect(orderStatusAgent.deterministicAppendix(await orderStatusAgent.ground(ctx(async () => ({}), 'where is my order?')))).toBe('Order #1007: dispatched, tracking TRK7');
});
```

In `tests/shopify-orders.test.ts`, beside the existing test that maps a fulfilment's `trackingInfo` and built the same way as that test, three cases on the mapped order's `tracking`:
  - `trackingInfo: [{ number: 'QP343982701GB', company: 'CJPacket Special line', url: 'https://t.17track.net/en#nums=QP343982701GB' }]` gives `company: 'Royal Mail'` and the same `url`.
  - `[{ number: 'TRK1', company: 'CJPacket Ordinary', url: 'https://www.cjpacket.com/?trackingNumber=TRK1' }]` gives `company: null` and `url: null`.
  - `[{ number: 'TRK2', company: 'DPD', url: 'http://t/TRK2' }]` gives `company: 'DPD'` and the same `url`.

- [ ] **Step 7: Run them and see them fail**

Run: `npx vitest run tests/fulfil-run.test.ts tests/agents/order-status-agent.test.ts tests/shopify-orders.test.ts`
Expected: FAIL on the new assertions only.

- [ ] **Step 8: Change the four places.**
  - `src/fulfil-run.ts:1126`: pass `customerCarrierName(detail.trackNumber)` in place of `detail.logisticName` (`writeTracking` already leaves `company` out when it is empty).
  - `src/shopify-orders.ts:37`: `company: customerCarrierName(String(t.number), t.company ? String(t.company) : null) || null`, and `url: t.url && !isSupplierLink(String(t.url)) ? String(t.url) : null`. This is the one place every inbox reader takes the carrier and link from.
  - `src/inbox/agents/order-status.ts:109`: `const name = customerCarrierName(o.tracking.number, o.tracking.company); const carrier = name ? ` (${name})` : '';`.
  - `src/inbox/agents/order-status.ts:115`: the held link counts only when it is not the supplier's: `const held = o.tracking.url && !isSupplierLink(o.tracking.url) ? o.tracking.url : null;` then `const link = held || isRoyalMailNumber(o.tracking.number) ? customerTrackingUrl(o.tracking.number, held) : null;`. A number that is not Royal Mail's and has only a supplier link gets no link, as a number with no link does today.

- [ ] **Step 9: Run the whole suite**

Run: `npm test` then `npm run typecheck` then `npm run lint`
Expected: all PASS.

- [ ] **Step 10: Commit**

```bash
git add src/tracking-link.ts src/fulfil-run.ts src/shopify-orders.ts src/inbox/agents/order-status.ts tests/tracking-link.test.ts tests/fulfil-run.test.ts tests/shopify-orders.test.ts tests/agents/order-status-agent.test.ts
aramid check --staged
git commit -m "fix(orders,inbox): the supplier's channel name and links never reach a customer"
git push
```

Then open the pull request for `fix/order-live-faults`. It is deployed to staging, and to production on the owner's go, before Task 3 starts. What Shopify already holds for #1004's carrier is left as it is: changing it can email the customer.

---

# Part 1a: See the money

### Task 3: The profit sum and its texts (pure)

**Files:**
- Create: `src/order-money.ts`
- Test: `tests/order-money.test.ts`

**Interfaces:**
- Produces:

```ts
/** What Shopify says about an order's money. Shop currency. No personal data. */
export interface MoneyFacts {
  currency: string;          // the shop's currency code, e.g. 'GBP'
  paid: number;              // what the customer has paid now, delivery included, after discounts and refunds
  tax: number;
  duties: number;            // duties plus import fees
  shipping: number;          // delivery charged to the customer
  discounts: number;
  refunded: number;
  fee: number | null;        // Shopify's recorded payment fee; null when it records none
  gateways: string[];
  sourceName: string | null; // where Shopify says the order was made
  discountCodes: string[];
  verdict: string | null;    // Shopify's fraud recommendation exactly as given; null when it gave none
  customerPaid: boolean;     // a real card or wallet payment was taken
  shipCountry: string | null;
}
/** `domestic` matters on the 'quote' basis only. */
export interface CjCost { itemsUsd: number; deliveryUsd: number; basis: 'quote' | 'bill'; domestic: boolean }
export interface MoneySettings { minProfit: number; deliveryMarginPct: number; usdToShop: number; feeRate: number; feeFixed: number }
export interface ProfitSum {
  paid: number; tax: number; duties: number; cjItems: number; cjDelivery: number;
  fee: number; feeEstimated: boolean; commission: number; refunded: number;
  profit: number; minimum: number; basis: 'quote' | 'bill'; passes: boolean;
}
export type SumResult = { ok: true; sum: ProfitSum } | { ok: false; why: string };
/** What the console is given for one order. readAt null: Shopify has not been read yet. */
export interface MoneyView { sum: ProfitSum | null; why: string | null; verdict: string | null; readAt: string | null }

export function moneySettings(cfg: TenantConfig): MoneySettings;
export function profitSum(facts: MoneyFacts, cost: CjCost, commission: number, s: MoneySettings): SumResult;
export function sumLine(sum: ProfitSum): string;                 // the trail line
export function moneyRowText(view: MoneyView | null): string;    // the console row line
```

- Rules (spec 7.3):
  - `cjItems = itemsUsd * usdToShop`. `cjDelivery = deliveryUsd * usdToShop`, times `1 + deliveryMarginPct / 100` on the `'quote'` basis only.
  - `fee = facts.fee` when it is not null; otherwise `paid * feeRate + feeFixed` with `feeEstimated: true`.
  - `profit = paid - tax - duties - cjItems - cjDelivery - fee - commission`, each figure first rounded to whole pence. `passes = profit >= minimum`.
  - Not ok, checked in this order, with these exact `why` texts: `'no CJ item price'` (`itemsUsd` not finite or not above 0); `'no CJ delivery figure'` (`deliveryUsd` not finite, below 0, or exactly 0 on the `'quote'` basis when `domestic` is false); `'no exchange rate'` (`usdToShop` not above 0); `'no paid amount'` (`paid` not finite or below 0).
  - Added on 2026-12-18 by Task 3's review (spec 7.3: "a figure that cannot be right counts as no answer"; a later part cancels and refunds on a failing sum, so a figure that is not a number must never read as a fail or a pass). After the four checks above, in this order: `'a setting cannot be right'` when `feeRate`, `feeFixed`, `deliveryMarginPct` or `minProfit` is not a finite number of zero or more; `'a money figure cannot be right'` when `tax`, `duties`, `refunded`, the commission, or a recorded `fee` is not a finite number of zero or more. `'no exchange rate'` also covers a rate that is not finite. And `moneyRowText` with no sum and no reason reads `Profit not worked out yet`, with no colon.
  - `moneySettings`: `minProfit: 3`, `deliveryMarginPct: 10`, `feeFixed: 0`, `feeRate: cfg.profit?.paymentsFeeRate ?? 0.025`, `usdToShop: cfg.pricing.fxUsdToGbp * (1 + cfg.pricing.fxBufferPct / 100)` (the same expression as `retailPriceGbp` in `src/pricing.ts:30`). The three constants become settings in part 1c.
  - `sumLine`, fixed copy: `profit GBP 11.06: paid 24.99, tax 0.00, duties 0.00, CJ items 8.11, CJ delivery 5.20, fee 0.62 (estimated), commission 0.00; on CJ's quote; minimum 3.00`. A recorded fee drops ` (estimated)`. The bill basis says `on CJ's bill`. When `refunded` is above 0, `; refunded 5.00` is appended.
  - `moneyRowText`, fixed copy. `''` for a null view. With a sum: `Profit GBP 11.06 (paid 24.99, tax 0.00, CJ 13.31, fee 0.62 estimated) on CJ's quote`, where `CJ` is `cjItems + cjDelivery`; `, duties 2.00` follows the tax only when duties are above 0; ` estimated` only for an estimated fee; `, commission 1.25` follows the fee only when commission is above 0; the ending is `on CJ's quote` or `on CJ's bill`. Then ` · refunded 5.00` when above 0, then ` · BELOW the minimum of GBP 3.00` when `passes` is false. With no sum: `Profit not worked out: <why>`. Then always ` · Shopify fraud verdict: <v>` where `<v>` is the verdict, or `none given` when it is null and `readAt` is set, or `not read yet` when `readAt` is null. Then always ` · shown only, nothing acts on this yet`. The separator is the middle dot the console already uses between row parts.

- [ ] **Step 1: Write the failing tests** in `tests/order-money.test.ts`.

```ts
import { describe, it, expect } from 'vitest';
import { profitSum, sumLine, moneyRowText, moneySettings, type MoneyFacts, type MoneySettings, type CjCost, type ProfitSum } from '../src/order-money';
import { DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL, DEFAULT_INBOX, DEFAULT_GATES, type TenantConfig } from '../src/types';

const S: MoneySettings = { minProfit: 3, deliveryMarginPct: 10, usdToShop: 0.7956, feeRate: 0.025, feeFixed: 0 };
const facts = (over: Partial<MoneyFacts> = {}): MoneyFacts => ({
  currency: 'GBP', paid: 24.99, tax: 0, duties: 0, shipping: 0, discounts: 0, refunded: 0, fee: null,
  gateways: ['shopify_payments'], sourceName: 'web', discountCodes: [], verdict: 'ACCEPT', customerPaid: true, shipCountry: 'GB', ...over
});
const QUOTE: CjCost = { itemsUsd: 10.19, deliveryUsd: 5.94, basis: 'quote', domestic: false };
const SUM: ProfitSum = { paid: 24.99, tax: 0, duties: 0, cjItems: 8.11, cjDelivery: 5.2, fee: 0.62, feeEstimated: true, commission: 0, refunded: 0, profit: 11.06, minimum: 3, basis: 'quote', passes: true };

describe('profitSum', () => {
  // The worked example in the spec's "Ready for CJ" email (7.5).
  it('works the spec example: paid 24.99, CJ 8.11 and 5.20, fee 0.62, profit 11.06', () => {
    expect(profitSum(facts(), QUOTE, 0, S)).toEqual({ ok: true, sum: SUM });
  });
  it('adds no margin to CJ\'s own bill', () => {
    expect(profitSum(facts(), { ...QUOTE, basis: 'bill' }, 0, S)).toMatchObject({ ok: true, sum: { cjDelivery: 4.73, profit: 11.53, basis: 'bill' } });
  });
  it('uses the fee Shopify recorded, and says so', () => {
    expect(profitSum(facts({ fee: 0.75 }), QUOTE, 0, S)).toMatchObject({ ok: true, sum: { fee: 0.75, feeEstimated: false, profit: 10.93 } });
  });
  it('adds the fixed part to an estimated fee', () => {
    expect(profitSum(facts(), QUOTE, 0, { ...S, feeFixed: 0.25 })).toMatchObject({ ok: true, sum: { fee: 0.87, feeEstimated: true, profit: 10.81 } });
  });
  it('takes off tax, duties and affiliate commission', () => {
    expect(profitSum(facts({ tax: 4.17, duties: 2 }), QUOTE, 0, S)).toMatchObject({ ok: true, sum: { profit: 4.89 } });
    expect(profitSum(facts(), QUOTE, 1.25, S)).toMatchObject({ ok: true, sum: { commission: 1.25, profit: 9.81 } });
  });
  it('passes at exactly the minimum and fails one penny under', () => {
    expect(profitSum(facts({ paid: 16.31, fee: 0 }), QUOTE, 0, S)).toMatchObject({ ok: true, sum: { profit: 3, passes: true } });
    expect(profitSum(facts({ paid: 16.30, fee: 0 }), QUOTE, 0, S)).toMatchObject({ ok: true, sum: { profit: 2.99, passes: false } });
  });
  it('a missing or zero CJ figure is no answer, never a cost of nothing', () => {
    expect(profitSum(facts(), { ...QUOTE, itemsUsd: 0 }, 0, S)).toEqual({ ok: false, why: 'no CJ item price' });
    expect(profitSum(facts(), { ...QUOTE, itemsUsd: NaN }, 0, S)).toEqual({ ok: false, why: 'no CJ item price' });
    expect(profitSum(facts(), { ...QUOTE, deliveryUsd: 0 }, 0, S)).toEqual({ ok: false, why: 'no CJ delivery figure' });
    expect(profitSum(facts(), { ...QUOTE, deliveryUsd: -1 }, 0, S)).toEqual({ ok: false, why: 'no CJ delivery figure' });
    expect(profitSum(facts(), QUOTE, 0, { ...S, usdToShop: 0 })).toEqual({ ok: false, why: 'no exchange rate' });
    expect(profitSum(facts({ paid: NaN }), QUOTE, 0, S)).toEqual({ ok: false, why: 'no paid amount' });
  });
  it('accepts a zero delivery cost inside one country, and on a bill', () => {
    expect(profitSum(facts(), { ...QUOTE, deliveryUsd: 0, domestic: true }, 0, S)).toMatchObject({ ok: true, sum: { cjDelivery: 0 } });
    expect(profitSum(facts(), { ...QUOTE, deliveryUsd: 0, basis: 'bill' }, 0, S)).toMatchObject({ ok: true, sum: { cjDelivery: 0 } });
  });
  it('a partly refunded order is judged on what is paid now, and carries the refund', () => {
    expect(profitSum(facts({ paid: 19.99, refunded: 5 }), QUOTE, 0, S)).toMatchObject({ ok: true, sum: { paid: 19.99, refunded: 5, fee: 0.5, profit: 6.18 } });
  });
});

describe('sumLine', () => {
  it('is the fixed trail text', () => {
    expect(sumLine(SUM)).toBe("profit GBP 11.06: paid 24.99, tax 0.00, duties 0.00, CJ items 8.11, CJ delivery 5.20, fee 0.62 (estimated), commission 0.00; on CJ's quote; minimum 3.00");
  });
  it('says bill, a recorded fee and a refund', () => {
    const r = profitSum(facts({ paid: 19.99, refunded: 5, fee: 0.75 }), { ...QUOTE, basis: 'bill' }, 0, S);
    if (!r.ok) throw new Error('expected a sum');
    expect(sumLine(r.sum)).toBe("profit GBP 6.40: paid 19.99, tax 0.00, duties 0.00, CJ items 8.11, CJ delivery 4.73, fee 0.75, commission 0.00; on CJ's bill; minimum 3.00; refunded 5.00");
  });
  it('leaves room in a 300 character trail line for the verdict', () => {
    const r = profitSum(facts({ paid: 12345.67, tax: 1234.56, duties: 123.45, refunded: 999.99 }), QUOTE, 99.99, S);
    if (!r.ok) throw new Error('expected a sum');
    expect(sumLine(r.sum).length).toBeLessThanOrEqual(260);
  });
});

describe('moneyRowText', () => {
  const tail = ' · shown only, nothing acts on this yet';
  it('is empty when there is nothing to show', () => {
    expect(moneyRowText(null)).toBe('');
  });
  it('shows the sum, the basis and the verdict', () => {
    expect(moneyRowText({ sum: SUM, why: null, verdict: 'ACCEPT', readAt: 'x' })).toBe("Profit GBP 11.06 (paid 24.99, tax 0.00, CJ 13.31, fee 0.62 estimated) on CJ's quote · Shopify fraud verdict: ACCEPT" + tail);
  });
  it('says when it is below the minimum, on a bill, with a recorded fee and no verdict given', () => {
    const below: ProfitSum = { ...SUM, paid: 16, fee: 0.4, feeEstimated: false, profit: 2.29, basis: 'bill', passes: false };
    expect(moneyRowText({ sum: below, why: null, verdict: null, readAt: 'x' })).toBe("Profit GBP 2.29 (paid 16.00, tax 0.00, CJ 13.31, fee 0.40) on CJ's bill · BELOW the minimum of GBP 3.00 · Shopify fraud verdict: none given" + tail);
  });
  it('shows duties, commission and a refund when there are any, so the figures add up', () => {
    const full: ProfitSum = { ...SUM, tax: 4.17, duties: 2, commission: 1.25, refunded: 5, profit: 3.64 };
    expect(moneyRowText({ sum: full, why: null, verdict: 'ACCEPT', readAt: 'x' })).toBe("Profit GBP 3.64 (paid 24.99, tax 4.17, duties 2.00, CJ 13.31, fee 0.62 estimated, commission 1.25) on CJ's quote · refunded 5.00 · Shopify fraud verdict: ACCEPT" + tail);
  });
  it('says why there is no sum, and that Shopify has not been read yet', () => {
    expect(moneyRowText({ sum: null, why: 'Shopify could not be read', verdict: null, readAt: null })).toBe('Profit not worked out: Shopify could not be read · Shopify fraud verdict: not read yet' + tail);
    expect(moneyRowText({ sum: null, why: 'no CJ cost yet', verdict: 'NONE', readAt: 'x' })).toBe('Profit not worked out: no CJ cost yet · Shopify fraud verdict: NONE' + tail);
  });
});

describe('moneySettings', () => {
  it('uses the pricing exchange rate with its safety margin, and the fee rate already set', () => {
    const cfg: TenantConfig = { collectionMap: {}, gates: DEFAULT_GATES, pricing: { ...DEFAULT_PRICING, fxUsdToGbp: 0.78, fxBufferPct: 2 }, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12 };
    const s = moneySettings(cfg);
    expect(s.usdToShop).toBeCloseTo(0.7956, 6);
    expect(s).toMatchObject({ minProfit: 3, deliveryMarginPct: 10, feeRate: 0.025, feeFixed: 0 });
  });
});
```

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run tests/order-money.test.ts`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement `src/order-money.ts`** to the Interfaces block. Work every figure in whole pence and divide by 100 at the end.

- [ ] **Step 4: Run and see them pass**

Run: `npx vitest run tests/order-money.test.ts` then `npm run typecheck` then `npm run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

The branch `feat/order-money-observe` already exists and is checked out. It starts from `master` if the first pull request has been merged by then, and otherwise from the head of `fix/order-live-faults`, because Tasks 7 and 8 change files that Tasks 1 and 2 change.

```bash
git add src/order-money.ts tests/order-money.test.ts
aramid check --staged
git commit -m "feat(orders): the profit sum for one order, as a pure function"
git push
```

### Task 4: Read an order's money and raw fraud verdict from Shopify

**Files:**
- Create: `src/shopify-order-money.ts`
- Test: `tests/shopify-order-money.test.ts`

**Interfaces:**
- Consumes: `MoneyFacts` (Task 3); `AdminGraphql` from `src/shopify-admin.ts`.
- Produces:

```ts
export const ORDER_MONEY_QUERY: string;
export type MoneyRead = { ok: true; facts: MoneyFacts | null } | { ok: false; error: string };
/** Never throws. facts null: Shopify has no such order. ok false: could not tell. */
export async function readOrderMoney(admin: AdminGraphql, shopifyOrderId: string): Promise<MoneyRead>;
```

- The query (all amounts `shopMoney`, the shop's currency):

```graphql
query pawscoutOrderMoney($id: ID!) {
  order(id: $id) {
    sourceName
    discountCodes
    paymentGatewayNames
    risk { recommendation }
    shippingAddress { countryCodeV2 }
    currentTotalPriceSet { shopMoney { amount currencyCode } }
    currentTotalTaxSet { shopMoney { amount } }
    currentTotalDutiesSet { shopMoney { amount } }
    currentTotalAdditionalFeesSet { shopMoney { amount } }
    currentTotalDiscountsSet { shopMoney { amount } }
    totalShippingPriceSet { shopMoney { amount } }
    totalRefundedSet { shopMoney { amount } }
    transactions(first: 20) { kind status gateway test amountSet { shopMoney { amount } } fees { amount { amount currencyCode } } }
  }
}
```

- Mapping rules:
  - `duties` = `currentTotalDutiesSet` plus `currentTotalAdditionalFeesSet`; a null set counts as 0.
  - A transaction "counts" when `status` is `SUCCESS`, `kind` is `SALE` or `CAPTURE`, and `test` is not true.
  - `fee` = the sum of `fees[].amount.amount` over the transactions that count. `null` when they carry no fee at all, and `null` when any fee's `currencyCode` differs from the order's `currencyCode` (pounds and dollars are never added).
  - `customerPaid` = some transaction that counts has an amount above 0 and a `gateway` other than `manual` (any case).
  - `verdict` = `risk.recommendation` exactly as given (`'NONE'` stays `'NONE'`); `null` only when Shopify sent no `risk` block or no recommendation. Today's record cannot tell the two apart (F9), and part 1c depends on the difference.
  - The `shopifyOrderId` is turned into `gid://shopify/Order/<id>`, as `readOrderGate` does (`src/order-gate.ts:43`).

- [ ] **Step 1: Write the failing tests** in `tests/shopify-order-money.test.ts`.

```ts
import { describe, it, expect } from 'vitest';
import { readOrderMoney, ORDER_MONEY_QUERY } from '../src/shopify-order-money';
import type { AdminGraphql } from '../src/shopify-admin';

const m = (amount: string, currencyCode = 'GBP') => ({ shopMoney: { amount, currencyCode } });
const tx = (over: Record<string, unknown> = {}) => ({ kind: 'SALE', status: 'SUCCESS', gateway: 'shopify_payments', test: false, amountSet: m('24.99'), fees: [], ...over });
const order = (over: Record<string, unknown> = {}) => ({
  sourceName: 'web', discountCodes: ['WELCOME15'], paymentGatewayNames: ['shopify_payments'],
  risk: { recommendation: 'ACCEPT' }, shippingAddress: { countryCodeV2: 'GB' },
  currentTotalPriceSet: m('24.99'), currentTotalTaxSet: m('0.0'), currentTotalDutiesSet: null, currentTotalAdditionalFeesSet: null,
  currentTotalDiscountsSet: m('4.41'), totalShippingPriceSet: m('3.99'), totalRefundedSet: m('0.0'),
  transactions: [tx({ fees: [{ amount: { amount: '0.50', currencyCode: 'GBP' } }, { amount: { amount: '0.12', currencyCode: 'GBP' } }] })], ...over
});
const adminWith = (o: unknown, seen: { q?: string; v?: unknown } = {}): AdminGraphql =>
  (async (q: string, v?: unknown) => { seen.q = q; seen.v = v; return { order: o }; }) as unknown as AdminGraphql;

describe('readOrderMoney', () => {
  it('maps a paid web order', async () => {
    const seen: { q?: string; v?: unknown } = {};
    expect(await readOrderMoney(adminWith(order(), seen), '8506621854034')).toEqual({ ok: true, facts: {
      currency: 'GBP', paid: 24.99, tax: 0, duties: 0, shipping: 3.99, discounts: 4.41, refunded: 0, fee: 0.62,
      gateways: ['shopify_payments'], sourceName: 'web', discountCodes: ['WELCOME15'], verdict: 'ACCEPT', customerPaid: true, shipCountry: 'GB' } });
    expect(seen.q).toBe(ORDER_MONEY_QUERY);
    expect(seen.v).toEqual({ id: 'gid://shopify/Order/8506621854034' });
  });
  it('answers null facts when Shopify has no such order', async () => {
    expect(await readOrderMoney(adminWith(null), '1')).toEqual({ ok: true, facts: null });
  });
  it('a refused field is "could not tell", never a throw', async () => {
    const admin = (async () => { throw new Error("Field 'sourceName' doesn't exist on type 'Order'"); }) as unknown as AdminGraphql;
    expect(await readOrderMoney(admin, '1')).toEqual({ ok: false, error: "Field 'sourceName' doesn't exist on type 'Order'" });
  });
  it('keeps "no recommendation" apart from no verdict at all', async () => {
    expect(await readOrderMoney(adminWith(order({ risk: { recommendation: 'NONE' } })), '1')).toMatchObject({ facts: { verdict: 'NONE' } });
    expect(await readOrderMoney(adminWith(order({ risk: null })), '1')).toMatchObject({ facts: { verdict: null } });
  });
  it('adds duties and import fees together', async () => {
    expect(await readOrderMoney(adminWith(order({ currentTotalDutiesSet: m('2.00'), currentTotalAdditionalFeesSet: m('1.50') })), '1')).toMatchObject({ facts: { duties: 3.5 } });
  });
  it('has no fee when Shopify records none, and never adds a fee in another currency', async () => {
    expect(await readOrderMoney(adminWith(order({ transactions: [tx()] })), '1')).toMatchObject({ facts: { fee: null } });
    expect(await readOrderMoney(adminWith(order({ transactions: [tx({ fees: [{ amount: { amount: '0.90', currencyCode: 'USD' } }] })] })), '1')).toMatchObject({ facts: { fee: null } });
  });
  it('ignores a failed, a refund and a test transaction', async () => {
    const failed = tx({ status: 'FAILURE', fees: [{ amount: { amount: '9.99', currencyCode: 'GBP' } }] });
    const refund = tx({ kind: 'REFUND', fees: [{ amount: { amount: '9.99', currencyCode: 'GBP' } }] });
    const test = tx({ test: true, fees: [{ amount: { amount: '9.99', currencyCode: 'GBP' } }] });
    expect(await readOrderMoney(adminWith(order({ transactions: [failed, refund, test] })), '1')).toMatchObject({ facts: { fee: null, customerPaid: false } });
  });
  it('an order marked paid by hand, or free, took no customer payment', async () => {
    expect(await readOrderMoney(adminWith(order({ transactions: [tx({ gateway: 'manual' })] })), '1')).toMatchObject({ facts: { customerPaid: false } });
    expect(await readOrderMoney(adminWith(order({ currentTotalPriceSet: m('0.0'), transactions: [] })), '1')).toMatchObject({ facts: { paid: 0, customerPaid: false } });
  });
  it('carries a refund', async () => {
    expect(await readOrderMoney(adminWith(order({ currentTotalPriceSet: m('19.99'), totalRefundedSet: m('5.00') })), '1')).toMatchObject({ facts: { paid: 19.99, refunded: 5 } });
  });
  it('asks for and keeps nothing personal', async () => {
    const r = await readOrderMoney(adminWith(order()), '1');
    expect(ORDER_MONEY_QUERY).not.toMatch(/\b(name|firstName|lastName|address1|address2|city|province|zip|email|phone|customer)\b/i);
    expect(Object.keys((r as { facts: object }).facts).sort()).toEqual(['currency', 'customerPaid', 'discountCodes', 'discounts', 'duties', 'fee', 'gateways', 'paid', 'refunded', 'shipCountry', 'shipping', 'sourceName', 'tax', 'verdict']);
  });
});
```

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run tests/shopify-order-money.test.ts`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement `src/shopify-order-money.ts`** to the Interfaces block, in the shape of `readOrderGate` (one `try`, no throw).

- [ ] **Step 4: Check the query against Shopify's schema.** Load the `shopify-plugin:shopify-admin` skill and validate `ORDER_MONEY_QUERY` with its validator. These fields were found on shopify.dev on 2026-12-17 in the 2026-10 version's pages: `currentTotalPriceSet`, `currentTotalTaxSet`, `currentTotalDutiesSet`, `currentTotalAdditionalFeesSet`, `totalShippingPriceSet`, `paymentGatewayNames`, `risk.recommendation`, `transactions` with `fees`. Not looked up: `sourceName`, `discountCodes`, `currentTotalDiscountsSet`, `totalRefundedSet`. The worker is pinned at `2026-04`, which the validator may not offer. If it rejects a field: remove the field from the query, give its fact the value a null would give (0, `null` or `[]`), say which in a comment above the query, and change the fixture and the expected value for that fact in the Step 1 tests to match. Do not run the query against the shop from outside the worker: Task 9 is where it first meets the live shop.

- [ ] **Step 5: Run and see them pass**

Run: `npx vitest run tests/shopify-order-money.test.ts` then `npm run typecheck` then `npm run lint`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/shopify-order-money.ts tests/shopify-order-money.test.ts
aramid check --staged
git commit -m "feat(orders): read an order's money and raw fraud verdict from Shopify"
git push
```

### Task 5: Read CJ's bill

**Files:**
- Modify: `src/cj.ts` (add one method after `findOrderByNumber`, near line 697)
- Test: `tests/cj.test.ts`

**Interfaces:**
- Produces, on `CjClient`:

```ts
/** CJ's own amounts for an order, in US dollars, and when CJ says it was
 *  paid. Reads the order detail by a CJ order id or by the order number
 *  PawScout gave CJ. The detail also holds the recipient's name and address,
 *  which never leave this method. A figure CJ did not send (missing, null or
 *  an empty string), or one that is not a number of zero or more, is null. */
async getOrderBill(orderIdOrNumber: string): Promise<{
  status: string; itemsUsd: number | null; deliveryUsd: number | null; totalUsd: number | null;
  paymentDate: string | null; cjOrderCode: string | null; numericId: string | null;
} | null>
```

- CJ's field names, from CJ's order API documentation (read 2026-12-17): `productAmount`, `postageAmount`, `orderAmount`, `paymentDate`, `orderStatus`, `cjOrderCode`, `orderId`. The three amounts have never been seen on a live answer by PawScout; Task 9 shows whether they are right. Same call as `findOrderByNumber`: `GET /shopping/order/getOrderDetail` with `{ orderId }`.

- [ ] **Step 1: Write the failing tests** in `tests/cj.test.ts`, in a new `describe('CjClient.getOrderBill')`. The `detailFetch` helper is local to `describe('CjClient.findOrderByNumber')` (line 342): copy its four lines into the new `describe`.

```ts
it('answers CJ\'s amounts, status, payment date and both ids, and nothing personal', async () => {
  const calls: string[] = [];
  const cj = new CjClient(async () => 'tok', detailFetch({
    orderId: '2612011345150667400', orderNum: '8600000000001', cjOrderCode: 'SD2612011345150667400', orderStatus: 'DELIVERED',
    productAmount: 9.8, postageAmount: '6.94', orderAmount: 16.74, paymentDate: '2026-12-01 14:02:11',
    shippingCustomerName: 'Jane Doe', shippingAddress: '1 High St', shippingPhone: '07000000000'
  }, calls));
  const bill = await cj.getOrderBill('SD2612011345150667400');
  expect(bill).toEqual({ status: 'DELIVERED', itemsUsd: 9.8, deliveryUsd: 6.94, totalUsd: 16.74, paymentDate: '2026-12-01 14:02:11', cjOrderCode: 'SD2612011345150667400', numericId: '2612011345150667400' });
  expect(calls[0]).toContain('/shopping/order/getOrderDetail');
  expect(calls[0]).toContain('orderId=SD2612011345150667400');
  expect(JSON.stringify(bill)).not.toMatch(/Jane|High St|07000/);
});
it('gives null for a figure CJ did not send, sent empty, or that is not a number of zero or more', async () => {
  const cj = new CjClient(async () => 'tok', detailFetch({ orderId: '1', orderStatus: 'CREATED', productAmount: 'n/a', postageAmount: -1, orderAmount: null, paymentDate: '' }));
  expect(await cj.getOrderBill('1')).toEqual({ status: 'CREATED', itemsUsd: null, deliveryUsd: null, totalUsd: null, paymentDate: null, cjOrderCode: null, numericId: '1' });
  const empty = new CjClient(async () => 'tok', detailFetch({ orderId: '1', orderStatus: 'CREATED', productAmount: '', postageAmount: null }));
  expect(await empty.getOrderBill('1')).toMatchObject({ itemsUsd: null, deliveryUsd: null, totalUsd: null });
});
it('keeps a real zero', async () => {
  const cj = new CjClient(async () => 'tok', detailFetch({ orderId: '1', orderStatus: 'CREATED', productAmount: 3.2, postageAmount: 0, orderAmount: 3.2 }));
  expect(await cj.getOrderBill('1')).toMatchObject({ itemsUsd: 3.2, deliveryUsd: 0, totalUsd: 3.2 });
});
it('answers null when CJ holds no such order', async () => {
  expect(await new CjClient(async () => 'tok', detailFetch(null)).getOrderBill('1')).toBeNull();
});
```

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run tests/cj.test.ts`
Expected: FAIL, `getOrderBill` is not a function.

- [ ] **Step 3: Implement `getOrderBill` in `src/cj.ts`** to the Interfaces block. `Number(null)` and `Number('')` are both 0, so test for missing, null and `''` before converting.

- [ ] **Step 4: Run and see them pass**

Run: `npx vitest run tests/cj.test.ts` then `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/cj.ts tests/cj.test.ts
aramid check --staged
git commit -m "feat(cj): read CJ's own amounts and payment date for an order"
git push
```

### Task 6: The `order_money` table, its store methods, erasure, and the failure counter

**Files:**
- Create: `migrations/0051_order_money.sql`
- Modify: `src/tenant-store.ts`: `OrderEventKind` (line 266); `redactOrders` (line 800) and `redactShop` (line 872); `countTrailingOrderEvents` (line 1314); new methods beside the order methods near line 1300
- Test: `tests/order-money-store.test.ts` (new), `tests/order-events-store.test.ts`

**Interfaces:**
- The migration, in full:

```sql
-- "See the money" (order flow part 1a, owner 2026-12-17).
--
-- One row per order: what Shopify says about its money, what CJ quoted and
-- billed, and the profit sum worked out from them. Read and shown only:
-- nothing acts on this table yet. It holds no name, address, email or phone.
-- next_read_at is also the claim: a run that reads an order pushes it into
-- the future in the same statement that checks it is due, so two runs at
-- once cannot both read one order.
CREATE TABLE order_money (
  shop             TEXT NOT NULL,
  shopify_order_id TEXT NOT NULL,
  facts_json       TEXT,
  facts_at         TEXT,
  cj_quote_json    TEXT,
  cj_bill_json     TEXT,
  cj_bill_at       TEXT,
  sum_json         TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_read_at     TEXT,
  done             INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (shop, shopify_order_id)
);
```

- Produces, in `src/tenant-store.ts`:

```ts
export interface OrderMoneyRow {
  shop: string; shopify_order_id: string;
  facts_json: string | null; facts_at: string | null;
  cj_quote_json: string | null; cj_bill_json: string | null; cj_bill_at: string | null;
  sum_json: string | null; attempts: number; next_read_at: string | null; done: number;
  created_at: string; updated_at: string;
}
// OrderEventKind gains: | 'money-read'

// on TenantStore:
/** Orders made since `sinceIso` that have no money row, or one that is not
 *  done and is due. Oldest first. */
ordersNeedingMoneyRead(nowIso: string, sinceIso: string, limit: number): Promise<OrderRow[]>;
/** Makes the row if it is missing, then takes the read for this caller by
 *  moving next_read_at to `untilIso` and adding 1 to attempts, in one
 *  statement that also checks the row is not done and is due. True only for
 *  the caller that now owns the read. */
claimOrderMoneyRead(shopifyOrderId: string, nowIso: string, untilIso: string): Promise<boolean>;
/** A JSON field left out keeps its stored value. facts_at and cj_bill_at are
 *  set to nowIso when their field is given. */
saveOrderMoney(shopifyOrderId: string, patch: { factsJson?: string; cjQuoteJson?: string; cjBillJson?: string; sumJson?: string; nextReadAt: string | null; done: boolean }, nowIso: string): Promise<void>;
getOrderMoney(shopifyOrderId: string): Promise<OrderMoneyRow | null>;
listOrderMoney(shopifyOrderIds: string[]): Promise<Map<string, OrderMoneyRow>>;
/** SUM(commission_gbp) over affiliate_orders rows for this order with
 *  eligible = 1; 0 when there is none. */
affiliateCommissionForOrder(shopifyOrderId: string): Promise<number>;
```

- Changed: `redactOrders` and `redactShop` each delete the matching `order_money` rows in the same batch as `order_events`. `countTrailingOrderEvents` steps over a `'money-read'` line the way it steps over another alert's markers: a money line written between two failures must not restart the "4 in a row" count that raises an owner alert.

- [ ] **Step 1: Write the failing tests** in `tests/order-money-store.test.ts`.

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });

const SHOP = 'a.myshopify.com';
const SHOP2 = 'b.myshopify.com';
const NOW = '2026-12-17T12:00:00.000Z';
const LATER = '2026-12-17T12:10:00.000Z';
const SINCE = '2026-11-02T12:00:00.000Z';

async function seedOrder(store: TenantStore, shop: string, id: string, createdAt = '2026-12-17T11:00:00.000Z') {
  await store.insertOrderIfNew({ shopifyOrderId: id, orderName: '#' + id, totalPrice: 15, currency: 'GBP', financialStatus: 'paid', riskLevel: null, status: 'queued', holdReasons: [], addressJson: null, lineItemsJson: null, fulfilAfter: null });
  await env.DB.prepare('UPDATE orders SET created_at = ?1 WHERE shop = ?2 AND shopify_order_id = ?3').bind(createdAt, shop, id).run();
}

describe('order money store', () => {
  it('an order with no money row needs a read; a done one and a not yet due one do not', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, SHOP, 'A', '2026-12-17T11:01:00.000Z');
    await seedOrder(store, SHOP, 'B', '2026-12-17T11:02:00.000Z');
    await seedOrder(store, SHOP, 'C', '2026-12-17T11:03:00.000Z');
    expect(await store.claimOrderMoneyRead('B', NOW, LATER)).toBe(true);
    await store.saveOrderMoney('B', { nextReadAt: null, done: true }, NOW);
    expect(await store.claimOrderMoneyRead('C', NOW, LATER)).toBe(true); // due again only at LATER
    expect((await store.ordersNeedingMoneyRead(NOW, SINCE, 10)).map((o) => o.shopify_order_id)).toEqual(['A']);
    expect((await store.ordersNeedingMoneyRead(LATER, SINCE, 10)).map((o) => o.shopify_order_id)).toEqual(['A', 'C']);
  });
  it('leaves out an order made before the look-back, respects the limit, oldest first', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, SHOP, 'OLD', '2026-10-08T12:00:00.000Z');
    await seedOrder(store, SHOP, 'N1', '2026-12-01T12:00:00.000Z');
    await seedOrder(store, SHOP, 'N2', '2026-12-02T12:00:00.000Z');
    expect((await store.ordersNeedingMoneyRead(NOW, SINCE, 1)).map((o) => o.shopify_order_id)).toEqual(['N1']);
    expect((await store.ordersNeedingMoneyRead(NOW, SINCE, 10)).map((o) => o.shopify_order_id)).toEqual(['N1', 'N2']);
  });
  it('a second claim in the same moment is refused, and a done row is never claimed', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, SHOP, 'A');
    expect(await store.claimOrderMoneyRead('A', NOW, LATER)).toBe(true);
    expect(await store.claimOrderMoneyRead('A', NOW, LATER)).toBe(false);
    expect((await store.getOrderMoney('A'))?.attempts).toBe(1);
    await store.saveOrderMoney('A', { nextReadAt: null, done: true }, NOW);
    expect(await store.claimOrderMoneyRead('A', LATER, LATER)).toBe(false);
  });
  it('saving one field keeps the others, and stamps the time of the field given', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, SHOP, 'A');
    await store.claimOrderMoneyRead('A', NOW, LATER);
    await store.saveOrderMoney('A', { factsJson: '{"paid":24.99}', sumJson: '{"ok":false}', nextReadAt: LATER, done: false }, NOW);
    await store.saveOrderMoney('A', { cjBillJson: '{"totalUsd":16.74}', nextReadAt: null, done: true }, LATER);
    expect(await store.getOrderMoney('A')).toMatchObject({ facts_json: '{"paid":24.99}', facts_at: NOW, cj_bill_json: '{"totalUsd":16.74}', cj_bill_at: LATER, sum_json: '{"ok":false}', next_read_at: null, done: 1 });
  });
  it('lists rows by order id, for this shop only', async () => {
    const a = new TenantStore(env.DB, SHOP); const b = new TenantStore(env.DB, SHOP2);
    await seedOrder(a, SHOP, 'A'); await seedOrder(b, SHOP2, 'A');
    await a.claimOrderMoneyRead('A', NOW, LATER);
    expect([...(await a.listOrderMoney(['A', 'Z'])).keys()]).toEqual(['A']);
    expect((await b.listOrderMoney(['A'])).size).toBe(0);
    expect((await a.listOrderMoney([])).size).toBe(0);
  });
  it('adds up an order\'s eligible affiliate commission, and is 0 when there is none', async () => {
    const store = new TenantStore(env.DB, SHOP);
    const ins = `INSERT INTO affiliate_orders (shop, shopify_order_id, voucher_id, gross_gbp, discount_gbp, commission_gbp, eligible, created_at, updated_at) VALUES (?1, 'A', ?2, 30, 3, ?3, ?4, ?5, ?5)`;
    await env.DB.prepare(ins).bind(SHOP, 'V1', 1.25, 1, NOW).run();
    await env.DB.prepare(ins).bind(SHOP, 'V2', 9.99, 0, NOW).run();
    expect(await store.affiliateCommissionForOrder('A')).toBe(1.25);
    expect(await store.affiliateCommissionForOrder('NONE')).toBe(0);
  });
  it('erasing an order, and erasing the shop, removes its money row', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, SHOP, 'A'); await seedOrder(store, SHOP, 'B');
    await store.claimOrderMoneyRead('A', NOW, LATER); await store.claimOrderMoneyRead('B', NOW, LATER);
    await store.redactOrders(['A']);
    expect(await store.getOrderMoney('A')).toBeNull();
    expect(await store.getOrderMoney('B')).not.toBeNull();
    await store.redactShop();
    expect(await store.getOrderMoney('B')).toBeNull();
  });
});
```

And in `tests/order-events-store.test.ts`, after the test at line 87:

```ts
it('countTrailingOrderEvents steps over a money-read line', async () => {
  const store = new TenantStore(env.DB, SHOP);
  await store.addOrderEvent('O1', 'gate-unreadable', 'a');
  await store.addOrderEvent('O1', 'gate-unreadable', 'b');
  await store.addOrderEvent('O1', 'money-read', 'profit GBP 1.00');
  await store.addOrderEvent('O1', 'gate-unreadable', 'c');
  expect(await store.countTrailingOrderEvents('O1', 'gate-unreadable', 'any alert subject')).toBe(3);
});
```

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run tests/order-money-store.test.ts tests/order-events-store.test.ts`
Expected: FAIL (the methods do not exist; `'money-read'` is not an `OrderEventKind`).

- [ ] **Step 3: Write `migrations/0051_order_money.sql`** exactly as in the Interfaces block.

- [ ] **Step 4: Change `src/tenant-store.ts`.** Add `'money-read'` to `OrderEventKind`, add `OrderMoneyRow` and the six methods (follow `claimDueOrder`, line 1134, for the claim and `updateOrder`, line 1220, for the `COALESCE` pattern; `claimOrderMoneyRead` is an `INSERT ... ON CONFLICT DO NOTHING` followed by the conditional `UPDATE`, and only the `UPDATE`'s change count decides the answer). Add the `order_money` delete to both erasure batches. In `countTrailingOrderEvents`, a row whose kind is `'money-read'` is stepped over.

- [ ] **Step 5: Run and see them pass**

Run: `npx vitest run tests/order-money-store.test.ts tests/order-events-store.test.ts tests/tenant-store.test.ts tests/sales-invoice.test.ts` then `npm run typecheck` then `npm run lint`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add migrations/0051_order_money.sql src/tenant-store.ts tests/order-money-store.test.ts tests/order-events-store.test.ts
aramid check --staged
git commit -m "feat(orders): the order_money table, its store methods and its erasure"
git push
```

### Task 7: The observer step

**Files:**
- Modify: `src/freight-trail.ts` (one reader)
- Create: `src/order-money-run.ts`
- Modify: `src/fulfil-run.ts:145-153` (`countTrailingFreightFailures`) and `:1386` (`runOrderPipelineForShop`: one guarded call, last)
- Test: `tests/order-money-run.test.ts` (new), `tests/fulfil-run.test.ts`

**Interfaces:**
- Consumes: Tasks 3 to 6; `freightQuotedDetail` from `src/freight-trail.ts`; `CJ_CALL_GAP_MS` from `src/variant-freight.ts`; `OrderLineItem` from `src/fulfil.ts`; `CjDetail`, `CjClient` from `src/cj.ts`.
- Produces:

```ts
// src/freight-trail.ts
/** The newest freight-quoted line's route and live figure, or null when the
 *  trail has none or the newest one cannot be read. */
export function quotedLiveFromTrail(trail: { kind: string; detail: string | null }[]): { from: string; to: string; liveUsd: number } | null;

// src/order-money-run.ts
export const MONEY_READS_PER_RUN = 5;
export const MONEY_LOOKBACK_DAYS = 45;
export const MONEY_CLAIM_MINUTES = 10;

/** When an order's money should be read next, or that there is nothing more
 *  to learn. */
export function nextMoneyRead(i: { ageHours: number; status: OrderRow['status']; hasCjOrder: boolean; feeRecorded: boolean; billRead: boolean; billPaid: boolean }): { done: true } | { done: false; afterMinutes: number };

/** The price PawScout holds for the size a line names: matched by sku, or the
 *  only size when there is just one. Null when it cannot be told. */
export function storedUnitPriceUsd(detail: CjDetail, sku: string): number | null;

/** What the console is given for one order. */
export function moneyView(row: OrderMoneyRow | undefined): MoneyView | null;

/** Reads and records the money of up to MONEY_READS_PER_RUN orders. Never
 *  throws. Acts on nothing. */
export async function observeOrderMoney(
  store: TenantStore, admin: AdminGraphql, cj: Pick<CjClient, 'getOrderBill'>, cfg: TenantConfig,
  opts?: { clock?: () => number; pause?: (ms: number) => Promise<void> }
): Promise<{ read: number; failed: number }>;
```

- `nextMoneyRead` rules, in this order:
  1. `ageHours > 45 * 24`: done.
  2. `feeSettled = feeRecorded || ageHours > 48`.
  3. `cjSettled`: with no CJ order, `status === 'cancelled'`; with one, `billRead && (billPaid || status === 'fulfilled' || status === 'cancelled')`.
  4. Both settled: `afterMinutes` is 1440 (read once a day, so a later refund, fee or commission change is seen). A row is never done inside the look-back. Otherwise `afterMinutes` is 15 while `ageHours < 2`, else 360. (Changed after the whole-branch review: "both settled" used to close the row for good. The test blocks further down in this task show the first version; the test files are the authority.)
- `observeOrderMoney`, for each order from `ordersNeedingMoneyRead(now, now - 45 days, 5)`:
  1. `claimOrderMoneyRead(id, now, now + 10 minutes)`. Refused: skip it, count nothing.
  2. `readOrderMoney`. `ok: false`: `saveOrderMoney` with `nextReadAt` an hour on, `done: false`, and `sumJson` `{"ok":false,"why":"Shopify could not be read"}` ONLY when the row has no `sum_json` yet; write no trail line; count a failure; next order. `facts: null` (Shopify has no such order): save `done: true`; count a read; next order.
  3. The trail is read once: `const trail = await store.listOrderEvents(id)`.
  4. The quote: `quotedLiveFromTrail(trail)` gives the delivery figure and the route (`domestic` is `from === to`). The items figure is the sum over ALL the order's lines of `quantity * storedUnitPriceUsd(detail, sku ?? '')`, the detail read with `store.getWarehouseProduct(li.cjPid)`. If any line has no `cjPid`, no stored product or no price, or there is no quote line, there is no quote at all (never a quote for part of a basket). No CJ call is made for the quote: the stored price is last night's, which is enough to see the money, and part 1c reads it live.
  5. The bill, when the order has a `cj_order_id`: `pause(CJ_CALL_GAP_MS)`, then `cj.getOrderBill(cj_order_id)` in its own `try`. A bill this run read is the bill used below only when CJ answered as the order asked for (its `cjOrderCode` or its `numericId` equals `cj_order_id`); then it is stored together with the CJ order id it was read for (key `forOrder`). A bill that answers as another order is not used and not stored, and no stored bill stands in for it. A null (CJ holds no such order) means no bill is used. Only a throw falls back to a stored bill, and only when that bill was read for this same `cj_order_id` and the trail holds no `supplier-order-deleted` or `supplier-order-gone` line newer than the row's `cj_bill_at`; otherwise no bill is used. A stored bill is never erased by a throw or a null. With no `cj_order_id` no bill is used.
  6. The cost for the sum, first that applies:
     - the bill, when its `status` is not `TRASH` or `CANCELLED` and `totalUsd` is a number above 0: the split `{ itemsUsd, deliveryUsd }` when both are numbers and add up to `totalUsd` within one cent; otherwise `{ itemsUsd: totalUsd, deliveryUsd: 0 }`. CJ's total is what CJ charges (spec 7.7 step 2).
     - the bill's split, when `totalUsd` is null and `itemsUsd` and `deliveryUsd` are both numbers.
     - every bill cost is `basis: 'bill', domestic: false`.
     - the quote: `basis: 'quote'`.
     - none: the result is `{ ok: false, why: 'no CJ cost yet' }`.
  7. `profitSum(facts, cost, await store.affiliateCommissionForOrder(id), moneySettings(cfg))`.
  8. The trail line is `sumLine(sum)`, or `not worked out: <why>`, followed by `; verdict <verdict>` (`none given` for null). It is written with `addOrderEvent(id, 'money-read', line)` only when it differs from the newest `'money-read'` line already in `trail`. So a new sum, and a verdict that arrives late, each get one line with its time, and an unchanged order gets none.
  9. `saveOrderMoney` with the facts, the quote (when there is one), the bill (when this run read one), the sum, and `nextMoneyRead(...)` turned into `nextReadAt` and `done`. Inputs: `ageHours` from the order's `created_at`; `feeRecorded` is `facts.fee !== null`; `billRead` is "a bill is used this run (read now, or a stored one that passed rule 5) AND it gives a usable cost or says TRASH or CANCELLED", so a bill with no figure in it never settles a row; `billPaid` is that bill's `paymentDate !== null`. Count a read.
  - A throw anywhere inside one order is caught, logged with `console.warn` naming only the order id, counted as a failure, and the loop goes on.
- `moneyView`: `null` for no row; otherwise `{ sum, why }` parsed from `sum_json` (both null when it is null), `verdict` from `facts_json` (null when there are no facts), `readAt` = `facts_at`.
- `countTrailingFreightFailures` steps over a `'money-read'` line, beside the two kinds it already steps over (`'gate-passed'`, `'stock-ok'`).
- In `runOrderPipelineForShop`, after the affiliate attribution step and immediately before the job stamp, in its own `try`/`catch` that only logs: `await observeOrderMoney(store, admin, cj, cfg)`. Both of the function's early returns (no tenant or config; no CJ credential) skip it, which is accepted for part 1a.

- [ ] **Step 1: Write the failing tests** in `tests/order-money-run.test.ts`. Copy the three fixture helpers `m`, `tx` and `order` word for word from `tests/shopify-order-money.test.ts` (Task 4) to just below the imports.

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';
import { observeOrderMoney, moneyView, nextMoneyRead, storedUnitPriceUsd } from '../src/order-money-run';
import { freightQuotedDetail, quotedLiveFromTrail } from '../src/freight-trail';
import type { AdminGraphql } from '../src/shopify-admin';
import type { CjDetail } from '../src/cj';
import { DEFAULT_GATES, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_INBOX, type TenantConfig } from '../src/types';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });

// m, tx, order: copied from tests/shopify-order-money.test.ts

const SHOP = 'money.myshopify.com';
const cfg = (): TenantConfig => ({ collectionMap: {}, gates: DEFAULT_GATES, pricing: { ...DEFAULT_PRICING, fxUsdToGbp: 0.78, fxBufferPct: 2 }, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: { mode: 'pawscout', createOnly: true }, inbox: DEFAULT_INBOX, target: 12 });
const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const opts = { clock: () => NOW, pause: async () => {} };
const at = (minutes: number) => ({ ...opts, clock: () => NOW + minutes * 60_000 });
const ADDRESS = { name: 'Jane Doe', phone: '07000000000', address1: '1 High St', address2: '', city: 'London', province: 'England', zip: 'E1 1AA', countryCode: 'GB' };
const LINE = { productId: 'gid://shopify/Product/1', variantId: 'gid://shopify/ProductVariant/1', sku: 'SKU1', quantity: 1, price: 24.99, cjPid: 'P1' };
const QUOTED = freightQuotedDetail('CN', 'GB', 1, { priceUsd: 5.94, days: '8-12', name: 'CJPacket' }, 5.94);

async function seedProduct(store: TenantStore, cjPid: string, sku: string, vid: string, sellPriceUsd: number) {
  const detail: CjDetail = { pid: cjPid, nameEn: 'X', images: [], descriptionHtml: '', variants: [{ vid, name: 'M', sellPriceUsd, sku }], listedNum: 1, categoryName: 'Pet Toys', origin: 'CN' };
  await store.putWarehouseProduct({ cjPid, category: 'pet-toys', title: 'X', detailJson: JSON.stringify(detail), priceUsd: sellPriceUsd, listedNum: 1, stock: 50 });
}
async function seedOrder(store: TenantStore, id: string, over: Record<string, unknown> = {}, createdAt = '2026-12-17T11:30:00.000Z') {
  await store.insertOrderIfNew({ shopifyOrderId: id, orderName: '#' + id, totalPrice: 24.99, currency: 'GBP', financialStatus: 'paid', riskLevel: null, status: 'queued', holdReasons: [],
    addressJson: JSON.stringify(ADDRESS), lineItemsJson: JSON.stringify([LINE]), fulfilAfter: null, ...over });
  await env.DB.prepare('UPDATE orders SET created_at = ?1 WHERE shop = ?2 AND shopify_order_id = ?3').bind(createdAt, SHOP, id).run();
}
// Task 4's order fixture with no recorded fee, so the fee is the estimate.
const shopifyOrder = (over: Record<string, unknown> = {}) => order({ transactions: [tx()], ...over });
const adminWith = (o: unknown): AdminGraphql => (async () => ({ order: o })) as unknown as AdminGraphql;
const noBill = { getOrderBill: async () => null };
const bill = (over: Record<string, unknown> = {}) => ({ getOrderBill: async (id: string) => ({ status: 'UNSHIPPED', itemsUsd: 9.8, deliveryUsd: 6.94, totalUsd: 16.74, paymentDate: null, cjOrderCode: id, numericId: '9', ...over }) });
const moneyLines = async (store: TenantStore, id: string) => (await store.listOrderEvents(id)).filter((e) => e.kind === 'money-read').map((e) => e.detail);

describe('observeOrderMoney', () => {
  it('records the facts, the quote sum and one trail line for an order with a delivery quote', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A');
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    expect(await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts)).toEqual({ read: 1, failed: 0 });
    expect(moneyView(await store.getOrderMoney('A') ?? undefined)).toMatchObject({ sum: { paid: 24.99, cjItems: 8.11, cjDelivery: 5.2, fee: 0.62, feeEstimated: true, profit: 11.06, basis: 'quote', passes: true }, why: null, verdict: 'ACCEPT' });
    expect(await moneyLines(store, 'A')).toEqual(["profit GBP 11.06: paid 24.99, tax 0.00, duties 0.00, CJ items 8.11, CJ delivery 5.20, fee 0.62 (estimated), commission 0.00; on CJ's quote; minimum 3.00; verdict ACCEPT"]);
  });
  it('multiplies by the quantity ordered', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A', { lineItemsJson: JSON.stringify([{ ...LINE, quantity: 2 }]) });
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder({ currentTotalPriceSet: m('49.98') })), noBill, cfg(), opts);
    expect(moneyView(await store.getOrderMoney('A') ?? undefined)).toMatchObject({ sum: { paid: 49.98, cjItems: 16.21, cjDelivery: 5.2, fee: 1.25, profit: 27.32 } });
  });
  it('judges on CJ\'s bill once a CJ order exists, and stores the payment date', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'awaiting-payment' });
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    await observeOrderMoney(store, adminWith(shopifyOrder()), bill({ paymentDate: '2026-12-17 11:45:00' }), cfg(), opts);
    const row = (await store.getOrderMoney('A'))!;
    expect(moneyView(row)).toMatchObject({ sum: { basis: 'bill', cjItems: 7.8, cjDelivery: 5.52, profit: 11.05 } });
    expect(JSON.parse(row.cj_bill_json!)).toMatchObject({ paymentDate: '2026-12-17 11:45:00', totalUsd: 16.74 });
  });
  it('takes CJ\'s total when the bill gives no split, or a split that does not add up to it', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'awaiting-payment' }); await store.updateOrder('A', { cj_order_id: 'SD1' });
    await seedOrder(store, 'B', { status: 'awaiting-payment' }); await store.updateOrder('B', { cj_order_id: 'SD2' });
    const cj = { getOrderBill: async (id: string) => id === 'SD1'
      ? { status: 'UNSHIPPED', itemsUsd: null, deliveryUsd: null, totalUsd: 16.74, paymentDate: null, cjOrderCode: id, numericId: '9' }
      : { status: 'UNSHIPPED', itemsUsd: 9.8, deliveryUsd: 6.94, totalUsd: 18, paymentDate: null, cjOrderCode: id, numericId: '8' } };
    await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), opts);
    expect(moneyView(await store.getOrderMoney('A') ?? undefined)).toMatchObject({ sum: { basis: 'bill', cjItems: 13.32, cjDelivery: 0, profit: 11.05 } });
    expect(moneyView(await store.getOrderMoney('B') ?? undefined)).toMatchObject({ sum: { basis: 'bill', cjItems: 14.32, cjDelivery: 0, profit: 10.05 } });
  });
  it('does not judge on the bill of a CJ order that is deleted or cancelled', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A', { status: 'cancelled' });
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder()), bill({ status: 'TRASH' }), cfg(), opts);
    const row = (await store.getOrderMoney('A'))!;
    expect(moneyView(row)).toMatchObject({ sum: { basis: 'quote', profit: 11.06 } });
    expect(JSON.parse(row.cj_bill_json!)).toMatchObject({ status: 'TRASH' });
  });
  it('one line that cannot be matched gives "no CJ cost yet", never a profit on the rest', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A', { lineItemsJson: JSON.stringify([LINE, { ...LINE, sku: 'SKU2', cjPid: 'P2' }]) });
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts);
    expect(moneyView(await store.getOrderMoney('A') ?? undefined)).toMatchObject({ sum: null, why: 'no CJ cost yet', verdict: 'ACCEPT' });
    expect(await moneyLines(store, 'A')).toEqual(['not worked out: no CJ cost yet; verdict ACCEPT']);
  });
  it('a failed Shopify read is counted, changes nothing else, and is retried after an hour', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    const admin = (async () => { throw new Error("Field 'sourceName' doesn't exist on type 'Order'"); }) as unknown as AdminGraphql;
    expect(await observeOrderMoney(store, admin, noBill, cfg(), opts)).toEqual({ read: 0, failed: 1 });
    const row = (await store.getOrderMoney('A'))!;
    expect(row).toMatchObject({ facts_json: null, done: 0, next_read_at: '2026-12-17T13:00:00.000Z' });
    expect(moneyView(row)).toEqual({ sum: null, why: 'Shopify could not be read', verdict: null, readAt: null });
    expect(await moneyLines(store, 'A')).toEqual([]);
    expect((await store.getOrder('A'))?.status).toBe('queued');
  });
  it('a CJ failure loses nothing: the facts are kept and the quote is used', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A', { status: 'awaiting-payment' });
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    const cj = { getOrderBill: async () => { throw new Error('CJ down'); } };
    expect(await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), opts)).toEqual({ read: 1, failed: 0 });
    expect(moneyView(await store.getOrderMoney('A') ?? undefined)).toMatchObject({ sum: { basis: 'quote', profit: 11.06 } });
  });
  it('writes one line for an unchanged order, and a new one when the sum changes', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A');
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), at(0));
    await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), at(20));
    expect(await moneyLines(store, 'A')).toHaveLength(1);
    const withFee = shopifyOrder({ transactions: [tx({ fees: [{ amount: { amount: '0.75', currencyCode: 'GBP' } }] })] });
    await observeOrderMoney(store, adminWith(withFee), noBill, cfg(), at(40));
    expect(await moneyLines(store, 'A')).toHaveLength(2);
  });
  it('a fraud verdict that arrives late gets its own line', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    await observeOrderMoney(store, adminWith(shopifyOrder({ risk: null })), noBill, cfg(), at(0));
    await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), at(20));
    expect(await moneyLines(store, 'A')).toEqual(['not worked out: no CJ cost yet; verdict none given', 'not worked out: no CJ cost yet; verdict ACCEPT']);
  });
  it('two runs in the same moment read an order once', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    const [a, b] = await Promise.all([observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts), observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts)]);
    expect(a.read + b.read).toBe(1);
    expect(await moneyLines(store, 'A')).toHaveLength(1);
  });
  it('reads at most 5 orders a run', async () => {
    const store = new TenantStore(env.DB, SHOP);
    for (const id of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) await seedOrder(store, id);
    expect((await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts)).read).toBe(5);
  });
  it('a delivered, paid order from 16 days ago (the shape of #1004) is read once and is then done', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'fulfilled' }, '2026-12-01T13:40:00.000Z');
    await store.updateOrder('A', { cj_order_id: 'SD1' });
    const cj = bill({ status: 'DELIVERED', paymentDate: '2026-12-01 14:02:11' });
    await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), opts);
    expect((await store.getOrderMoney('A'))?.done).toBe(1);
    expect((await observeOrderMoney(store, adminWith(shopifyOrder()), cj, cfg(), at(24 * 60))).read).toBe(0);
  });
  it('an order Shopify no longer has is done, with nothing made up', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A');
    expect(await observeOrderMoney(store, adminWith(null), noBill, cfg(), opts)).toEqual({ read: 1, failed: 0 });
    expect(await store.getOrderMoney('A')).toMatchObject({ done: 1, facts_json: null, sum_json: null });
  });
  it('stores and writes nothing personal', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedProduct(store, 'P1', 'SKU1', 'V1', 10.19);
    await seedOrder(store, 'A');
    await store.addOrderEvent('A', 'freight-quoted', QUOTED);
    await observeOrderMoney(store, adminWith(shopifyOrder()), noBill, cfg(), opts);
    const written = JSON.stringify(await store.getOrderMoney('A')) + JSON.stringify(await store.listOrderEvents('A'));
    expect(written).not.toMatch(/Jane|High St|E1 1AA|07000000000/);
  });
  it('acts on nothing: the order, its holds and its status are as they were', async () => {
    const store = new TenantStore(env.DB, SHOP);
    await seedOrder(store, 'A', { status: 'held', holdReasons: ['high-risk'] });
    const before = await store.getOrder('A');
    await observeOrderMoney(store, adminWith(shopifyOrder({ risk: { recommendation: 'CANCEL' } })), noBill, cfg(), opts);
    expect(await store.getOrder('A')).toEqual(before);
  });
});

describe('nextMoneyRead', () => {
  const base = { ageHours: 1, status: 'queued' as const, hasCjOrder: false, feeRecorded: false, billRead: false, billPaid: false };
  it('reads a new order every 15 minutes, then every 6 hours', () => {
    expect(nextMoneyRead(base)).toEqual({ done: false, afterMinutes: 15 });
    expect(nextMoneyRead({ ...base, ageHours: 3 })).toEqual({ done: false, afterMinutes: 360 });
  });
  it('is done when the fee and the CJ side are settled', () => {
    expect(nextMoneyRead({ ...base, status: 'fulfilled', hasCjOrder: true, feeRecorded: true, billRead: true })).toEqual({ done: true });
    expect(nextMoneyRead({ ...base, ageHours: 60, status: 'awaiting-payment', hasCjOrder: true, billRead: true, billPaid: true })).toEqual({ done: true });
    expect(nextMoneyRead({ ...base, ageHours: 60, status: 'cancelled' })).toEqual({ done: true });
  });
  it('keeps reading an unpaid CJ order, and a fee that may still arrive', () => {
    expect(nextMoneyRead({ ...base, ageHours: 60, status: 'awaiting-payment', hasCjOrder: true, billRead: true })).toEqual({ done: false, afterMinutes: 360 });
    expect(nextMoneyRead({ ...base, ageHours: 20, status: 'cancelled' })).toEqual({ done: false, afterMinutes: 360 });
  });
  it('stops after 45 days whatever else', () => {
    expect(nextMoneyRead({ ...base, ageHours: 45 * 24 + 1 })).toEqual({ done: true });
  });
});

describe('quotedLiveFromTrail', () => {
  it('reads the newest quote line', () => {
    const line = (usd: number) => ({ kind: 'freight-quoted', detail: freightQuotedDetail('CN', 'GB', 2, { priceUsd: usd, days: '8-12', name: 'CJPacket' }, null) });
    expect(quotedLiveFromTrail([line(4), { kind: 'gate-passed', detail: null }, line(5.94)])).toEqual({ from: 'CN', to: 'GB', liveUsd: 5.94 });
    expect(quotedLiveFromTrail([{ kind: 'freight-quoted', detail: 'something else' }])).toBeNull();
    expect(quotedLiveFromTrail([])).toBeNull();
  });
});

describe('storedUnitPriceUsd', () => {
  const d = (variants: CjDetail['variants']): CjDetail => ({ pid: 'P', nameEn: 'X', images: [], descriptionHtml: '', variants, listedNum: 1, categoryName: 'c' });
  it('matches by sku, falls back to the only size, and refuses to guess between sizes', () => {
    expect(storedUnitPriceUsd(d([{ vid: 'a', name: 'S', sellPriceUsd: 4, sku: 'S1' }, { vid: 'b', name: 'M', sellPriceUsd: 6, sku: 'M1' }]), 'M1')).toBe(6);
    expect(storedUnitPriceUsd(d([{ vid: 'a', name: 'S', sellPriceUsd: 4, sku: 'S1' }]), 'OTHER')).toBe(4);
    expect(storedUnitPriceUsd(d([{ vid: 'a', name: 'S', sellPriceUsd: 4, sku: 'S1' }, { vid: 'b', name: 'M', sellPriceUsd: 6, sku: 'M1' }]), 'OTHER')).toBeNull();
    expect(storedUnitPriceUsd(d([{ vid: 'a', name: 'S', sellPriceUsd: 0, sku: 'S1' }]), 'S1')).toBeNull();
  });
});
```

Working for the figures above, at `usdToShop` 0.7956 and no recorded fee (fee 2.5% of what was paid):
  - quantity 2: items `2 x 10.19 x 0.7956 = 16.214` (16.21); delivery 5.20; fee `49.98 x 0.025 = 1.2495` (1.25); profit `49.98 - 16.21 - 5.20 - 1.25 = 27.32`.
  - bill, split: items `9.8 x 0.7956 = 7.797` (7.80); delivery `6.94 x 0.7956 = 5.521` (5.52); profit `24.99 - 7.80 - 5.52 - 0.62 = 11.05`.
  - bill, total only: `16.74 x 0.7956 = 13.318` (13.32); profit `24.99 - 13.32 - 0.62 = 11.05`.
  - bill, split that does not add up (9.8 + 6.94 is not 18): `18 x 0.7956 = 14.321` (14.32); profit `24.99 - 14.32 - 0.62 = 10.05`.

- [ ] **Step 2: Run and see them fail**

Run: `npx vitest run tests/order-money-run.test.ts`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Add `quotedLiveFromTrail` to `src/freight-trail.ts`.** It reads the shape `freightQuotedDetail` writes: the line starts `XX->YY, ` and holds `: live USD n.nn via `.

- [ ] **Step 4: Implement `src/order-money-run.ts`** to the Interfaces block and its rules.

- [ ] **Step 5: Run and see them pass**

Run: `npx vitest run tests/order-money-run.test.ts`
Expected: PASS.

- [ ] **Step 6: The freight failure counter.** In `tests/fulfil-run.test.ts`, find the test whose last line asserts the alert subject `"Order #O1: the supplier's delivery cost could not be checked"` after four failed quotes (the one ending at line 2949). Copy it under a new name, `a money line between failed quotes does not restart the count of four`, and in the copy write `await store.addOrderEvent('O1', 'money-read', 'profit GBP 1.00');` between the second and the third run. Run `npx vitest run tests/fulfil-run.test.ts`: the copy FAILS (no alert). Then make `countTrailingFreightFailures` (`src/fulfil-run.ts:145`) step over `'money-read'`, and run it again: PASS.

- [ ] **Step 7: Wire the observer into `runOrderPipelineForShop`** as the Interfaces block says. Run `python -P -m graphite impact src/fulfil-run.ts` first and read the callers it names.

- [ ] **Step 8: Run the whole suite**

Run: `npm test` then `npm run typecheck` then `npm run lint`
Expected: all PASS.

- [ ] **Step 9: Commit**

```bash
git add src/freight-trail.ts src/order-money-run.ts src/fulfil-run.ts tests/order-money-run.test.ts tests/fulfil-run.test.ts
aramid check --staged
git commit -m "feat(orders): read and record each order's money at the end of the order run (observe only)"
git push
```

### Task 8: Show the money on each order

**Files:**
- Modify: `src/index.ts:1667-1688` (`/api/orders`)
- Modify: `src/console/page.ts:965-972` (the row)
- Modify: `docs/RUNBOOK-ORDERS.md` (the timeline table near line 240, and one new section)
- Test: `tests/order-money-route.test.ts` (new), `tests/console.test.ts`

**Interfaces:**
- Consumes: `moneyView` (Task 7), `moneyRowText` (Task 3), `listOrderMoney` (Task 6).
- Produces: each order in the `/api/orders` answer gains `money: MoneyView | null` and `moneyText: string` (`moneyRowText(money)`, `''` when there is nothing). The text is built on the server, in TypeScript, where it is unit tested; the page only prints it.

- [ ] **Step 1: Write the failing route test** in `tests/order-money-route.test.ts`. Copy the head of `tests/fulfil-settings-route.test.ts` (its imports, `beforeEach`, `SHOP`, `SECRET`, `bearer` and `seed`), leaving out `LIVE`, the `saveFulfil` line and the `type Fulfil` import, which would be unused. Then this `post`:

```ts
async function post(path: string, body: unknown): Promise<Response> {
  return app.request(path, { method: 'POST', headers: { Authorization: `Bearer ${await bearer()}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }, { ...env, SHOPIFY_API_SECRET: SECRET } as unknown as Env);
}

it('the orders list carries each order\'s money view and its text, and nothing where none was read', async () => {
  const store = await seed();
  for (const id of ['A', 'B']) await store.insertOrderIfNew({ shopifyOrderId: id, orderName: '#' + id, totalPrice: 24.99, currency: 'GBP', financialStatus: 'paid', riskLevel: null, status: 'queued', holdReasons: [], addressJson: null, lineItemsJson: null, fulfilAfter: null });
  await store.claimOrderMoneyRead('A', '2026-12-17T12:00:00.000Z', '2026-12-17T12:10:00.000Z');
  const sum = { paid: 24.99, tax: 0, duties: 0, cjItems: 8.11, cjDelivery: 5.2, fee: 0.62, feeEstimated: true, commission: 0, refunded: 0, profit: 11.06, minimum: 3, basis: 'quote', passes: true };
  await store.saveOrderMoney('A', { factsJson: JSON.stringify({ verdict: 'ACCEPT' }), sumJson: JSON.stringify({ ok: true, sum }), nextReadAt: null, done: false }, '2026-12-17T12:00:00.000Z');
  const body = await (await post('/api/orders', {})).json() as { orders: { id: string; money: unknown; moneyText: string }[] };
  const a = body.orders.find((o) => o.id === 'A')!;
  expect(a.money).toEqual({ sum, why: null, verdict: 'ACCEPT', readAt: '2026-12-17T12:00:00.000Z' });
  expect(a.moneyText).toBe("Profit GBP 11.06 (paid 24.99, tax 0.00, CJ 13.31, fee 0.62 estimated) on CJ's quote · Shopify fraud verdict: ACCEPT · shown only, nothing acts on this yet");
  const b = body.orders.find((o) => o.id === 'B')!;
  expect(b.money).toBeNull();
  expect(b.moneyText).toBe('');
});
```

- [ ] **Step 2: Run and see it fail**

Run: `npx vitest run tests/order-money-route.test.ts`
Expected: FAIL, `money` is undefined.

- [ ] **Step 3: Add `money` and `moneyText` to `/api/orders`**: one `listOrderMoney` call for the listed ids; for each order `const money = moneyView(rows.get(o.shopify_order_id));` then `money, moneyText: moneyRowText(money)`.

- [ ] **Step 4: Run and see it pass**

Run: `npx vitest run tests/order-money-route.test.ts tests/order-owner-paid.test.ts tests/order-supplier-delete.test.ts tests/order-webhook-routes.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing console test** in `tests/console.test.ts`. It only looks for text in the page; it compiles nothing.

```ts
// 2026-12-17 (order flow part 1a): each order row prints the money line the
// server built (src/order-money.ts, moneyRowText). Shown only.
it('order rows print the money line the server sends, escaped', async () => {
  const html = await consolePage('test-api-key').text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  expect(scripts).toContain('esc(o.moneyText)');
});
```

- [ ] **Step 6: Run and see it fail**

Run: `npx vitest run tests/console.test.ts`
Expected: FAIL.

- [ ] **Step 7: Print it in the row** (`src/console/page.ts`, the `rows` builder at line 965): a variable `var money=o.moneyText?('<br><span class="muted">'+esc(o.moneyText)+'</span>'):'';` appended inside the status cell after `inv`. Use the class the page already uses for muted text.

- [ ] **Step 8: The runbook.** In `docs/RUNBOOK-ORDERS.md`:
  - In the table under "Reading an order's timeline", one new row: `money-read` | "PawScout read this order's money from Shopify and CJ and worked out its profit sum, or says why it could not. Written again only when the sum or Shopify's fraud verdict changes. Shown only: nothing acts on it."
  - A new section, "The money line on each order", saying in plain words: what each figure is and where it comes from (spec 7.3); that "on CJ's quote" uses last night's stored item price and the delivery quote taken when the order was checked, plus 10%, and "on CJ's bill" uses CJ's own total; that "fee estimated" means Shopify has recorded no fee for the payment; that the line is shown only and nothing acts on it until part 1c; that it covers orders made in the last 45 days; and the D1 read that shows the stored rows:

```
npx wrangler d1 execute pawscout --remote --json --command "SELECT shopify_order_id, sum_json, cj_bill_json, json_extract(facts_json,'$.fee') AS fee, json_extract(facts_json,'$.verdict') AS verdict, attempts, done FROM order_money"
```

  `docs/STATES.md` is not changed: part 1a adds no switch and no setting (the three constants in `moneySettings` become settings, and get their rows there, in part 1c).

- [ ] **Step 9: Run everything**

Run: `npm test` then `npm run typecheck` then `npm run lint`
Expected: all PASS.

- [ ] **Step 10: Commit and open the pull request**

```bash
git add src/index.ts src/console/page.ts docs/RUNBOOK-ORDERS.md tests/order-money-route.test.ts tests/console.test.ts
aramid check --staged
git commit -m "feat(console): each order row shows its profit sum and Shopify's fraud verdict (shown only)"
git push
```

### Task 9: Deploy, and settle four open facts on order #1004

No code. Each deploy needs CI green on the commit. Production needs the owner's explicit go, asked for at that moment. Order #1004 was made on 2026-12-01, so the observer reads it only until 2027-01-15 (the 45 day look-back); if this ships later, this task needs a newer order.

- [ ] **Step 1: Staging.** `npm run deploy -- --env staging`. Expected: the guarded script applies migration `0051` to staging and its smoke checks pass. Staging has no shop, so this proves the migration and the build only.
- [ ] **Step 2: Ask the owner for the go, then production.** `npm run deploy -- --env production`, away from the cron marks (minutes 0, 15, 30, 45). Then `curl https://pawscout.activepaw.co.uk/healthz` until `version` is the deployed commit (it can lag about 15 seconds).
- [ ] **Step 3: Wait for one 15 minute run, then read the result.** Run the D1 read from Task 8 Step 8. Expected: one row for #1004 with `attempts` of 1 or more.
- [ ] **Step 4: Record what #1004 shows** in the spec, section 12, replacing the matching "not known" lines, and tell the owner:
  1. **The query.** A `sum_json` of `{"ok":false,"why":"Shopify could not be read"}` means Shopify refused a field at the pinned version: read the worker log for the field's name, remove it (Task 4 Step 4), and deploy again. Anything else means the query is good at `2026-04`.
  2. **The fee.** Is `fee` a number? If so, work out the rate and the fixed part it implies against the amount paid; these set the two fee settings for part 1c. If it is null, Shopify recorded none for this payment, and the settings stay as estimates until an order shows one.
  3. **The verdict.** Whatever `verdict` reads for this ordinary, accepted order (`ACCEPT`, `NONE` or null) is the fact spec 7.4 waits for before the "no verdict" rule is settled.
  4. **CJ's bill and payment date.** `cj_bill_json` shows whether CJ sends `productAmount`, `postageAmount`, `orderAmount`, and whether `paymentDate` is filled for an order the owner paid by hand. Spec 7.7 step 5 is built on that date.
- [ ] **Step 5: Look at the Orders card in the console** and confirm #1004's row shows the money line with "on CJ's bill".

---

## Self-review (done by the author, 2026-12-17)

- **Spec coverage.** Delivery 0: F21 is Task 1, F20 is Task 2. Part 1a (spec section 8): the money facts and the raw verdict are Task 4; the sum is Task 3; kept and written to the trail is Tasks 6 and 7; shown on every order is Task 8; CJ's bill, payment date and Shopify's fee read on #1004 first is Tasks 5 and 9. "Nothing is acted on" is the last test of Task 7's first `describe`.
- **Left to later parts on purpose.** The live CJ item price at check time (part 1c; here last night's stored price is used and the line says "quote"). The settings for the minimum, the margin and the fixed fee (part 1c; constants here). The create call's own bill answer (part 1c, with the bill check). F22 and F23 (parts 1b and 1c). Orders made before the 45 day look-back (#1001 to #1003, all cancelled test orders) get no money row.
- **Types.** `MoneyFacts`, `CjCost`, `ProfitSum`, `MoneyView`, `MoneySettings`, `OrderMoneyRow` and the method names are used with one spelling in every task.
- **What the independent review changed.** No new `new Function(` (the money text moved to the server); the imports written out for lint; the two "failures in a row" counters step over the new trail line; the new table is in both data erasures; a real carrier a hand fulfilment stored is never overridden by "Royal Mail"; a late fraud verdict gets its own trail line; the unmatched-line test can no longer pass by accident; the bill is judged on CJ's total; the saved alert address can no longer be wiped by the same press that used to switch the mode.
