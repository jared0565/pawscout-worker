# Order flow, part 1b ("Cancel and refund"): Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status: APPROVED by the owner on 2026-12-19 ("The plan is ok, build native"), and being built by one session, task by task, with one independent review of each whole branch at the end. That approval covers the plan and the build only: every merge, every deploy, the new Shopify permission and the rehearsal order each need the owner's own go. Written on 2026-12-18; an independent reader checked it against the design and the code twice that day, and what that changed is listed at the end.**

**Goal:** The owner can press **Cancel and refund** on an order PawScout is still holding. PawScout asks CJ first, cancels the order in Shopify with a full refund, reads Shopify back until it shows both, and tells the owner. Nothing in this part acts by itself.

**Architecture:** Three layers. (1) One table says which button is allowed in which state, the server refuses the rest, and a claim on the order row stops a button press and the 15 minute order run acting on one order at once. (2) A small Shopify module holds one read and one mutation, which is never sent again after an answer that leaves its fate unknown. (3) The ending (spec 7.8) is its own module whose state lives on the order row: it runs at the press, and the 15 minute run finishes it if the press could not. The existing cancel and refund handlers are taught to stand aside for an order PawScout is declining.

**Tech Stack:** Cloudflare Worker (TypeScript, Hono), D1, vitest with `@cloudflare/vitest-plugin`, Shopify Admin GraphQL pinned at `2026-04` (`src/shopify-admin.ts`).

**Spec:** `docs/superpowers/specs/2026-12-17-order-flow-design.md`. Sections used: 5 (must never happen), 7.8 (the ending), 7.9 (the buttons per reason), 7.16 (states and allowed actions), 8 (deliveries, and the rules for every delivery), 9 (constraints), 12 (known limits). Also `docs/decisions/0002-money-loop.md` (the entries of 2026-10-08 and 2026-10-09 on Delete at CJ).

**What this plan does not cover.** Everything automatic: the profit check that starts a decline by itself, the "Below-minimum orders" setting, the brakes and the daily limit (all part 1c). Approve, the switches, "Check again", and the NEEDS YOU / IN PROGRESS / DONE grouping of spec 7.10 (part 1c). The failing profit sum in the trail and in the owner's email (spec 7.8 steps 1 and 5): the check that produces it is part 1c, so the owner's email here gives the order, the amount refunded and the confirmation. Step 9 of spec 7.8 (stock written at once, and the size hold): the design gives the owner's button "the same steps 2 to 8", and the size hold is part 1c; until then the cancelled units come back on sale when the nightly stock sync next writes quantities. The retry wording of a failed alert (F27, part 1c). Prepare for payment (part 1d). The second CJ account (delivery 4): CJ is asked in the one account PawScout holds a key for.

## Facts read for this plan

Each was read on 2026-12-18. "Live" means read from the running system; "docs" means Shopify's own documentation for version 2026-04; "code" means read in this repository at commit `9f5443d`.

1. **CJ's answer for an order number it has never held (live, 17:52Z, through the existing read-only route `/api/cj-order-diag` with a made-up number):** HTTP 400 with `"code":1600300`, `"result":false`, `"message":"order not found"`. Today's client throws on it. One read is the whole evidence.
2. **`findOrderByNumber` answers null for more than "none" (code, `src/cj.ts:683-687`, pinned by `tests/cj.test.ts:369-371`):** also for an empty answer, and for an order object that carries neither `cjOrderCode` nor `orderId`, which can be a live order. So null must never be read as "CJ holds no order".
3. **Shopify `orderCancel` (docs):** `orderCancel(orderId: ID!, reason: OrderCancelReason!, restock: Boolean!, refundMethod: OrderCancelRefundMethodInput, notifyCustomer: Boolean, staffNote: String)`. `refund: Boolean` is deprecated. `refundMethod: { originalPaymentMethodsRefund: true }` refunds to the original payment method. `staffNote` is staff only, at most 255 characters. It answers `job { id done }` and `orderCancelUserErrors { field message code }`: the cancel runs as a job, so the answer does not say it is done. It needs the `write_orders` permission. "Order cancellation is irreversible." An order can be cancelled only if it "hasn't already been cancelled", "has no pending payment authorizations", "has no active returns in progress" and "has no outstanding fulfillments that can't be cancelled". `OrderCancelReason` holds `CUSTOMER`, `DECLINED`, `FRAUD`, `INVENTORY`, `OTHER`, `STAFF`.
4. **Idempotency (docs, changelog of 2025-12-12):** 17 mutations need the `@idempotent` directive at 2026-04. `orderCancel` is not one of them, and whether it accepts the directive is not known.
5. **The Shopify caller re-sends (code, `src/shopify-admin.ts:30`, `:46-70`):** `makeAdminGraphql` repeats a call up to 4 times on HTTP 429, HTTP 5xx and a throttle error, and adds an idempotency key only to a document containing the word `@idempotent`. A cancel sent through it as it is could reach Shopify four times. A GraphQL error on HTTP 200 and a transport failure both surface as a plain `Error`.
6. **Order fields (docs):** `cancelledAt`, `displayFinancialStatus`, `displayFulfillmentStatus`, `netPaymentSet` ("total received minus total refunded"), `totalReceivedSet`, `totalRefundedSet` all exist at 2026-04.
7. **The code (graph answers were decision grade):** `applyCancel` is called by `/webhooks/orders-cancelled` and by `recheckUnsettledSupplierOrders`; `applyRefund` by `/webhooks/refunds-create` only. The order run takes only `queued` rows; the 15 minute re-check reads only `awaiting-payment`, `held` and `error` rows that carry a CJ order; the tracking poll reads only `submitted` and `awaiting-payment`. `orders.status` has no CHECK constraint, so a new status value needs no migration. A trail line is stamped with the real time and its write can be refused (`addOrderEvent`, `src/tenant-store.ts:1385-1402`), so the ending keeps its state on the order row, not in the trail. A recorded `cj_order_id` cannot be cleared (`updateOrder` uses COALESCE), and an order with one is never created at CJ again (`src/fulfil-run.ts:737`). Affiliate commission already drops to nothing for an order Shopify shows cancelled (pinned by `tests/affiliate-attribution.test.ts:93-106`). An inbox draft is held for the owner when its grounding names a `holdReason` (`src/inbox/sweep.ts:589`). `docs/STATES.md` lists the order statuses (line 87), the hold reasons (line 89) and the trail (line 90).

**Not known until the rehearsal order (Task 11):** whether the worker's existing token can use `write_orders` once it is granted; whether Shopify accepts the cancel document exactly as written; how fast Shopify shows an order cancelled and refunded; what `netPaymentSet` reads while a refund is pending; which codes `orderCancelUserErrors` and a refused call carry; whether the cancel works on an order paid through Managed Markets; whether Shopify gives the card fee back on a refund (spec section 12).

## My calls in this plan

The owner approved the plan with these calls in it on 2026-12-19. Seven of them were put to the owner in a summary and none was discussed one by one, so each is still mine: any of them can be changed by a later decision.

1. **"Stop in PawScout only" stays on every queued, held and error order.** Spec 7.16 lists it for an order in its first 60 minutes only. Without it a held order the owner dealt with by hand has no way out of the list.
2. **Release stays on every held and error order, with one exception.** Spec 7.9 gives no Release to an order refunded, on hold or fulfilled in Shopify, or one with items from several warehouses; an order the owner un-pauses in Shopify would otherwise be stuck. The exception: no Release on an order whose CJ order is known to be deleted or gone. Spec 7.9 gives that row Release, but today a release would ask the owner to pay the deleted CJ order (fact 7), so it waits for the part that handles a gone CJ order.
3. **Two new order statuses: `declining` and `declined`.** Spec 7.16 leaves the names to the builder.
4. **A cancel the owner started is finished by the 15 minute run whatever the mode switch says,** because it is the owner's own instruction. It gives up if it has not been able to send the cancel within 60 minutes of the press.
5. **Sixty minutes after the cancel was sent without Shopify confirming it, the order leaves "being cancelled".** If Shopify shows it cancelled but not refunded in full it becomes `cancelled` with the reason `refund-not-confirmed`. Otherwise (not cancelled, or Shopify could not be read) it goes back to held, with the button offered again. The owner is emailed either way. So the longest an order is "being cancelled" is two hours. Spec 7.8 step 6 says only "listed under Needs you until confirmed".
6. **PawScout sends the cancel once per press.** One write on the order row, which only one caller can win, comes before the send; the send is never repeated after an answer that leaves it unknown whether Shopify ran it (it is retried only when Shopify turned it away as too busy, before running it); after that only reading Shopify back decides. A second cancel can go out only if the owner presses again after a stop, and that press reads Shopify first.
7. **"Refunded in full" means: Shopify shows the order cancelled and its net payment (received less refunded) is zero.**
8. **Only an order Shopify shows as PAID is cancelled by the button.** Any other payment state is stopped with its reason, for the owner to settle in Shopify.
9. **The new owner emails are not shipped switched off,** although spec section 8 says new alert emails are. "The owner is told if it cannot be confirmed" is a must-never rule (spec section 5), and in this part every one of them can only follow the owner's own press.
10. **The combined button "Delete at CJ, cancel and refund" is built here.** It deletes at CJ only after the order has been taken and Shopify has been read as cancellable, and only at the press: a run that finishes the job later never deletes at CJ.
11. **Only CJ's explicit "order not found" counts as "CJ holds no order".** An empty answer, or one PawScout cannot read, means wait (fact 2). The ending asks CJ through a new three-way question; `findOrderByNumber` and Delete at CJ keep today's behaviour.
12. **When PawScout's own record names a CJ order and CJ finds nothing under the order number, CJ is asked once more by the recorded id.**
13. **An order somebody else already cancelled in Shopify ends as "cancelled in Shopify", never as Declined.** Spec 7.8 step 3 says it is recorded and nothing more is done; the end state is my choice.
14. **The inbox holds its draft for any cancelled order Shopify does not show as refunded,** and says nothing about a refund in it.
15. **"I paid this", "Not paid after all" and "Delete at CJ" keep their own server checks.** The table decides whether they are shown; each already refuses a wrong state in its own single write or before CJ is asked, with wording existing tests pin.
16. **The combined button appears only once a cancel and refund has worked on this shop** (one order has reached Declined). Until then nothing proves the worker's token can cancel (see "Not known until the rehearsal order"), and deleting at CJ first could leave a paid order with no CJ order and a cancel Shopify refuses.
17. **The order run proves it still holds an order before it creates or pays at CJ.** This changes the existing run, not only the new button: without it, a run that stalled for more than ten minutes could create or pay a CJ order for an order the owner is cancelling and refunding at that moment.

## Global Constraints

- No em dash or en dash anywhere: code, comments, tests, documents, commit messages.
- The worker is the only thing that calls the Shopify Admin API. No script, no other connector.
- Nothing in this part acts by itself. Every cancel starts with the owner's second click. The one unattended step is finishing a cancel the owner started, and that step never deletes anything at CJ.
- No personal data (name, address, email, phone) in `order_events.detail`, in a hold reason, in a log line or in an owner email added here. Trail details and hold reasons are fixed words, ids, dates, amounts, status words and Shopify error codes only: never Shopify's or CJ's own message text. A status word is repeated only when it matches `/^[A-Za-z_]{1,32}$/`.
- Customer-facing text (the inbox reply and its appendix) never names the supplier, never mentions profit, and states only what Shopify shows.
- No new `new Function(` in any test. Each one is a BLOCK finding at the commit gate. `tests/console.test.ts:117` already holds one reviewed compile of `orderRowActions`, `ordersAwaitingOwnerPayment` and `orderStatusLabel`: do not edit that line (its override is tied to it). Logic that needs a unit test is written in a TypeScript module.
- ESLint reports an unused import or variable as an error, in tests too. Import only what a file uses.
- Never stage `GRAPHITE-HANDOVER.md`, `cart-summary.png`, `how-we-bundle.png`, or `docs/superpowers/plans/2026-12-16-order-tracking.md`.
- Before every commit: `aramid check --staged`. Never `--no-verify`. `git push` after every commit. Work on a branch, never on `master`. The repository is public: nothing private in a commit or a pull request.
- Before editing a shared file (`src/index.ts`, `src/tenant-store.ts`, `src/cj.ts`, `src/shopify-admin.ts`, `src/fulfil-run.ts`, `src/order-cancel.ts`, `src/console/page.ts`, `src/shopify-orders.ts`): `python -P -m graphite context <file>` and `python -P -m graphite impact <file>`, and read the call sites they name.
- `src/console/page.ts` and `src/console/*-js.ts` are template literals: after every edit run `npx vitest run tests/console.test.ts` and `npm run lint`. Backslashes inside them are doubled. Text inside a single-quoted script string carries no apostrophe.
- A migration file is never edited once any environment has applied it. The next number is `0052`. Database changes only add.
- Deploy only with `npm run deploy -- --env staging`, then `npm run deploy -- --env production` ONLY on the owner's explicit go. Never `wrangler deploy`. Staging has no shop, so it proves the tests and the migration only.
- Test commands: one file with `npx vitest run tests/<file>`; everything with `npm test`, `npm run typecheck`, `npm run lint`. Read the exit code directly; never pipe test output through `tail` or `head`.
- Money is compared in whole pence (`Math.round(x * 100)`).
- One test per seam with the real code on both sides (the lesson of part 1a's review): where two modules meet, at least one test runs the real one against the real other, with only the network faked.

## Review Focus

The five conditions the spec implies and a person is most likely to hit. Each has its test in the task named.

1. **CJ holds an order PawScout never recorded, or answers in a form PawScout cannot read.** Expected: nothing is cancelled or refunded. Tests: Task 5 `a CJ order PawScout never recorded stops it too`; `an empty or unreadable answer from CJ means wait, never "CJ holds none"`; Task 3 `only CJ's own "order not found" is an answer of none`.
2. **The cancel is sent and Shopify's answer is lost** (a timeout, a 5xx). Expected: it reaches Shopify once; the order is read back; the owner is told after an hour if Shopify still does not show it. Tests: Task 4 `a call marked once is never re-sent after a server error`; Task 5 `the cancel is marked on the order before it is sent, and is never sent twice`; `not confirmed an hour after the cancel was sent`.
3. **The owner presses while the order run is working on the order.** Expected: the press is refused as busy, the busy state ends when the run is done with that order, and no other writer can change an order that is being cancelled. Tests: Task 1 `a run that takes a queued order marks it claimed`; `the order run lets go of an order it leaves queued`; `a run that lost its order neither creates nor pays at CJ`; `no other writer can change the status of a declining or declined order`.
4. **Shopify shows the order cancelled but the refund is not complete,** or the worker stops between ending the order and sending the email. Expected: it is never called Declined, and the owner is told. Tests: Task 5 `cancelled but not refunded in full is never called declined`; `the owner's email is recorded as due before the order is ended`.
5. **PawScout's own cancel comes back as Shopify's cancel notice and refund notice.** Expected: each is recorded and does nothing else: no "cancelled in Shopify" over the ending, no "refunded" hold, no "do NOT pay" email. Tests: Task 6 `a cancel notice for an order PawScout is declining is recorded and changes nothing`; `a refund notice ... is recorded and changes nothing`; the route test in `tests/order-webhook-routes.test.ts`.

---

## File structure

| File | Responsibility | Task |
|---|---|---|
| `migrations/0052_order_claim.sql` (new) | three columns on `orders`: the claim, when a decline began, when the cancel was sent | 1 |
| `src/tenant-store.ts` | the two new statuses, the new trail kinds, the claim, the conditional moves, the decline's own writes | 1 |
| `src/fulfil-run.ts` | the order run lets go of an order when it is done with it, and proves it still holds one before it creates or pays at CJ (1); one alert that counts a deleted CJ order as none (6); the 15 minute run finishes a cancel the owner started, and four owner emails name the button (7) | 1, 6, 7 |
| `src/order-actions.ts` (new) | pure: which button is allowed in which state, and each button's label | 2, 7 |
| `src/index.ts` (`/api/order-action`, `/api/orders`) | refuses what the table does not allow; moves an order with one conditional write; hands a cancel-and-refund press to the ending; the list carries each order's buttons | 2, 7 |
| `src/console/page.ts`, `src/console/glance-js.ts` | buttons drawn from the server's list; second clicks; the two new status labels | 2, 7 |
| `src/cj.ts` | a refusal from CJ keeps its code; one three-way question, "does CJ hold an order under this number" | 3 |
| `src/shopify-admin.ts` | a call can be marked "send once"; a GraphQL refusal is told apart from a lost answer | 4 |
| `src/shopify-order-cancel.ts` (new) | one read of an order's cancel state; one cancel mutation | 4 |
| `src/order-supplier-delete.ts` | the delete at CJ can be used on an order that is not yet cancelled | 5 |
| `src/order-decline.ts` (new) | the ending: CJ asked first, Shopify read, cancel sent once, read back, owner told | 5 |
| `src/order-cancel.ts`, `src/order-money-run.ts` | the cancel and refund handlers stand aside; a deleted CJ order counts as none in their emails; a declined order's money is read like a cancelled one's | 6 |
| `src/shopify-orders.ts`, `src/inbox/agents/order-status.ts` | the inbox never says "being prepared" for a cancelled order, and holds its draft while one is being cancelled | 8 |
| `src/shopify-scopes.ts`, `src/system-states.ts`, `wrangler.toml`, `shopify.app.toml` | the `write_orders` permission: named once, shown in System states, listed in the config | 7, 9 |
| `docs/RUNBOOK-ORDERS.md`, `docs/STATES.md`, `docs/decisions/0002-money-loop.md`, the spec | what the owner sees and does; the record | 1, 2, 7, 9, 11 |

Two branches, two pull requests: `feat/order-action-table` (Tasks 1 and 2: no new power, safe to ship alone) and `feat/order-cancel-refund` (Tasks 3 to 9). Task 10 is the permission and the deploys. Task 11 is the proof on the live shop.

---

# Pull request 1: the table of allowed actions

### Task 1: An order can be taken by one actor at a time, and has two new statuses

**Files:**
- Create: `migrations/0052_order_claim.sql`
- Modify: `src/tenant-store.ts:225-246` (`OrderRow`), `:268-275` (`OrderEventKind`), `:1148-1157` (`claimDueOrder`), `:1336-1375` (`updateOrder`, `updateOrderUnlessCancelled`); new methods beside them
- Modify: `src/fulfil-run.ts` (`processDueOrders`, the loop that starts near line 600)
- Modify: `docs/STATES.md:87`
- Test: `tests/order-claim.test.ts` (new), `tests/fulfil-run.test.ts`

**Interfaces:**
- Produces, on `OrderRow`: `status` also takes `'declining'` (PawScout is cancelling and refunding it) and `'declined'` (cancelled in Shopify and refunded in full, confirmed by reading it back); `claimed_until?: string | null`; `decline_started_at?: string | null`; `cancel_sent_at?: string | null`.
- Produces, on `OrderEventKind`: `'decline-started' | 'decline-cj-clear' | 'decline-waiting' | 'decline-stopped' | 'decline-cancel-sent' | 'decline-confirmed' | 'decline-unconfirmed'`.
- Produces, on `TenantStore`:
  - `moveOrder(shopifyOrderId: string, from: readonly OrderRow['status'][], to: 'queued' | 'held' | 'cancelled', nowIso: string): Promise<'moved' | 'busy' | 'gone'>`
  - `renewOrderClaim(shopifyOrderId: string, heldUntilIso: string, untilIso: string): Promise<boolean>`
  - `releaseOrderClaim(shopifyOrderId: string, heldUntilIso: string): Promise<void>` (never throws: a refused write is logged, as `addOrderEvent` does)
  - `beginDecline(shopifyOrderId: string, from: readonly OrderRow['status'][], nowIso: string): Promise<'begun' | 'busy' | 'gone'>`
  - `claimDecline(shopifyOrderId: string, nowIso: string, untilIso: string): Promise<boolean>`
  - `renewDecline(shopifyOrderId: string, claim: string, untilIso: string): Promise<boolean>`
  - `markCancelSent(shopifyOrderId: string, claim: string, nowIso: string): Promise<boolean>`
  - `endDecline(shopifyOrderId: string, claim: string, to: 'declined' | 'held' | 'cancelled', holdReasons: string[], nowIso: string): Promise<boolean>`
  - `listDecliningOrders(limit?: number): Promise<OrderRow[]>` (this shop, `ORDER BY created_at ASC, shopify_order_id ASC`, default 20)
- Changed: `claimDueOrder` also writes `claimed_until = untilIso` in the same statement. `updateOrderUnlessCancelled` refuses a row whose status is `cancelled`, `declining` or `declined`. `updateOrder` leaves `status` and `hold_reasons` as they are on a row whose status is `declining` or `declined`, and writes its other fields as today.

The rules the writes follow, each as ONE statement (`beginDecline`: one batch of two). A claim is a value, not just a time: the `untilIso` a caller last wrote (the order run through `claimDueOrder` or `renewOrderClaim`, a decline through `claimDecline` or `renewDecline`) is that caller's proof that it still holds the order, and it must name it to write anything more. A caller that stalled on the network past its claim, and lost the order to another, is refused.

| Method | Writes | Only when |
|---|---|---|
| `moveOrder` | `status = to`, `claimed_until = NULL`; nothing else (not `hold_reasons`, not `fulfil_after`) | status is in `from`, and the row is not busy |
| `renewOrderClaim` | `claimed_until = untilIso`, `fulfil_after = untilIso` | status is `queued` and `claimed_until = heldUntilIso` |
| `releaseOrderClaim` | `claimed_until = NULL` | `claimed_until = heldUntilIso` |
| `beginDecline` | `status = 'declining'`, `claimed_until = NULL`, `decline_started_at = nowIso`, `cancel_sent_at = NULL`; `hold_reasons` kept. With it, in the same `db.batch` (one transaction, so neither exists without the other): the trail line `decline-started`, detail `was <the status it had>` | status is in `from`, and the row is not busy |
| `claimDecline` | `claimed_until = untilIso` | status is `declining` and (`claimed_until` is NULL or `<= nowIso`) |
| `renewDecline` | `claimed_until = untilIso` (which is the caller's claim from then on) | status is `declining` and `claimed_until = claim` |
| `markCancelSent` | `cancel_sent_at = nowIso` | status is `declining`, `claimed_until = claim`, and `cancel_sent_at` is NULL |
| `endDecline` | `status = to`, `hold_reasons = JSON of holdReasons`, `claimed_until = NULL` | status is `declining` and `claimed_until = claim` |

**Busy** means: status is `queued` AND `claimed_until > nowIso`. Only the order run sets that, and only on a `queued` row, so a held or error row is never busy. When `moveOrder` or `beginDecline` changes no row, read the row once to tell the two refusals apart: `busy` when it is busy, otherwise `gone`.

- [ ] **Step 1: Write the migration** `migrations/0052_order_claim.sql`:

```sql
-- Order flow part 1b (owner 2026-12-18). Adds only: the version before runs
-- unchanged on this table.
-- claimed_until: one actor at a time on an order. The 15 minute order run
-- writes it when it takes a queued order; a cancel-and-refund step writes it
-- while it works, and must still hold it to write anything else.
ALTER TABLE orders ADD COLUMN claimed_until TEXT;
-- When the owner's cancel and refund began, and when the cancel was sent to
-- Shopify. The ending's own state: kept on the row, not in the trail, because
-- a trail write can be refused.
ALTER TABLE orders ADD COLUMN decline_started_at TEXT;
ALTER TABLE orders ADD COLUMN cancel_sent_at TEXT;
```

- [ ] **Step 2: Write the failing tests** in `tests/order-claim.test.ts`. `T0 = '2026-12-20T10:00:00.000Z'`; `at(min)` is T0 plus that many minutes as an ISO string. `seed(id, status, holdReasons = [])` is one `insertOrderIfNew` call with that status and those reasons (it stores them as `JSON.stringify(holdReasons)`), `fulfilAfter: null`, and the order name `'#' + id`.

```ts
it('a run that takes a queued order marks it claimed, and a button cannot move it until the claim passes', async () => {
  await seed('Q1', 'queued');
  expect(await store.claimDueOrder('Q1', at(0), at(10))).toBe(true);
  expect((await store.getOrder('Q1'))!.claimed_until).toBe(at(10));
  expect(await store.moveOrder('Q1', ['queued'], 'held', at(1))).toBe('busy');
  expect((await store.getOrder('Q1'))!.status).toBe('queued');
  expect(await store.moveOrder('Q1', ['queued'], 'held', at(11))).toBe('moved');
  const o = (await store.getOrder('Q1'))!;
  expect([o.status, o.claimed_until]).toEqual(['held', null]);
});

it('releaseOrderClaim ends the busy state at once, only for the claim it names, and leaves the due time alone', async () => {
  await seed('Q4', 'queued');
  await store.claimDueOrder('Q4', at(0), at(10));
  await store.releaseOrderClaim('Q4', at(9));            // somebody else's claim: nothing happens
  expect((await store.getOrder('Q4'))!.claimed_until).toBe(at(10));
  await store.releaseOrderClaim('Q4', at(10));
  const o = (await store.getOrder('Q4'))!;
  expect([o.claimed_until, o.fulfil_after]).toEqual([null, at(10)]);
  expect(await store.moveOrder('Q4', ['queued'], 'held', at(1))).toBe('moved');
});

it('renewOrderClaim extends the claim only for the run that still holds the order', async () => {
  await seed('Q5', 'queued');
  await store.claimDueOrder('Q5', at(0), at(10));
  expect(await store.renewOrderClaim('Q5', at(9), at(20))).toBe(false);     // not the claim that holds it
  expect(await store.renewOrderClaim('Q5', at(10), at(20))).toBe(true);
  const o = (await store.getOrder('Q5'))!;
  expect([o.claimed_until, o.fulfil_after]).toEqual([at(20), at(20)]);
  await seed('Q6', 'queued');
  await store.claimDueOrder('Q6', at(0), at(10));
  expect(await store.beginDecline('Q6', ['queued'], at(11))).toBe('begun');  // the claim lapsed and a press took the order
  expect(await store.renewOrderClaim('Q6', at(10), at(21))).toBe(false);
});

it('a held or error order is never busy, whatever claim it still carries', async () => {
  await seed('H1', 'queued');
  await store.claimDueOrder('H1', at(0), at(10));
  await store.updateOrder('H1', { status: 'error' });
  expect(await store.moveOrder('H1', ['held', 'error'], 'queued', at(1))).toBe('moved');
});

it('moving an order from a status it is not in answers gone and changes nothing', async () => {
  await seed('S1', 'submitted');
  expect(await store.moveOrder('S1', ['queued', 'held', 'error'], 'cancelled', at(0))).toBe('gone');
  expect((await store.getOrder('S1'))!.status).toBe('submitted');
  expect(await store.moveOrder('NOPE', ['queued'], 'held', at(0))).toBe('gone');
});

it('beginDecline takes an order once, keeps its reasons, writes its start line with it, and refuses a queued order a run holds', async () => {
  await seed('E1', 'error', ['stockout: size M']);
  expect(await store.beginDecline('E1', ['queued', 'held', 'error'], at(0))).toBe('begun');
  const o = (await store.getOrder('E1'))!;
  expect([o.status, o.hold_reasons, o.claimed_until, o.decline_started_at, o.cancel_sent_at]).toEqual(['declining', '["stockout: size M"]', null, at(0), null]);
  expect((await store.listOrderEvents('E1')).map((e) => [e.kind, e.detail])).toEqual([['decline-started', 'was error']]);
  expect(await store.beginDecline('E1', ['queued', 'held', 'error'], at(0))).toBe('gone');
  expect(await store.listOrderEvents('E1')).toHaveLength(1);
  await seed('Q2', 'queued');
  await store.claimDueOrder('Q2', at(0), at(10));
  expect(await store.beginDecline('Q2', ['queued', 'held', 'error'], at(1))).toBe('busy');
  expect(await store.listOrderEvents('Q2')).toEqual([]);
});

it('claimDecline gives a declining order to one caller at a time', async () => {
  await seed('D1', 'held');
  await store.beginDecline('D1', ['held'], at(0));
  const both = await Promise.all([store.claimDecline('D1', at(0), at(2)), store.claimDecline('D1', at(0), at(2))]);
  expect(both.filter(Boolean)).toHaveLength(1);
  expect(await store.claimDecline('D1', at(1), at(3))).toBe(false);
  expect(await store.claimDecline('D1', at(2), at(4))).toBe(true);
  await store.releaseOrderClaim('D1', at(2));   // an order run's release names its own claim, so it cannot clear this one
  expect((await store.getOrder('D1'))!.claimed_until).toBe(at(4));
  await seed('H2', 'held');
  expect(await store.claimDecline('H2', at(0), at(2))).toBe(false);
});

it('the cancel can be marked as sent once, and only by the caller that holds the order', async () => {
  await seed('M1', 'held');
  await store.beginDecline('M1', ['held'], at(0));
  await store.claimDecline('M1', at(0), at(2));
  expect(await store.markCancelSent('M1', at(9), at(1))).toBe(false);   // not the claim that holds it
  expect(await store.markCancelSent('M1', at(2), at(1))).toBe(true);
  expect(await store.markCancelSent('M1', at(2), at(1))).toBe(false);   // already marked
  expect((await store.getOrder('M1'))!.cancel_sent_at).toBe(at(1));
});

it('a caller whose claim was taken over can no longer renew, mark or end the decline', async () => {
  await seed('F1', 'held');
  await store.beginDecline('F1', ['held'], at(0));
  await store.claimDecline('F1', at(0), at(2));                        // the first caller, which then stalls
  expect(await store.claimDecline('F1', at(3), at(5))).toBe(true);     // a later caller takes over
  expect(await store.renewDecline('F1', at(2), at(9))).toBe(false);
  expect(await store.markCancelSent('F1', at(2), at(4))).toBe(false);
  expect(await store.endDecline('F1', at(2), 'held', ['x'], at(4))).toBe(false);
  expect(await store.renewDecline('F1', at(5), at(7))).toBe(true);     // the holder renews: its claim is now at(7)
  expect(await store.endDecline('F1', at(5), 'declined', [], at(4))).toBe(false);
  expect(await store.endDecline('F1', at(7), 'declined', [], at(4))).toBe(true);
  const o = (await store.getOrder('F1'))!;
  expect([o.status, o.hold_reasons, o.claimed_until]).toEqual(['declined', '[]', null]);
});

it('a second decline of the same order starts clean', async () => {
  await seed('R1', 'held');
  await store.beginDecline('R1', ['held'], at(0));
  await store.claimDecline('R1', at(0), at(2));
  await store.markCancelSent('R1', at(2), at(1));
  await store.endDecline('R1', at(2), 'held', ['x'], at(61));
  expect(await store.beginDecline('R1', ['held'], at(70))).toBe('begun');
  const o = (await store.getOrder('R1'))!;
  expect([o.decline_started_at, o.cancel_sent_at]).toEqual([at(70), null]);
});

it('no other writer can change the status of a declining or declined order, and the run never picks one up', async () => {
  await seed('D3', 'queued', ['a']);
  await store.beginDecline('D3', ['queued'], at(0));
  expect(await store.updateOrderUnlessCancelled('D3', { status: 'awaiting-payment' })).toBe(false);
  await store.updateOrder('D3', { status: 'cancelled', hold_reasons: '["shopify-cancelled"]', cj_order_id: 'SD3' });
  let o = (await store.getOrder('D3'))!;
  expect([o.status, o.hold_reasons, o.cj_order_id]).toEqual(['declining', '["a"]', 'SD3']);
  expect((await store.dueQueuedOrders(at(120))).map((x) => x.shopify_order_id)).toEqual([]);
  expect((await store.listUnsettledSupplierOrders(20, 0)).map((x) => x.shopify_order_id)).toEqual([]);
  await store.claimDecline('D3', at(0), at(2));
  await store.endDecline('D3', at(2), 'declined', [], at(1));
  await store.updateOrder('D3', { status: 'held' });
  expect(await store.updateOrderUnlessCancelled('D3', { status: 'held' })).toBe(false);
  o = (await store.getOrder('D3'))!;
  expect(o.status).toBe('declined');
});

it('listDecliningOrders lists this shop\'s declining orders, oldest first, ties by order id', async () => {
  await seed('A1', 'held'); await seed('A2', 'held'); await seed('A3', 'held');
  await store.beginDecline('A2', ['held'], at(0));
  await store.beginDecline('A1', ['held'], at(0));
  expect((await store.listDecliningOrders()).map((o) => o.shopify_order_id)).toEqual(['A1', 'A2']);
  expect(await new TenantStore(env.DB, 'other.myshopify.com').listDecliningOrders()).toEqual([]);
});
```

And in `tests/fulfil-run.test.ts`, two tests, each built on that file's existing `processDueOrders` tests and their fakes:
- `the order run lets go of an order it leaves queued`: on the existing test of an order whose check against Shopify cannot be read (search the file for `gate-unreadable`; if there is none, on the nearest test, with the Shopify read made to fail). After `processDueOrders` returns, the order is still `queued`, its `claimed_until` is `null`, and its `fulfil_after` is still the pushed-forward time.
- `a run that lost its order neither creates nor pays at CJ`: on the existing test of an order that is created at CJ. The fake Shopify read the run makes first also runs `UPDATE orders SET status = 'declining', claimed_until = NULL` for that order straight on the test database (what a press does once the run's claim has lapsed). After the run: the fake CJ's create and pay were never called, the order is still `declining`, and its trail has no `supplier-order-created` line. A second case does the same from the read the run makes just before paying, on an order that already carries a CJ order id: pay was never called.

- [ ] **Step 3: Run them**

Run: `npx vitest run tests/order-claim.test.ts tests/fulfil-run.test.ts`
Expected: the new tests FAIL (the methods do not exist; `claimed_until` is undefined).

- [ ] **Step 4: Change `src/tenant-store.ts`** to the interfaces and the rules table above. Of the new trail kinds only `decline-started` is written in this task (by `beginDecline`); the rest are added to `OrderEventKind` for Task 5. In `updateOrder`, the guard is in the statement itself (`status = CASE WHEN status IN ('declining', 'declined') THEN status ELSE COALESCE(?3, status) END`, and the same for `hold_reasons`), and its doc comment says so.

- [ ] **Step 5: Make the order run hold its claim by value** (`processDueOrders` in `src/fulfil-run.ts`, the loop at lines 585 to 1066). Three small changes, and nothing else in the loop moves:
  1. Keep the claim's own `untilIso` in a variable declared beside `cjOrderId` (line 598), set where the order is claimed (line 610).
  2. Let go when done. The per-order `try` (line 599) gains a `finally` that calls `store.releaseOrderClaim(id, thatUntil)` when this turn claimed the order. An order the run leaves `queued` (a check that could not be read, a delivery quote that failed) would otherwise read as busy for ten of every fifteen minutes for as long as its check keeps failing. `fulfil_after` is not touched, so the run's own re-take timing is exactly as today.
  3. Prove the claim again before money can move. Straight before `cj.createOrder` (line 833) and straight before `cj.payBalance` (line 931): `store.renewOrderClaim(id, thatUntil, newUntil)`, with `newUntil` ten minutes on, which becomes the claim. False means the run stalled past its claim and something else has taken the order (a press can, once the claim has lapsed): log it and `continue`, leaving the order entirely alone, with no trail line, no count and no status write. Without this, a run that stalled for more than ten minutes could create, and in pay mode pay, a CJ order for an order the owner is cancelling and refunding at that moment.

- [ ] **Step 6: Name the two statuses and the new columns in the states register** (spec section 8: every new state goes into `docs/STATES.md` in the same change). In the `orders.status` row (line 87) add `declining` and `declined` with the meanings above, and say that nothing writes either until the Cancel and refund button ships. Add one row for `orders.claimed_until`, `orders.decline_started_at` and `orders.cancel_sent_at`.

- [ ] **Step 7: Run the tests, then everything**

Run: `npx vitest run tests/order-claim.test.ts tests/fulfil-run.test.ts`, then `npm test`, `npm run typecheck`, `npm run lint`
Expected: PASS. If the type check names a place that lists every status, add the two new ones there and say so in the commit message.

- [ ] **Step 8: Commit**

```bash
git add migrations/0052_order_claim.sql src/tenant-store.ts src/fulfil-run.ts docs/STATES.md tests/order-claim.test.ts tests/fulfil-run.test.ts
git commit -m "feat(orders): one actor at a time on an order, and the two statuses of a cancel and refund"
git push -u origin feat/order-action-table
```

### Task 2: The server decides which button an order may have, and the risky buttons take a second click

Today `/api/order-action` accepts release, hold and cancel for an order in any state on one click (F22), and "Cancel" changes PawScout's record only. This task does not add Cancel and refund; it makes the ground it stands on.

**Files:**
- Create: `src/order-actions.ts`
- Modify: `src/index.ts:1688-1722` (`/api/orders`), `:1902-1953` (`/api/order-action`)
- Modify: `src/console/page.ts:1004-1020` (`orderRowActions`), `:1066-1092` (`ARM_TEXT`, `orderAction`)
- Modify: `docs/RUNBOOK-ORDERS.md` (lines 29, 30, 37, 114, 166, 267: every place that names the Cancel button)
- Test: `tests/order-actions.test.ts` (new), `tests/order-action-route.test.ts` (new), `tests/console.test.ts:126-154`

**Interfaces:**
- Consumes: `TenantStore.moveOrder` (Task 1); `TenantStore.supplierGoneOrderIds` (exists).
- Produces, in `src/order-actions.ts`:
  - `export const ORDER_ACTIONS = ['release', 'hold', 'stop', 'cj-delete-cancel-refund', 'cancel-refund', 'paid', 'unpaid', 'cj-delete'] as const;`
  - `export type OrderAction = typeof ORDER_ACTIONS[number];`
  - `export const ORDER_ACTION_LABELS: Record<OrderAction, string>` with exactly: `release: 'Release'`, `hold: 'Hold'`, `stop: 'Stop in PawScout only'`, `'cj-delete-cancel-refund': 'Delete at CJ, cancel and refund'`, `'cancel-refund': 'Cancel and refund'`, `paid: 'I paid this'`, `unpaid: 'Not paid after all'`, `'cj-delete': 'Delete at CJ'`.
  - `export function allowedOrderActions(o: Pick<OrderRow, 'status' | 'hold_reasons' | 'cj_order_id' | 'owner_paid_at'>, facts: { cjGone: boolean }): OrderAction[]`
  - `export const NOT_ALLOWED_TEXT = 'That action is not available for this order now. Reload the list.';`
  - `export const BUSY_TEXT = 'PawScout is working on this order right now. Try again in a few minutes.';`
  - `export const MOVED_ON_TEXT = 'This order has moved on. Reload the list.';`
- Produces: `POST /api/orders` gives every order `actions: { act: OrderAction; label: string }[]`.
- Changed: the wire name of today's "cancel" action is `stop`. A console tab left open from before the deploy sends `cancel` and is answered 400 `Bad request`.

The table in this task (Task 7 adds the two cancel-and-refund actions to it). `cjGone` is "the trail shows this order's CJ order deleted or gone" (`supplierGoneOrderIds`).

| Status | Buttons, in this order |
|---|---|
| `queued` | `hold`, `stop` |
| `held`, `error` | `release` (not when `cjGone`: my call 2), `stop` |
| `awaiting-payment` with a CJ order id | `unpaid` when `owner_paid_at` is set, else `paid` |
| `cancelled`, not marked paid, not `cjGone` | `cj-delete` |
| anything else (`received`, `submitted`, `fulfilled`, `declining`, `declined`, `awaiting-payment` with no CJ order id, a paid or gone `cancelled`) | none |

- [ ] **Step 1: Write the failing table tests** in `tests/order-actions.test.ts`:

```ts
const row = (status: OrderRow['status'], over: Partial<OrderRow> = {}) =>
  ({ status, hold_reasons: null, cj_order_id: null, owner_paid_at: null, ...over });
const acts = (o: ReturnType<typeof row>, cjGone = false) => allowedOrderActions(o, { cjGone });

it('gives each state the buttons the table names, and no state anything else', () => {
  expect(acts(row('queued'))).toEqual(['hold', 'stop']);
  expect(acts(row('held'))).toEqual(['release', 'stop']);
  expect(acts(row('error', { cj_order_id: 'SD1' }))).toEqual(['release', 'stop']);
  expect(acts(row('held', { cj_order_id: 'SD1' }), true)).toEqual(['stop']);
  expect(acts(row('error'), true)).toEqual(['stop']);
  expect(acts(row('awaiting-payment', { cj_order_id: 'SD1' }))).toEqual(['paid']);
  expect(acts(row('awaiting-payment', { cj_order_id: 'SD1', owner_paid_at: '2026-12-01T00:00:00.000Z' }))).toEqual(['unpaid']);
  expect(acts(row('awaiting-payment'))).toEqual([]);
  expect(acts(row('cancelled'))).toEqual(['cj-delete']);
  expect(acts(row('cancelled'), true)).toEqual([]);
  expect(acts(row('cancelled', { owner_paid_at: '2026-12-01T00:00:00.000Z' }))).toEqual([]);
  for (const s of ['received', 'submitted', 'fulfilled', 'declining', 'declined'] as const) expect(acts(row(s))).toEqual([]);
});

it('has a label for every action', () => {
  for (const a of ORDER_ACTIONS) expect(ORDER_ACTION_LABELS[a]).toMatch(/\S/);
});
```

- [ ] **Step 2: Write the failing route tests** in `tests/order-action-route.test.ts`, with the `bearer` and `post` helpers copied from `tests/order-supplier-delete.test.ts:193-210`. A `beforeEach` applies the migrations and seeds the tenant as that file's route tests do (`await store.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' })`); `seed(id, status)` is one `insertOrderIfNew` call.

```ts
it('refuses a button the order\'s state does not allow, and changes nothing', async () => {
  for (const [status, action] of [['submitted', 'release'], ['fulfilled', 'stop'], ['held', 'hold'], ['queued', 'release'], ['awaiting-payment', 'stop'], ['cancelled', 'release'], ['held', 'cancel-refund'], ['held', 'cj-delete-cancel-refund']] as const) {
    await seed(`${status}-${action}`, status);
    const r = await post('/api/order-action', { id: `${status}-${action}`, action });
    expect([r.status, r.json]).toEqual([409, { ok: false, error: NOT_ALLOWED_TEXT }]);
    expect((await store.getOrder(`${status}-${action}`))!.status).toBe(status);
    expect(await store.listOrderEvents(`${status}-${action}`)).toEqual([]);
  }
});

it('release, hold and stop each move the order with one conditional write and leave a trail line', async () => {
  await seed('H1', 'held');
  expect((await post('/api/order-action', { id: 'H1', action: 'release' })).json).toEqual({ ok: true, status: 'queued' });
  expect((await store.listOrderEvents('H1')).map((e) => [e.kind, e.detail])).toEqual([['operator-action', 'release'], ['released', null]]);
  expect((await post('/api/order-action', { id: 'H1', action: 'hold' })).json).toEqual({ ok: true, status: 'held' });
  expect((await post('/api/order-action', { id: 'H1', action: 'stop' })).json).toEqual({ ok: true, status: 'cancelled' });
});

it('refuses a press on a queued order the order run holds', async () => {
  await seed('Q1', 'queued');
  await store.claimDueOrder('Q1', new Date().toISOString(), new Date(Date.now() + 600_000).toISOString());
  const r = await post('/api/order-action', { id: 'Q1', action: 'stop' });
  expect([r.status, r.json]).toEqual([409, { ok: false, error: BUSY_TEXT }]);
});

it('no longer knows the old name of stop, and refuses an unknown action', async () => {
  await seed('Q2', 'queued');
  expect((await post('/api/order-action', { id: 'Q2', action: 'cancel' })).status).toBe(400);
  expect((await post('/api/order-action', { id: 'Q2', action: 'approve' })).status).toBe(400);
});

it('the orders list names each order\'s buttons with their labels', async () => {
  await seed('Q3', 'queued');
  const r = await post('/api/orders', {});
  expect((r.json.orders as { id: string; actions: unknown }[]).find((o) => o.id === 'Q3')!.actions)
    .toEqual([{ act: 'hold', label: 'Hold' }, { act: 'stop', label: 'Stop in PawScout only' }]);
});
```

- [ ] **Step 3: Run both files**

Run: `npx vitest run tests/order-actions.test.ts tests/order-action-route.test.ts`
Expected: FAIL (`src/order-actions.ts` does not exist; the route accepts everything).

- [ ] **Step 4: Write `src/order-actions.ts`** to the interfaces and the table above.

- [ ] **Step 5: Change `/api/order-action`** (`src/index.ts:1902-1953`). Order of work: 400 `Bad request` when `id` is missing or `action` is not in `ORDER_ACTIONS`; 404 `Order not found`; then `paid`, `unpaid` and `cj-delete` go to their own bodies, which keep their own refusal texts exactly as they are (my call 15); every other action is answered 409 `NOT_ALLOWED_TEXT` when it is not in `allowedOrderActions(order, { cjGone })`, where `cjGone` is `(await store.supplierGoneOrderIds()).has(id)`. In this task the table never names the two cancel-and-refund actions, so they are always refused until Task 7. `release` is `moveOrder(id, ['held', 'error'], 'queued', now)`, `hold` is `moveOrder(id, ['queued'], 'held', now)`, `stop` is `moveOrder(id, ['queued', 'held', 'error'], 'cancelled', now)`; `'busy'` answers 409 `BUSY_TEXT`, `'gone'` answers 409 `MOVED_ON_TEXT`, and only `'moved'` writes the trail (`operator-action` with the action name, then `released` for a release) and answers `{ ok: true, status }`.

- [ ] **Step 6: Add `actions` to `/api/orders`** (`src/index.ts:1706-1715`): `allowedOrderActions(o, { cjGone: gone.has(o.shopify_order_id) }).map((a) => ({ act: a, label: ORDER_ACTION_LABELS[a] }))`.

- [ ] **Step 7: Run the route and table tests**

Run: `npx vitest run tests/order-actions.test.ts tests/order-action-route.test.ts`
Expected: PASS.

- [ ] **Step 8: Change the console tests** in `tests/console.test.ts:126-154`. The buttons now come from `o.actions`, so every fixture row there gains the `actions` the server would send, and the expectations for held, queued and error rows change. Do not touch line 117, and leave lines 157 to 162 (the `cj-delete` reload pin) as they are. Which state gets which button is no longer asserted here (it is in `tests/order-actions.test.ts`); what is asserted is the markup:

```ts
const A = (...acts: [string, string][]) => acts.map(([act, label]) => ({ act, label }));
expect(rowActions({ id: 'O1', status: 'awaiting-payment', cj: 'CJ1', ownerPaidAt: null, actions: A(['paid', 'I paid this']) }))
  .toBe('<a href="' + CJ_PAY_URL + '" target="_blank" rel="noopener">Pay at CJ</a> <button class="ghost" data-act="paid" data-id="O1">I paid this</button>');
expect(rowActions({ id: 'H1', status: 'held', cj: 'CJ4', actions: A(['release', 'Release'], ['stop', 'Stop in PawScout only']) }))
  .toBe('<button class="ghost" data-act="release" data-id="H1">Release</button> <button class="ghost" data-act="stop" data-id="H1">Stop in PawScout only</button>');
expect(rowActions({ id: 'S1', status: 'submitted', cj: 'CJ5', actions: [] })).toBe('');
expect(rowActions({ id: 'X1', status: 'held' })).toBe('');   // a list from before the deploy carries no actions
expect(scripts).not.toContain('data-act="cancel"');
for (const a of ['release', 'hold', 'stop', 'paid', 'cj-delete']) expect(scripts).toContain("'" + a + "':'");
expect(scripts).toContain('Nothing changes in Shopify: the order stays open and paid, and the customer is NOT refunded.');
```

Rewrite the remaining row expectations of that block (`O2`, `O3`, `Q1`, `E1`, `C1` to `C5`) the same way: each row carries the actions the table gives its state, and the expected markup is one button per action.

- [ ] **Step 9: Change the console** (`src/console/page.ts`). `orderRowActions(o)` draws one `<button class="ghost" data-act="ACT" data-id="ID">LABEL</button>` per entry of `o.actions` (an absent list is empty), joined by one space, with the "Pay at CJ" link placed before the `paid` button as today. `ARM_TEXT` gains three entries, so Release, Hold and Stop in PawScout only take a second click within 8 seconds as "I paid this" and "Delete at CJ" already do ("Not paid after all" stays one click):

```
'release':'Send this order back to the queue? PawScout checks it against Shopify again and, if it passes, sends it to CJ on a later run. Click Release again within 8s to confirm.',
'hold':'Hold this order? PawScout will not send it to CJ until you press Release. Click Hold again within 8s to confirm.',
'stop':'Stop this order in PawScout only? Nothing changes in Shopify: the order stays open and paid, and the customer is NOT refunded. PawScout will never send it to CJ. Click Stop in PawScout only again within 8s to confirm.'
```

- [ ] **Step 10: Update `docs/RUNBOOK-ORDERS.md`**: at lines 29, 30, 37, 114, 166 and 267 the button named Cancel becomes **Stop in PawScout only**, and the `queued` row gains **Hold**; the paragraph under the status table says that Release, Hold and Stop in PawScout only take a second click within 8 seconds, that Stop in PawScout only changes PawScout's own record and nothing in Shopify, and that the server refuses a button the order's state does not allow. The owner emails that say "or cancel it" are reworded in Task 7, when Cancel and refund exists.

- [ ] **Step 11: Run everything**

Run: `npx vitest run tests/console.test.ts`, then `npm test`, `npm run typecheck`, `npm run lint`
Expected: PASS. (No existing test posts `release`, `hold` or `cancel` to the route: `tests/order-owner-paid.test.ts` posts `paid` and `unpaid`, `tests/order-supplier-delete.test.ts` posts `cj-delete`, and both keep passing unchanged.)

- [ ] **Step 12: Commit, push, open pull request 1**

```bash
git add src/order-actions.ts src/index.ts src/console/page.ts docs/RUNBOOK-ORDERS.md tests/order-actions.test.ts tests/order-action-route.test.ts tests/console.test.ts
git commit -m "feat(orders): the server decides which button an order may have, and the risky ones take a second click"
git push
```

---

# Pull request 2: Cancel and refund

### Task 3: One question to CJ with three answers: an order, none, or unreadable

`findOrderByNumber` answers null for an empty answer and for an order it cannot read an id from (fact 2), and throws for the one answer that really means "none" (fact 1). The ending needs those told apart. Existing callers keep today's behaviour.

**Files:**
- Modify: `src/cj.ts:40-44` (`httpError`), `:293-318` (`query`), beside `:683` (new method)
- Test: `tests/cj.test.ts`

**Interfaces:**
- Produces: `export const CJ_ORDER_NOT_FOUND = 1600300;`
- Produces: `export class CjApiError extends Error { constructor(message: string, readonly status: number, readonly code: number | null) }`. `httpError` and the `result: false` branch of `query` throw it. Every message stays exactly what it is today. `httpError` reads the code from the whole body before it cuts the body to 300 characters for the message.
- Produces: `export function isCjOrderNotFound(e: unknown): boolean`: true only for a `CjApiError` whose `code` is `CJ_ORDER_NOT_FOUND` and whose message matches `/order not found/i`.
- Produces:

```ts
export type CjHeldOrder = { cjOrderId: string; numericId: string | null; orderNum: string; status: string; paymentDate: string | null };
export type CjOrderAnswer = { held: 'none' } | { held: 'order'; order: CjHeldOrder } | { held: 'unreadable' };
// on CjClient:
async askOrderByNumber(orderNumber: string): Promise<CjOrderAnswer>;
```

`askOrderByNumber` reads the same order detail `findOrderByNumber` reads. `none` ONLY when that read fails with `isCjOrderNotFound`. `order` when the answer carries `cjOrderCode` or `orderId`, mapped exactly as `findOrderByNumber` maps it. `unreadable` when the read succeeds but the answer is empty, not an object, or carries neither id. Every other failure throws.
- Not changed: `findOrderByNumber` answers and throws exactly as today (it may be written on top of the new method; its existing tests pass untouched). `getOrderDetail`, `getOrderBill`, `getOrderDetailRaw` and `getDispatch` are not changed.

- [ ] **Step 1: Write the failing tests** in `tests/cj.test.ts`, inside the `describe('CjClient.findOrderByNumber', ...)` block that starts at line 341 (its `detailFetch` helper is local to that block), with the answer CJ gave live on 2026-12-18:

```ts
const NOT_FOUND = JSON.stringify({ code: 1600300, result: false, message: 'order not found', data: null, success: false });
const client = (status: number, body: string) =>
  new CjClient(async () => 'tok', (async () => new Response(body, { status })) as unknown as typeof fetch, async () => {});

it('only CJ\'s own "order not found" is an answer of none', async () => {
  expect(await client(400, NOT_FOUND).askOrderByNumber('9999999999991')).toEqual({ held: 'none' });
  expect(await client(200, NOT_FOUND).askOrderByNumber('9999999999991')).toEqual({ held: 'none' });
});

it('an empty answer, or an order with no id PawScout can read, is unreadable and never none', async () => {
  expect(await new CjClient(async () => 'tok', detailFetch(null)).askOrderByNumber('1')).toEqual({ held: 'unreadable' });
  expect(await new CjClient(async () => 'tok', detailFetch({ orderNum: '1', orderStatus: 'CREATED' })).askOrderByNumber('1')).toEqual({ held: 'unreadable' });
  expect(await new CjClient(async () => 'tok', detailFetch({ orderNum: '1', cjOrderId: 'CJ1', orderStatus: 'UNPAID' })).askOrderByNumber('1')).toEqual({ held: 'unreadable' });
});

it('answers the order CJ holds, as findOrderByNumber reads it', async () => {
  const cj = new CjClient(async () => 'tok', detailFetch({ orderId: '26', orderNum: '85', cjOrderCode: 'SD26', orderStatus: 'CREATED' }));
  expect(await cj.askOrderByNumber('85')).toEqual({ held: 'order', order: { cjOrderId: 'SD26', numericId: '26', orderNum: '85', status: 'CREATED', paymentDate: null } });
});

it('still throws on every other refusal', async () => {
  await expect(client(400, JSON.stringify({ code: 1600100, result: false, message: 'Param error' })).askOrderByNumber('1')).rejects.toThrow(/Param error/);
  await expect(client(400, JSON.stringify({ code: 1600300, result: false, message: 'Illegal request' })).askOrderByNumber('1')).rejects.toThrow(/Illegal request/);
  await expect(client(500, 'oops').askOrderByNumber('1')).rejects.toThrow('CJ HTTP 500 - oops');
});

it('a refusal keeps its message and carries its status and code, even when the body is long', async () => {
  const e = await client(400, NOT_FOUND).getOrderDetailRaw('1').catch((x: unknown) => x);
  expect(e).toBeInstanceOf(CjApiError);
  expect([(e as CjApiError).message, (e as CjApiError).status, (e as CjApiError).code]).toEqual([`CJ HTTP 400 - ${NOT_FOUND}`, 400, 1600300]);
  const long = JSON.stringify({ code: 1600300, result: false, message: 'order not found', pad: 'x'.repeat(400) });
  expect(await client(400, long).askOrderByNumber('1')).toEqual({ held: 'none' });
});

it('findOrderByNumber is unchanged: it still throws on "order not found"', async () => {
  await expect(client(400, NOT_FOUND).findOrderByNumber('1')).rejects.toThrow(/order not found/);
});
```

- [ ] **Step 2: Run them**

Run: `npx vitest run tests/cj.test.ts`
Expected: the new tests FAIL (`CjApiError` and `askOrderByNumber` do not exist).

- [ ] **Step 3: Change `src/cj.ts`** to the interfaces above.

- [ ] **Step 4: Run them, then everything**

Run: `npx vitest run tests/cj.test.ts`, then `npm test`, `npm run typecheck`, `npm run lint`
Expected: PASS, including every CJ test that was already there.

- [ ] **Step 5: Commit**

```bash
git add src/cj.ts tests/cj.test.ts
git commit -m "feat(cj): ask whether CJ holds an order, with none, an order and unreadable told apart"
git push -u origin feat/order-cancel-refund
```

### Task 4: One read of an order's cancel state, and one cancel that reaches Shopify once

**Files:**
- Modify: `src/shopify-admin.ts:13`, `:24-76`
- Create: `src/shopify-order-cancel.ts`
- Test: `tests/admin-api-version.test.ts`, `tests/shopify-order-cancel.test.ts` (new)

**Interfaces:**
- Changed, in `src/shopify-admin.ts`: `export type AdminGraphql = (query: string, variables?: Record<string, unknown>, opts?: { once?: boolean }) => Promise<Record<string, unknown>>;`. With `once: true`, `makeAdminGraphql` never re-sends after an answer that leaves it unknown whether Shopify ran the call: an HTTP 5xx is thrown at once. HTTP 429 and a throttle error mean Shopify turned the call away before running it, so they keep today's backoff and retries (the worker does get throttled, and a cancel must not be lost to that). Every existing caller and fake passes two arguments and is unaffected.
- Produces: `export class AdminGraphqlError extends Error { constructor(message: string, readonly codes: string[]) }`, thrown where `makeAdminGraphql` throws for GraphQL `errors` today (HTTP 200 with an `errors` list), with the same message; `codes` is each error's `extensions.code`, or `''` where it has none.
- Produces: `export class AdminHttpError extends Error { constructor(readonly status: number) }`, whose message is `Shopify HTTP <status>` exactly as today, thrown at both places `makeAdminGraphql` throws that message today (lines 55 and 60). A request that itself fails (no answer at all) still throws whatever `fetch` threw.
- Produces, in `src/shopify-order-cancel.ts`:

```ts
export const ORDER_CANCEL_STATE_QUERY = `query pawscoutOrderCancelState($id: ID!) {
  order(id: $id) {
    cancelledAt
    displayFinancialStatus
    displayFulfillmentStatus
    netPaymentSet { shopMoney { amount currencyCode } }
    totalReceivedSet { shopMoney { amount } }
    totalRefundedSet { shopMoney { amount } }
  }
}`;
export const ORDER_CANCEL_MUTATION = `mutation pawscoutOrderCancel($orderId: ID!, $staffNote: String) {
  orderCancel(orderId: $orderId, reason: OTHER, restock: false, notifyCustomer: true, refundMethod: { originalPaymentMethodsRefund: true }, staffNote: $staffNote) {
    job { id done }
    orderCancelUserErrors { field message code }
  }
}`;
export interface CancelState {
  exists: boolean; cancelledAt: string | null; financialStatus: string | null; fulfillmentStatus: string | null;
  currency: string | null; netPaid: number; received: number; refunded: number;
}
export type CancelStateRead = { ok: true; state: CancelState } | { ok: false; error: string };
export type CancelSend =
  | { result: 'accepted'; jobId: string | null }
  | { result: 'refused'; codes: string[] }     // Shopify said no: the cancel did not run
  | { result: 'unknown'; error: string };      // it may have reached Shopify: only a read can tell
export async function readCancelState(admin: AdminGraphql, shopifyOrderId: string): Promise<CancelStateRead>;
export async function sendOrderCancel(admin: AdminGraphql, shopifyOrderId: string, staffNote: string): Promise<CancelSend>;
export function refundedInFull(s: CancelState): boolean;
```

Rules. Neither function ever throws. `readCancelState`: a null `order` is `{ ok: true, state }` with `exists: false`; a net payment, received or refunded amount that is missing or not a finite number is `{ ok: false }`, never zero; a thrown call is `{ ok: false, error }`. `refundedInFull`: `cancelledAt` is set AND `Math.round(netPaid * 100) === 0`. `sendOrderCancel` calls `admin(ORDER_CANCEL_MUTATION, { orderId, staffNote }, { once: true })`:
- a thrown `AdminGraphqlError` is `refused` with its codes, UNLESS one of its codes is `INTERNAL_SERVER_ERROR`, which is `unknown`;
- a thrown `AdminHttpError` below 500 (Shopify turned the call away: 401, 403, 404, or 429 once the retries are used up) is `refused` with the code `HTTP_<status>`; at 500 or above it is `unknown`;
- any other thrown call (the request itself failed) is `unknown` (it may have reached Shopify);
- a missing `orderCancel` payload is `unknown` with `'no payload'`;
- a non-empty `orderCancelUserErrors` is `refused`;
- anything else is `accepted`.

A code is kept when it matches `/^[A-Za-z0-9_]{1,40}$/` and written `OTHER` otherwise; Shopify's message is never kept. `restock: false` is deliberate (spec 7.8 step 4). The ending reads Shopify once after a refusal before it believes it (Task 5), so a refusal judged wrongly here cannot lead to a second cancel.

- [ ] **Step 1: Write the failing caller tests** in `tests/admin-api-version.test.ts`, beside its throttle tests and with their `noSleep`:

```ts
it('a call marked once is never re-sent after a server error, and still retries what Shopify turned away', async () => {
  let calls = 0;
  const fail = (async () => { calls++; return new Response('x', { status: 502 }); }) as unknown as typeof fetch;
  const e = await makeAdminGraphql('a.myshopify.com', 'tok', fail, noSleep)('mutation { x }', {}, { once: true }).catch((x: unknown) => x);
  expect([calls, e instanceof AdminHttpError && e.status, (e as Error).message]).toEqual([1, 502, 'Shopify HTTP 502']);

  let limited = 0;
  const busy = (async () => { limited++; return new Response('x', { status: 429 }); }) as unknown as typeof fetch;
  await expect(makeAdminGraphql('a.myshopify.com', 'tok', busy, noSleep)('mutation { x }', {}, { once: true })).rejects.toThrow('Shopify HTTP 429');
  expect(limited).toBe(4);

  let throttled = 0;
  const t = (async () => { throttled++; return new Response(JSON.stringify({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }), { status: 200 }); }) as unknown as typeof fetch;
  await expect(makeAdminGraphql('a.myshopify.com', 'tok', t, noSleep)('mutation { x }', {}, { once: true })).rejects.toThrow('Throttled');
  expect(throttled).toBe(4);
});

it('a GraphQL refusal is thrown with its codes and its message unchanged', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ errors: [{ message: 'Access denied for orderCancel field.', extensions: { code: 'ACCESS_DENIED' } }, { message: 'second' }] }), { status: 200 })) as unknown as typeof fetch;
  const e = await makeAdminGraphql('a.myshopify.com', 'tok', fetchImpl, noSleep)('mutation { x }').catch((x: unknown) => x);
  expect(e).toBeInstanceOf(AdminGraphqlError);
  expect([(e as AdminGraphqlError).message, (e as AdminGraphqlError).codes]).toEqual(['Access denied for orderCancel field.; second', ['ACCESS_DENIED', '']]);
});
```

- [ ] **Step 2: Write the failing module tests** in `tests/shopify-order-cancel.test.ts`. A fake `admin` is a function that records `(query, variables, opts)` and answers or throws:

```ts
const order = (o: Record<string, unknown>) => ({ order: {
  cancelledAt: null, displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
  netPaymentSet: { shopMoney: { amount: '24.99', currencyCode: 'GBP' } },
  totalReceivedSet: { shopMoney: { amount: '24.99' } }, totalRefundedSet: { shopMoney: { amount: '0.00' } }, ...o } });

it('reads an open, paid order', async () => {
  expect(await readCancelState(async () => order({}), '123')).toEqual({ ok: true, state: {
    exists: true, cancelledAt: null, financialStatus: 'PAID', fulfillmentStatus: 'UNFULFILLED', currency: 'GBP', netPaid: 24.99, received: 24.99, refunded: 0 } });
});
it('asks for the order by its Shopify id', async () => {
  const seen: unknown[] = [];
  await readCancelState(async (q, v) => { seen.push(q, v); return order({}); }, '123');
  expect(seen).toEqual([ORDER_CANCEL_STATE_QUERY, { id: 'gid://shopify/Order/123' }]);
});
it('an order Shopify no longer has is exists false', async () => {
  const r = await readCancelState(async () => ({ order: null }), '123');
  expect(r.ok && r.state.exists).toBe(false);
});
it('an amount that is missing or not a number is "could not tell", never zero', async () => {
  expect((await readCancelState(async () => order({ netPaymentSet: null }), '1')).ok).toBe(false);
  expect((await readCancelState(async () => order({ netPaymentSet: { shopMoney: { amount: 'abc', currencyCode: 'GBP' } } }), '1')).ok).toBe(false);
  expect((await readCancelState(async () => order({ totalRefundedSet: { shopMoney: {} } }), '1')).ok).toBe(false);
});
it('a thrown read is "could not tell", not a throw', async () => {
  expect(await readCancelState(async () => { throw new Error('Shopify HTTP 503'); }, '1')).toEqual({ ok: false, error: 'Shopify HTTP 503' });
});
it('refunded in full needs the cancel date and a net payment of nothing', () => {
  const s = { exists: true, cancelledAt: '2026-12-20T10:00:05Z', financialStatus: 'REFUNDED', fulfillmentStatus: 'UNFULFILLED', currency: 'GBP', netPaid: 0, received: 24.99, refunded: 24.99 };
  expect(refundedInFull(s)).toBe(true);
  expect(refundedInFull({ ...s, netPaid: 0.01 })).toBe(false);
  expect(refundedInFull({ ...s, cancelledAt: null })).toBe(false);
});
it('sends one cancel: full refund to the original payment, no restock, a customer notice, reason OTHER, the staff note, marked once', async () => {
  const seen: unknown[] = [];
  const r = await sendOrderCancel(async (q, v, o) => { seen.push(q, v, o); return { orderCancel: { job: { id: 'gid://shopify/Job/1', done: false }, orderCancelUserErrors: [] } }; }, '123', 'note');
  expect(r).toEqual({ result: 'accepted', jobId: 'gid://shopify/Job/1' });
  expect(seen).toEqual([ORDER_CANCEL_MUTATION, { orderId: 'gid://shopify/Order/123', staffNote: 'note' }, { once: true }]);
  for (const part of ['reason: OTHER', 'restock: false', 'notifyCustomer: true', 'refundMethod: { originalPaymentMethodsRefund: true }']) expect(ORDER_CANCEL_MUTATION).toContain(part);
  expect(ORDER_CANCEL_MUTATION).not.toContain('@idempotent');
  expect(ORDER_CANCEL_MUTATION).not.toMatch(/refund:\s/);
});
it('a user error is a refusal that keeps codes and never Shopify\'s own words', async () => {
  const r = await sendOrderCancel(async () => ({ orderCancel: { job: null, orderCancelUserErrors: [
    { field: ['orderId'], message: 'Order of Jane Doe cannot be cancelled', code: 'INVALID' }, { message: 'x', code: 'not a code' }, { message: 'y' }] } }), '1', 'n');
  expect(r).toEqual({ result: 'refused', codes: ['INVALID', 'OTHER', 'OTHER'] });
});
it('a GraphQL refusal is refused; a lost answer, a server error or no payload is unknown', async () => {
  expect(await sendOrderCancel(async () => { throw new AdminGraphqlError('Access denied', ['ACCESS_DENIED']); }, '1', 'n')).toEqual({ result: 'refused', codes: ['ACCESS_DENIED'] });
  expect((await sendOrderCancel(async () => { throw new AdminGraphqlError('boom', ['INTERNAL_SERVER_ERROR']); }, '1', 'n')).result).toBe('unknown');
  expect(await sendOrderCancel(async () => { throw new AdminHttpError(429); }, '1', 'n')).toEqual({ result: 'refused', codes: ['HTTP_429'] });
  expect(await sendOrderCancel(async () => { throw new AdminHttpError(502); }, '1', 'n')).toEqual({ result: 'unknown', error: 'Shopify HTTP 502' });
  expect(await sendOrderCancel(async () => { throw new Error('fetch failed'); }, '1', 'n')).toEqual({ result: 'unknown', error: 'fetch failed' });
  expect(await sendOrderCancel(async () => ({}), '1', 'n')).toEqual({ result: 'unknown', error: 'no payload' });
});
it('the real caller and the cancel together: a 502 reaches Shopify once and is unknown', async () => {
  let calls = 0;
  const fetchImpl = (async () => { calls++; return new Response('x', { status: 502 }); }) as unknown as typeof fetch;
  const r = await sendOrderCancel(makeAdminGraphql('a.myshopify.com', 'tok', fetchImpl, async () => {}), '1', 'n');
  expect([r.result, calls]).toEqual(['unknown', 1]);
});
```

- [ ] **Step 3: Run them**

Run: `npx vitest run tests/admin-api-version.test.ts tests/shopify-order-cancel.test.ts`
Expected: the new tests FAIL.

- [ ] **Step 4: Change `src/shopify-admin.ts` and write `src/shopify-order-cancel.ts`** to the interfaces and rules above (the module in the shape of `src/shopify-order-money.ts`: an injected `AdminGraphql`, one `try`).

- [ ] **Step 5: Run them, then everything**

Run: `npx vitest run tests/admin-api-version.test.ts tests/shopify-order-cancel.test.ts`, then `npm test`, `npm run typecheck`, `npm run lint`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/shopify-admin.ts src/shopify-order-cancel.ts tests/admin-api-version.test.ts tests/shopify-order-cancel.test.ts
git commit -m "feat(orders): read an order's cancel state, and one cancel that reaches Shopify once"
git push
```

### Task 5: The ending

The heart of this part (spec 7.8). Its state is on the order row (`decline_started_at`, `cancel_sent_at`, the claim), so a run that dies part way is picked up by the next one, and no step depends on a trail line having been written.

**Files:**
- Modify: `src/order-supplier-delete.ts`
- Create: `src/order-decline.ts`
- Test: `tests/order-supplier-delete.test.ts`, `tests/order-decline.test.ts` (new)

**Interfaces:**
- Consumes: `beginDecline`, `claimDecline`, `renewDecline`, `markCancelSent`, `endDecline`, `listDecliningOrders` (Task 1); `askOrderByNumber`, `CjOrderAnswer` (Task 3); `readCancelState`, `sendOrderCancel`, `refundedInFull` (Task 4); `recordAlertDue`, `deliverOrderAlert`, `alertState`, `AlertSend` (`src/order-alert.ts`).
- Produces, in `src/order-supplier-delete.ts`: `export async function deleteAtSupplier(store: TenantStore, cj: SupplierOrderDeleter, order: OrderRow): Promise<SupplierDeleteResult>`: today's `deleteSupplierOrder` body from the CJ lookup on. `deleteSupplierOrder` becomes the row check followed by `deleteAtSupplier`, with no change in what it answers except one field: the failure for an order CJ already shows gone gains `gone: true` (`{ ok: false; code: 409 | 502; error: string; gone?: true }`).
- Produces, in `src/order-decline.ts`:

```ts
export const DECLINE_FROM: readonly OrderRow['status'][] = ['queued', 'held', 'error'];
export const DECLINE_CLAIM_MS = 2 * 60_000;
export const DECLINE_GIVE_UP_MS = 60 * 60_000;
export const DECLINE_READBACKS = 3;          // at the press; an unattended run reads once
export const DECLINE_READBACK_GAP_MS = 2_000;
export const STOP_CJ_UNPAID = 'cancel-refund-stopped: CJ holds an unpaid order';
export const STOP_CJ_LIVE = 'cancel-refund-stopped: CJ holds an order that may be paid';
export const STOP_NO_ANSWER = 'cancel-refund-stopped: no answer within an hour';
export const STOP_SHOPIFY_REFUSED = 'cancel-refund-stopped: Shopify refused the cancel';
export const STOP_NOT_CONFIRMED = 'cancel-refund-stopped: Shopify has not shown the order cancelled';
export const REFUND_NOT_CONFIRMED = 'refund-not-confirmed';
export const STAFF_NOTE = 'Cancelled and refunded in full from PawScout, on the shop owner\'s instruction.';
export const STARTED_TEXT = 'PawScout has started the cancel and refund for this order and is working on it now. It emails you the result.';

export interface DeclineDeps {
  store: TenantStore; admin: AdminGraphql;
  cj: Pick<CjClient, 'askOrderByNumber' | 'findOrderByNumber' | 'deleteOrder'> | null;
  send: AlertSend; shop: string; now?: () => number; pause?: (ms: number) => Promise<void>;
}
export type DeclineOutcome =
  | { state: 'declined'; text: string }
  | { state: 'waiting'; text: string }     // still `declining`: a later run goes on
  | { state: 'stopped'; text: string }     // the order has left `declining`, with the reason on it
  | { state: 'busy' };                     // another caller holds it; this caller ended nothing and sent nothing
export async function startDecline(deps: DeclineDeps, order: OrderRow): Promise<'begun' | 'busy' | 'gone'>;
export async function continueDecline(deps: DeclineDeps, shopifyOrderId: string, opts: { attended: boolean; deleteAtCj?: boolean }): Promise<DeclineOutcome>;
export async function pressDecline(deps: DeclineDeps, order: OrderRow, action: 'cancel-refund' | 'cj-delete-cancel-refund'): Promise<{ refused: 'busy' | 'gone' } | Exclude<DeclineOutcome, { state: 'busy' }>>;
export async function resumeDeclines(deps: DeclineDeps): Promise<{ checked: number; declined: number; stopped: number; waiting: number }>;
```

`startDecline` is `beginDecline(id, DECLINE_FROM, now)`, which writes the trail line `decline-started` (detail `was <status>`) together with the status.

`pressDecline` is what the owner's press runs: `startDecline` (`'busy'` or `'gone'` is returned as `{ refused }`); the trail line `operator-action` with the action name; `continueDecline(deps, id, { attended: true, deleteAtCj: action === 'cj-delete-cancel-refund' })`; and a `busy` from that call, which means the 15 minute run took the order in the same moment and is doing the work, is returned as `{ state: 'waiting', text: STARTED_TEXT }`.

**`continueDecline`, step by step.** `now` is `deps.now()` (default `Date.now`); every store call below takes that `now` as its ISO time. `name` is the order's name or its id. "Since" means the trail lines after the newest `decline-started` line, or the whole trail when there is none.

1. **Take it.** `claim` is the ISO time `now + DECLINE_CLAIM_MS`. `claimDecline(id, now, claim)` refused: answer `busy` and do nothing. Then read the row. Every `renewDecline`, `markCancelSent` and `endDecline` below passes the caller's current `claim` (a `renewDecline` that succeeds extends it to `DECLINE_CLAIM_MS` from that moment, and its new value is the claim from then on); if any of them answers false, another caller holds the order: write nothing more, send nothing, answer `busy`.
2. **Already sent?** If the row's `cancel_sent_at` is set, go to step 7.
3. **Give up:** if `now` is `DECLINE_GIVE_UP_MS` or more after the row's `decline_started_at`, STOP with `STOP_NO_ANSWER`.
4. **Ask CJ** with `askOrderByNumber`, by the order number PawScout gives CJ, which is `shopify_order_id`:
   - no CJ client, a thrown call, `unreadable`, or an order whose `orderNum` is not that number: WAIT (`CJ is not connected`, `CJ did not answer`, `CJ gave an answer PawScout cannot read`, `CJ answered as another order`).
   - `none`: if the row records a `cj_order_id`, ask once more by that id and judge that answer by these same rules (its `orderNum` must still be the order number); a second `none` is clear. Clear is recorded as `decline-cj-clear` with the detail `none`.
   - an order with status `CANCELLED` or `TRASH` (upper-cased): clear, recorded as `decline-cj-clear` with `<cjOrderId> <STATUS>`, and, when the trail holds no `supplier-order-deleted` or `supplier-order-gone` line yet, as `supplier-order-gone` with the same detail (what Delete at CJ writes when it finds an order already gone, so the console and the emails of Task 6 count it as no CJ order).
   - any other order is live. With a payment date, or a status other than `CREATED` and `IN_CART`: STOP with `STOP_CJ_LIVE`. Otherwise it is unpaid and not yet confirmed:
     - without `opts.deleteAtCj`: STOP with `STOP_CJ_UNPAID`.
     - with `opts.deleteAtCj`: first run step 5's read of Shopify and every one of its stops, so nothing is deleted at CJ for an order Shopify will not let PawScout cancel; then `renewDecline` (false answers `busy`, and nothing is deleted), so the delete's three calls to CJ start with a full claim. Then `deleteAtSupplier(store, cj, order)`. A success, or a failure with `gone: true`, is clear, recorded as `decline-cj-clear` with `<cjOrderId> deleted`. Any other failure is a STOP with `STOP_CJ_UNPAID` whose console text is the delete's own error sentence.
5. **Read Shopify** (`readCancelState`):
   - not ok: WAIT (`Shopify did not answer`).
   - `exists` false: STOP with the existing reason `order-missing`.
   - `cancelledAt` set: somebody else cancelled it (PawScout has sent nothing, or step 2 would have caught it). Spec 7.8 step 3: it is recorded and nothing more is done. END AS CANCELLED IN SHOPIFY: `endDecline(id, claim, 'cancelled', ['shopify-cancelled'])`, the trail line `decline-stopped` with the detail `already cancelled in Shopify`, the outcome `stopped`; unattended, the "was stopped" email. It is never called declined, and no cancel is sent.
   - financial status `REFUNDED`, `PARTIALLY_REFUNDED` or `VOIDED`: STOP with the existing reason `refunded`.
   - fulfilment status `FULFILLED` or `PARTIALLY_FULFILLED`: STOP with the existing reason `already-fulfilled`.
   - financial status anything but `PAID`: STOP with the existing reason `not-paid`.
6. **Send the cancel, once.** `markCancelSent(id, claim, now)` first: false answers `busy` (step 1's rule), and nothing is sent. On true: the trail line `decline-cancel-sent` with the detail `sent`, then `sendOrderCancel(admin, id, STAFF_NOTE)`:
   - `refused`: read Shopify once. Cancelled there after all: go to step 7 with that state. Otherwise STOP with `STOP_SHOPIFY_REFUSED`, the codes joined by a comma in the trail detail.
   - `accepted` or `unknown`: go to step 7.
7. **Read back.** At the press (`attended`) up to `DECLINE_READBACKS` reads, `DECLINE_READBACK_GAP_MS` apart; unattended, one read.
   - a read shows `refundedInFull`: END DECLINED (`endDecline(id, claim, 'declined', [])`, the trail line `decline-confirmed` with `cancelled <date>; refunded <currency> <amount>`, the owner's email, the outcome `declined`).
   - otherwise, while `now` is less than `DECLINE_GIVE_UP_MS` after the row's `cancel_sent_at`: WAIT (`Shopify has not confirmed the cancel yet`).
   - after that, by what the last read showed:
     - cancelled, not refunded in full: `endDecline(id, claim, 'cancelled', ['shopify-cancelled', REFUND_NOT_CONFIRMED])`, `decline-unconfirmed` with `cancelled; <financial status>; net paid <currency> <amount>`, the "refund could not be confirmed" email, outcome `stopped`.
     - not cancelled, or Shopify could not be read: STOP with `STOP_NOT_CONFIRMED`, and its own email.

**STOP** means: `endDecline(id, claim, 'held', [...kept, reason])`, where `kept` is the row's reasons without any that start `cancel-refund-stopped` or `awaiting-payment:`; the trail line `decline-stopped` with the reason, followed by `: <cjOrderId> <status word>` for a CJ stop; and the outcome `stopped` with the sentence below. A stopped order is held, never put back in the queue. A STOP that is NOT `attended` emails the owner ("was stopped"); an attended one does not, because the owner is reading the answer. `STOP_NOT_CONFIRMED` always emails.

**Any ending that emails tells first, then ends** (the repository's own rule at `src/fulfil-run.ts:1299-1311`: a run killed between the two must not leave an order that looks handled and an owner who was never told). In this order: (a) `renewDecline`: false answers `busy` and nothing is written, so a caller that lost the order while it waited on the network never leaves an email behind, and one that still holds it has a full claim for the steps that follow; (b) read the "since" trail and `alertState(since, subject)` with its default clock (trail lines carry the real time); (c) when that is `untold`, `recordAlertDue`; if the marker cannot be recorded, WAIT (`the alert could not be recorded`) and end nothing; (d) `endDecline`; (e) the ending's own trail line; (f) only when this call recorded the marker in (c), `deliverOrderAlert(..., { dueRecorded: true })`. An alert another caller already recorded is delivered by that caller or by the existing retry sweep, so it is never sent twice.

**WAIT** means: the trail line `decline-waiting` with the fixed phrase, unless the newest `decline-` line "since" is that same phrase; the outcome `waiting`. Nothing else is written. The console sentence is chosen by the row, not by the step: the "before the cancel is sent" sentence while `cancel_sent_at` is null, the "after it is sent" sentence once it is set, so a WAIT in the ending's own step (c) never says that nothing was cancelled.

**The texts.** `link` is `https://<shop>/admin/orders/<shopify_order_id>`. `cjLine` comes from the newest `decline-cj-clear` line "since": `none` gives `CJ was asked first: it holds no order for this purchase.`; `<id> <STATUS>` gives `CJ was asked first: it shows its order <id> as <STATUS>.`; `<id> deleted` gives `Its unpaid order at CJ, <id>, was deleted first at your press.`; no such line gives no sentence.

| When | Console answer (`text`) | Owner email |
|---|---|---|
| declined, money was received | `Order <name> is cancelled and <currency> <amount> was refunded in full. Shopify confirmed both.` | Subject `Order <name> was cancelled and refunded in full`. Text: `Order <name> was cancelled in Shopify and <currency> <amount> was refunded to the customer's original payment method. PawScout read the order back and Shopify shows both. Shopify sends the customer its own cancellation email. <cjLine> Order in Shopify: <link>` |
| declined, nothing was received | `Order <name> is cancelled. Nothing had been paid for it, so nothing was refunded.` | Same subject; the first sentence is `Order <name> was cancelled in Shopify. Nothing had been paid for it, so nothing was refunded.` |
| waiting before the cancel is sent | `Not finished: <phrase>. Nothing has been cancelled or refunded. PawScout tries again on each 15 minute run for up to an hour, and emails you the result.` | none |
| waiting after it is sent | `The cancel was sent to Shopify, which has not confirmed it yet. PawScout reads the order again on each 15 minute run and emails you when Shopify shows it, or after an hour if it does not.` | none |
| `STOP_CJ_UNPAID` | `CJ holds an unpaid order for this purchase (<cjOrderId>, <status>). Nothing was cancelled or refunded. Remove it at CJ first: press Delete at CJ, cancel and refund if this order shows that button, or cancel it inside CJ, then press Cancel and refund again.` | when unattended: subject `Order <name>: the cancel and refund was stopped`, the same sentence, and the link |
| `STOP_CJ_LIVE` | `CJ holds an order for this purchase that may be paid (<cjOrderId>, <status>). Nothing was cancelled or refunded. Settle it at CJ first, then press Cancel and refund again.` | as above |
| `STOP_NO_ANSWER` | `PawScout could not get the answers it needs within an hour, so nothing was cancelled or refunded. Press Cancel and refund again to retry.` | as above |
| `STOP_SHOPIFY_REFUSED` | `Shopify refused the cancel (<codes>). Nothing was cancelled or refunded. Look at the order in Shopify.` When every code is `THROTTLED` or `HTTP_429` the sentence is instead `Shopify was too busy to take the cancel. Nothing was cancelled or refunded. Press Cancel and refund again.` | as above |
| `order-missing`, `refunded`, `already-fulfilled`, `not-paid` | `Shopify shows this order as <not found / refunded / fulfilled / not paid in full>, so PawScout did not cancel it. Deal with it in Shopify.` | as above |
| already cancelled in Shopify | `Shopify already shows this order as cancelled, so PawScout sent no cancel for it now. Check its refund in Shopify.` | as above |
| `STOP_NOT_CONFIRMED` | `Shopify has not shown this order as cancelled an hour after the cancel was sent. Nothing shows as refunded. Look at the order in Shopify, or press Cancel and refund again.` | always: subject `Order <name>: the cancel and refund could not be confirmed`, the same sentence, and the link |
| cancelled, refund not confirmed | `Shopify shows this order cancelled, but its refund is not complete an hour later (<financial status>, <currency> <amount> not refunded). Check the refund in Shopify.` | always: subject `Order <name> was cancelled, but its refund could not be confirmed`, the same sentence, the link, and `PawScout has stopped checking this order.` |

`<status>` in a text or a trail detail is CJ's status word when it matches `/^[A-Za-z_]{1,32}$/`, else `a status PawScout does not recognise`.

**`resumeDeclines`:** for each of `listDecliningOrders()`, `continueDecline(deps, id, { attended: false })` in its own `try`: `busy` is not counted, a throw is logged with the order's name and counted as `waiting`, and never stops the rest. It never passes `deleteAtCj`: PawScout deletes at CJ only at the owner's press.

- [ ] **Step 1: Let the delete at CJ be used on an order that is not cancelled.** Failing test first, in `tests/order-supplier-delete.test.ts`:

```ts
it('deleteAtSupplier removes an unpaid CJ order for an order that is not cancelled, and says when CJ already shows it gone', async () => {
  const store = new TenantStore(env.DB, SHOP);
  const o = await seed(store, 'K1', 'held', 'SD-K1');
  const { cj, deletes } = fakeCj([held('K1', 'CREATED'), held('K1', 'TRASH')]);
  expect(await deleteAtSupplier(store, cj, o)).toEqual({ ok: true, cjOrderId: 'SD-K1', before: 'CREATED', after: 'TRASH' });
  expect(deletes).toEqual(['N-K1']);
  const again = await deleteAtSupplier(store, fakeCj([held('K1', 'TRASH')]).cj, o);
  expect(again).toMatchObject({ ok: false, code: 409, gone: true });
});
```

The existing assertion at `tests/order-supplier-delete.test.ts:164` (`CJ already shows this order as ...`) compares with `toEqual`, so it gains `gone: true` in its expected object. That is the only existing expectation this field changes. Run `npx vitest run tests/order-supplier-delete.test.ts` (FAIL), change `src/order-supplier-delete.ts` to the interface above, run it again (PASS).

- [ ] **Step 2: Write the test helpers** at the top of `tests/order-decline.test.ts`:

```ts
const SHOP = 'dec.myshopify.com';
const T0 = Date.parse('2026-12-20T10:00:00.000Z');
const node = (o: { cancelledAt?: string | null; fin?: string; ful?: string; net?: string; received?: string; refunded?: string } = {}) => ({ order: {
  cancelledAt: o.cancelledAt ?? null, displayFinancialStatus: o.fin ?? 'PAID', displayFulfillmentStatus: o.ful ?? 'UNFULFILLED',
  netPaymentSet: { shopMoney: { amount: o.net ?? '24.99', currencyCode: 'GBP' } },
  totalReceivedSet: { shopMoney: { amount: o.received ?? '24.99' } }, totalRefundedSet: { shopMoney: { amount: o.refunded ?? '0.00' } } } });
const OPEN = node();
const DONE = node({ cancelledAt: '2026-12-20T10:00:05Z', fin: 'REFUNDED', net: '0.00', refunded: '24.99' });
const ACCEPTED = { orderCancel: { job: { id: 'gid://shopify/Job/1', done: false }, orderCancelUserErrors: [] } };
const NONE = { held: 'none' } as const;
const live = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ held: 'order', order: { cjOrderId: `SD-${id}`, numericId: `N-${id}`, orderNum: id, status, paymentDate: null, ...extra } }) as const;
const held = (id: string, status: string) => live(id, status).order;   // what findOrderByNumber answers
// fakeAdmin(reads, cancel = ACCEPTED): a fake Shopify. Reads answer in turn (the last repeats; an Error is thrown);
//   the cancel answers `cancel` or throws it; `calls` gets 'read' or 'cancel' per call.
// fakeCj({ asks, finds = [] }): askOrderByNumber answers `asks` in turn (the last repeats; an Error is thrown) and
//   records the number in `asked`; findOrderByNumber answers `finds` the same way; deleteOrder records its id in `deletes`.
// deps(over) builds DeclineDeps with the test's own `store`, shop: SHOP, now: () => clock.t (clock.t starts at T0),
//   pause: async () => {}, and a send that pushes { subject, text } onto `sent` and answers 'sent'.
// seed(id, status, holdReasons = [], cj = null): one insertOrderIfNew (order name '#' + id), then
//   updateOrder(id, { cj_order_id: cj }) when cj is given; answers the row.
```

- [ ] **Step 3: Write the failing tests.** Each seeds an order, calls `startDecline`, then `continueDecline`, unless it says otherwise.

```ts
it('an order CJ has never held is cancelled, refunded, read back and declined, and the owner is told once', async () => {
  const o = await seed('D1', 'queued');
  const sh = fakeAdmin([OPEN, DONE]); const cj = fakeCj({ asks: [NONE] }); const d = deps({ admin: sh.admin, cj: cj.cj });
  expect(await startDecline(d, o)).toBe('begun');
  const r = await continueDecline(d, 'D1', { attended: true });
  expect(r).toEqual({ state: 'declined', text: 'Order #D1 is cancelled and GBP 24.99 was refunded in full. Shopify confirmed both.' });
  expect(sh.calls).toEqual(['read', 'cancel', 'read']);
  expect(cj.asked).toEqual(['D1']);
  const row = (await store.getOrder('D1'))!;
  expect([row.status, row.hold_reasons, row.cancel_sent_at]).toEqual(['declined', '[]', new Date(T0).toISOString()]);
  expect((await store.listOrderEvents('D1')).map((e) => [e.kind, e.detail])).toEqual([
    ['decline-started', 'was queued'], ['decline-cj-clear', 'none'], ['decline-cancel-sent', 'sent'],
    ['owner-alert-due', 'Order #D1 was cancelled and refunded in full'],
    ['decline-confirmed', 'cancelled 2026-12-20; refunded GBP 24.99'],
    ['owner-alerted', 'Order #D1 was cancelled and refunded in full']]);
  expect(sent.map((s) => s.subject)).toEqual(['Order #D1 was cancelled and refunded in full']);
  expect(sent[0].text).toContain('CJ was asked first: it holds no order for this purchase.');
  expect(sent[0].text).toContain('https://dec.myshopify.com/admin/orders/D1');
});

it('CJ is asked before Shopify is touched, and a live unpaid order there stops everything', async () => {
  const o = await seed('D2', 'error', ['failed at pay'], 'SD-D2');
  const sh = fakeAdmin([OPEN]); const cj = fakeCj({ asks: [live('D2', 'CREATED')] }); const d = deps({ admin: sh.admin, cj: cj.cj });
  await startDecline(d, o);
  const r = await continueDecline(d, 'D2', { attended: true });
  expect(r).toEqual({ state: 'stopped', text: 'CJ holds an unpaid order for this purchase (SD-D2, CREATED). Nothing was cancelled or refunded. Remove it at CJ first: press Delete at CJ, cancel and refund if this order shows that button, or cancel it inside CJ, then press Cancel and refund again.' });
  expect([sh.calls, cj.deletes]).toEqual([[], []]);
  const row = (await store.getOrder('D2'))!;
  expect([row.status, row.hold_reasons]).toEqual(['held', JSON.stringify(['failed at pay', STOP_CJ_UNPAID])]);
  expect(sent).toEqual([]);   // the owner is reading the answer
});

it('a CJ order PawScout never recorded stops it too', async () => {
  const o = await seed('D3', 'held');   // no cj_order_id on the row
  const sh = fakeAdmin([OPEN]); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [live('D3', 'IN_CART')] }).cj });
  await startDecline(d, o);
  expect((await continueDecline(d, 'D3', { attended: true })).state).toBe('stopped');
  expect(JSON.parse((await store.getOrder('D3'))!.hold_reasons!)).toContain(STOP_CJ_UNPAID);
  expect(sh.calls).toEqual([]);
});

it('an empty or unreadable answer from CJ means wait, never "CJ holds none"', async () => {
  const o = await seed('D4', 'held');
  const sh = fakeAdmin([OPEN]); const d = deps({ admin: sh.admin, cj: fakeCj({ asks: [{ held: 'unreadable' }] }).cj });
  await startDecline(d, o);
  const r = await continueDecline(d, 'D4', { attended: true });
  expect(r.state).toBe('waiting');
  expect([(await store.getOrder('D4'))!.status, sh.calls]).toEqual(['declining', []]);
  expect((await store.listOrderEvents('D4')).map((e) => [e.kind, e.detail])).toContainEqual(['decline-waiting', 'CJ gave an answer PawScout cannot read']);
});

it('the owner\'s email is recorded as due before the order is ended', async () => {
  const o = await seed('D5', 'held');
  const d = deps({ admin: fakeAdmin([OPEN, DONE]).admin, cj: fakeCj({ asks: [NONE] }).cj });
  const seen: string[] = [];
  const end = store.endDecline.bind(store);
  store.endDecline = async (...a: Parameters<typeof end>) => { seen.push(...(await store.listOrderEvents('D5')).map((e) => e.kind)); return end(...a); };
  await startDecline(d, o);
  await continueDecline(d, 'D5', { attended: true });
  expect(seen).toContain('owner-alert-due');
  expect(seen).not.toContain('owner-alerted');
});
```

The rest, each with the assertions named:

| Test name | Given | Asserts |
|---|---|---|
| `a confirmed or paid CJ order stops it with the settle-at-CJ wording` | CJ answers, one order each: `live(id, 'UNPAID')`; `live(id, 'UNSHIPPED')`; `live(id, 'CREATED', { paymentDate: '2026-12-19 10:00:00' })` | each: `stopped`, reasons contain `STOP_CJ_LIVE`, `sh.calls` is `[]` |
| `a CJ order shown as TRASH or CANCELLED does not stop it` | CJ answers `live('X', 'trash')` | `declined`; the trail holds `['decline-cj-clear', 'SD-X TRASH']` and `['supplier-order-gone', 'SD-X TRASH']`; the email contains `CJ was asked first: it shows its order SD-X as TRASH.` |
| `CJ not connected, not answering, or answering as another order means wait` | `cj: null`; CJ throws; CJ answers `live('OTHER', 'CREATED')` | each: `waiting`, status `declining`, `sh.calls` is `[]`, one `decline-waiting` line with its phrase; a second call after `clock.t += 3 * 60_000` adds no second identical line |
| `a recorded CJ order id is asked for by itself when the order number finds nothing` | row `cj_order_id: 'SD9'`; CJ answers `NONE` then `live('D7', 'CREATED')` | `cj.asked` is `['D7', 'SD9']`; `stopped` with `STOP_CJ_UNPAID` |
| `Shopify not answering means wait` | first read throws | `waiting`; no `cancel` in `sh.calls`; `cancel_sent_at` is null |
| `an order Shopify no longer has, has refunded, has fulfilled or does not show as paid is stopped with that reason and nothing is sent` | reads: `{ order: null }`; `node({ fin: 'PARTIALLY_REFUNDED' })`; `node({ ful: 'FULFILLED' })`; `node({ fin: 'PENDING' })` | reasons end with `order-missing`; `refunded`; `already-fulfilled`; `not-paid`; `sh.calls` is `['read']` each time |
| `an order somebody else already cancelled in Shopify is recorded, not cancelled again and not called declined` | reads `[DONE]` | `stopped`; `sh.calls` is `['read']`; status `cancelled`, reasons `['shopify-cancelled']`; the trail holds `['decline-stopped', 'already cancelled in Shopify']` and no `decline-cancel-sent`; `cancel_sent_at` is null; `sent` is `[]` |
| `the cancel is marked on the order before it is sent, and is never sent twice` | the cancel throws `new AdminHttpError(502)`, and before it throws the fake reads the order row and keeps its `cancel_sent_at`; reads stay `OPEN` | what the fake kept is set (the mark was on the row at the moment of the send); first call: `waiting` with the "was sent" text; `clock.t += 3 * 60_000`; second call: `waiting`; `sh.calls.filter((c) => c === 'cancel')` has length 1 |
| `a cancel Shopify was too busy to take stops with the press-again sentence` | the cancel throws `new AdminGraphqlError('Throttled', ['THROTTLED'])`; reads `[OPEN, OPEN]` | `stopped`; reasons contain `STOP_SHOPIFY_REFUSED`; text `Shopify was too busy to take the cancel. Nothing was cancelled or refunded. Press Cancel and refund again.` |
| `two callers at the same moment: one works, one is told busy` | `Promise.all` of two `continueDecline` | exactly one `busy`; one `cancel` |
| `a caller that lost the order while it waited on CJ sends nothing, ends nothing and leaves no email behind` | the first call is `attended: false`; the fake CJ's first `askOrderByNumber` moves `clock.t` on 3 minutes and lets a second `continueDecline` run to its end (it declines) before answering `NONE`; every later ask answers `NONE` at once | the first call answers `busy`; one `cancel` in all; `sent` has one entry (the declined email); the trail holds exactly one `owner-alert-due`; status `declined` |
| `a refusal from Shopify is read back before it is believed` | the cancel answers a user error `INVALID`; (a) reads `[OPEN, DONE]`; (b) reads `[OPEN, OPEN]` | (a) `declined`; (b) `stopped`, reasons contain `STOP_SHOPIFY_REFUSED`, the trail holds `['decline-stopped', 'cancel-refund-stopped: Shopify refused the cancel: INVALID']` |
| `cancelled but not refunded in full is never called declined` | reads `[OPEN, node({ cancelledAt: '2026-12-20T10:00:05Z', fin: 'PAID', net: '24.99' })]` repeating | first call `waiting`, status `declining`; `clock.t += 61 * 60_000`; second call `stopped`; status `cancelled`, reasons `['shopify-cancelled', 'refund-not-confirmed']`; `sent` subjects are `['Order #D12 was cancelled, but its refund could not be confirmed']` |
| `not confirmed an hour after the cancel was sent: the owner is told and the order is held with the button again` | (a) reads stay `OPEN`; (b) reads `[OPEN]` then throw for ever | each, after 61 minutes: `stopped`; status `held`; reasons contain `STOP_NOT_CONFIRMED`; one email, subject `Order #<id>: the cancel and refund could not be confirmed`, also when `attended` |
| `a cancel that could not be sent within an hour gives up, and an unattended stop emails the owner once` | CJ throws for ever; `attended: false` | after 61 minutes: `stopped`; reasons contain `STOP_NO_ANSWER`; one email, subject `Order #D15: the cancel and refund was stopped`; the trail shows `owner-alert-due` before `decline-stopped` |
| `a second cancel and refund on the same order can email its stop again` | the order of the previous row, pressed again (`startDecline`), CJ still throwing, 61 minutes on | a second email with the same subject (the first one's markers are before the newest `decline-started`) |
| `an order nobody paid for is declined with nothing refunded` | reads `[node({ net: '0.00', received: '0.00' }), node({ cancelledAt: '2026-12-20T10:00:05Z', net: '0.00', received: '0.00' })]` | text `Order #D16 is cancelled. Nothing had been paid for it, so nothing was refunded.` |
| `the combined press deletes at CJ only after Shopify has been read as cancellable, then cancels` | `deleteAtCj: true`; asks `[live('D20', 'CREATED')]`; finds `[held('D20', 'CREATED'), held('D20', 'TRASH')]`; reads `[OPEN, OPEN, DONE]` | `declined`; `sh.calls` is `['read', 'read', 'cancel', 'read']`; `cj.deletes` is `['N-D20']`; the trail holds `['supplier-order-deleted', 'SD-D20']` and `['decline-cj-clear', 'SD-D20 deleted']`; the email contains `Its unpaid order at CJ, SD-D20, was deleted first at your press.` |
| `the combined press deletes nothing when Shopify would not let the order be cancelled` | `deleteAtCj: true`; asks `[live('D21', 'CREATED')]`; reads `[node({ fin: 'PARTIALLY_REFUNDED' })]` | `stopped` with `refunded`; `cj.deletes` is `[]` |
| `a delete CJ refuses stops the cancel with CJ's order still named` | `deleteAtCj: true`; asks `[live('D22', 'CREATED')]`; finds `[held('D22', 'UNPAID')]`; reads `[OPEN]` | `stopped`; reasons contain `STOP_CJ_UNPAID`; the text is the delete's own sentence (`CJ shows this order as UNPAID, and CJ deletes only an order that is CREATED or IN_CART. Cancel it in CJ's dashboard instead.`); no `cancel` |
| `the 15 minute run never deletes at CJ` | a declining order; asks `[live('D23', 'CREATED')]`; `resumeDeclines` | `{ checked: 1, declined: 0, stopped: 1, waiting: 0 }`; `cj.deletes` is `[]`; one "was stopped" email |
| `pressDecline: a refusal, the trail line, and a run that took the order first` | (a) a `submitted` order; (b) a `held` order; (c) a `held` order, with `store.claimDecline` made to answer false (another caller holds it) | (a) `{ refused: 'gone' }` and no trail; (b) `declined`, and the trail holds `['operator-action', 'cancel-refund']` straight after `decline-started`; (c) `{ state: 'waiting', text: STARTED_TEXT }` |
| `nothing personal reaches the trail or a hold reason` | CJ answers `live('P1', 'shipped to Jane Doe')`; a second order's cancel answers a user error with message `Jane Doe, 1 High Street` | no trail detail and no hold reason of either order contains `Jane`; the first reads `a status PawScout does not recognise` |
| `resumeDeclines finishes what it can and one failing order does not stop the rest` | three declining orders `R1`, `R2`, `R3`, with fakes that answer by order number, not by turn: CJ answers `NONE` for `R1` and throws for `R2` and `R3`; Shopify shows `R1` open, then done; `store.listOrderEvents` is made to throw for `R2` | `{ checked: 3, declined: 1, stopped: 0, waiting: 2 }`; `R1` is `declined` |
| `the real CJ client and the real Shopify module, end to end` | a real `CjClient` over a fetch that answers CJ's live "order not found" (HTTP 400, code 1600300); the fake admin | `declined`, with `['decline-cj-clear', 'none']` in the trail |

- [ ] **Step 4: Run them**

Run: `npx vitest run tests/order-decline.test.ts`
Expected: FAIL (the module does not exist).

- [ ] **Step 5: Write `src/order-decline.ts`** to the interfaces, the steps, STOP, WAIT, "tells first, then ends" and the texts above. Every Shopify and CJ call sits behind the modules of Tasks 3 and 4 and `deleteAtSupplier`; this file calls no `fetch` and builds no GraphQL.

- [ ] **Step 6: Run them, then everything**

Run: `npx vitest run tests/order-decline.test.ts tests/order-supplier-delete.test.ts`, then `npm test`, `npm run typecheck`, `npm run lint`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/order-supplier-delete.ts src/order-decline.ts tests/order-supplier-delete.test.ts tests/order-decline.test.ts
git commit -m "feat(orders): the cancel and refund ending, CJ asked first and Shopify read back"
git push
```

### Task 6: The existing handlers stand aside for an order PawScout is declining

PawScout's own cancel comes back as Shopify's cancel notice and its refund notice (F24). Today each would write "cancelled in Shopify" over the ending, or hold the order as refunded, or email "do NOT pay". The order run and the 15 minute re-check never see a `declining` or `declined` order (Task 1's tests pin that), so two handlers remain, plus the emails that name a CJ order which is gone.

**Files:**
- Modify: `src/order-cancel.ts:108-113` (the generic cancel alert), `:159-192` (`applyCancel`), `:209-220` (`refundAlertFor`), `:253-291` (`applyRefund`)
- Modify: `src/order-money-run.ts:40-48` (`nextMoneyRead`)
- Modify: `src/fulfil-run.ts:1305` (the stop alert of `recheckUnsettledSupplierOrders`)
- Test: `tests/order-cancel.test.ts`, `tests/order-webhook-routes.test.ts`, `tests/order-money-run.test.ts`, `tests/fulfil-run.test.ts`

**Interfaces:**
- Changed: `applyCancel` on a `declining` or `declined` row takes a new branch straight after the row is loaded. The branch reads the trail itself, writes one `cancel-received` line (detail `was declining` or `was declined`) when the trail holds none, changes nothing else, and answers `{ changed: false, alert: null }` on the first delivery and on every repeat.
- Changed: `applyRefund` on a `declining` or `declined` row writes its `refund-received` line exactly as today (same dedupe), changes nothing else, and answers `{ changed: false, alert: null }`, whether or not the row carries a CJ order id.
- Changed: `nextMoneyRead` treats `declined` as it treats `cancelled`, in both of its branches.
- Changed (spec 7.8 step 8, last sentence): a CJ order that was deleted and confirmed gone counts as no CJ order in these emails. When the order's trail holds a `supplier-order-deleted` or a `supplier-order-gone` line: the generic cancel alert (`Order <name> was cancelled and a supplier order exists for it`) and the refund alert are not raised, so a refund on such a held order holds it as `refunded`; and the 15 minute re-check still writes its stop for such an order but raises no "supplier order exists" alert (it reads `store.supplierGoneOrderIds()` once per run). The alerts for an order waiting for payment, sent or fulfilled are not touched.

- [ ] **Step 1: Write the failing tests** in `tests/order-cancel.test.ts`, with that file's own `seedOrder(store, id, status, { cjOrderId })` (line 12) and a `store` built as its neighbours build theirs:

```ts
for (const status of ['declining', 'declined'] as const) {
  it(`a cancel notice for an order PawScout is ${status} is recorded and changes nothing`, async () => {
    await seedOrder(store, 'X1', status, { cjOrderId: 'SD-X1' });   // a CJ order id on the row would raise an alert on any other status
    expect(await applyCancel(store, 'X1')).toEqual({ changed: false, alert: null });
    expect(await applyCancel(store, 'X1')).toEqual({ changed: false, alert: null });   // a redelivery
    expect((await store.getOrder('X1'))!.status).toBe(status);
    expect((await store.listOrderEvents('X1')).map((e) => [e.kind, e.detail])).toEqual([['cancel-received', `was ${status}`]]);
  });

  it(`a refund notice for an order PawScout is ${status} is recorded and changes nothing: no hold, no alert`, async () => {
    await seedOrder(store, 'X2', status, { cjOrderId: 'SD-X2' });
    const info = { orderId: 'X2', refundId: '77', amount: 24.99, currency: 'GBP' };
    expect(await applyRefund(store, info)).toEqual({ changed: false, alert: null });
    expect(await applyRefund(store, info)).toEqual({ changed: false, alert: null });
    const row = (await store.getOrder('X2'))!;
    expect([row.status, row.hold_reasons]).toEqual([status, '[]']);
    expect((await store.listOrderEvents('X2')).map((e) => [e.kind, e.detail])).toEqual([['refund-received', 'refund 77: GBP 24.99']]);
  });
}

it('a CJ order the trail shows deleted or gone counts as no CJ order: no "supplier order exists" email on a cancel or a refund', async () => {
  for (const [id, kind, detail] of [['G1', 'supplier-order-deleted', 'SD-G1'], ['G2', 'supplier-order-gone', 'SD-G2 TRASH']] as const) {
    await seedOrder(store, id, 'held', { cjOrderId: `SD-${id}` });
    await store.addOrderEvent(id, kind, detail);
    expect(await applyRefund(store, { orderId: id, refundId: '5', amount: 5, currency: 'GBP' })).toEqual({ changed: true, alert: null });
    expect((await store.getOrder(id))!.hold_reasons).toBe('["refunded"]');
    expect(await applyCancel(store, id)).toEqual({ changed: true, alert: null });
    expect((await store.getOrder(id))!.status).toBe('cancelled');
  }
});
```

In `tests/order-webhook-routes.test.ts`, with that file's own `seedConfig`, `seedOrder` and `postWebhook` (lines 61 to 96) and the payload shapes its `orders-cancelled` and `refunds-create` blocks already post, the seam through the real routes: a signed `orders/cancelled` delivery and a signed `refunds/create` delivery for a `declining` order each answer 200, leave the status `declining`, and add no `owner-alert-due` line.

In `tests/order-money-run.test.ts`: `nextMoneyRead({ ageHours: 72, status: 'declined', hasCjOrder: false, feeRecorded: true, billRead: false, billPaid: false })` equals `{ done: false, afterMinutes: 1440 }`, and so does the same call with `hasCjOrder: true, billRead: true`.

In `tests/fulfil-run.test.ts`, beside the existing tests of `recheckUnsettledSupplierOrders` and with their fakes: `a held order whose CJ order the trail shows deleted is stopped without a "supplier order exists" alert`.

- [ ] **Step 2: Run them**

Run: `npx vitest run tests/order-cancel.test.ts tests/order-webhook-routes.test.ts tests/order-money-run.test.ts tests/fulfil-run.test.ts`
Expected: the new tests FAIL (the cancel notice writes `cancelled`; the money read answers 360; the alerts are raised).

- [ ] **Step 3: Change the functions** to the interfaces above.

- [ ] **Step 4: Nothing to build for affiliate commission** (spec 7.8 step 10). A cancelled order already earns none, and `tests/affiliate-attribution.test.ts:93-106` already asserts both that the stored row is not eligible and that its commission is 0. Confirm that test still passes in the next step.

- [ ] **Step 5: Run them, then everything**

Run: `npx vitest run tests/order-cancel.test.ts tests/order-webhook-routes.test.ts tests/order-money-run.test.ts tests/fulfil-run.test.ts tests/affiliate-attribution.test.ts`, then `npm test`, `npm run typecheck`, `npm run lint`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/order-cancel.ts src/order-money-run.ts src/fulfil-run.ts tests/order-cancel.test.ts tests/order-webhook-routes.test.ts tests/order-money-run.test.ts tests/fulfil-run.test.ts
git commit -m "feat(orders): Shopify's own cancel and refund notices stand aside for an order PawScout is declining"
git push
```

### Task 7: The button, the combined button, and the 15 minute run finishing the job

**Files:**
- Modify: `src/order-actions.ts` (the table gains two actions)
- Modify: `src/tenant-store.ts` (one read: `hasDeclinedOrder`)
- Modify: `src/shopify-scopes.ts` (one constant)
- Modify: `src/index.ts` (`/api/order-action`)
- Modify: `src/fulfil-run.ts:1388-1431` (`runOrderPipelineForShop`), and the four owner emails at `:784`, `:813`, `:818`, `:823`
- Modify: `src/console/page.ts:997-1000` (`orderStatusLabel`), `:1025-1030` (`orderInvoiceActions`), `:1069-1092` (`ARM_TEXT`, `orderAction`); `src/console/glance-js.ts:41` (`GL_ORDER_STATUS`)
- Modify: `docs/RUNBOOK-ORDERS.md` (lines 326, 353, 354, 543, 798: where it quotes those emails)
- Test: `tests/order-actions.test.ts`, `tests/order-action-route.test.ts`, `tests/order-claim.test.ts`, `tests/console.test.ts`, `tests/fulfil-run.test.ts`

**Interfaces:**
- Consumes: `pressDecline`, `resumeDeclines`, `STOP_CJ_UNPAID`, `STOP_CJ_LIVE` (Task 5); `probeGrantedScopes`, `missingScopes` (`src/shopify-scopes.ts`); `adminForShop` (`src/inbox/invoice-routes.ts`).
- Produces: `export const ORDER_CANCEL_SCOPES = ['write_orders'] as const;` in `src/shopify-scopes.ts`.
- Produces: `export const CANCEL_SCOPE_MISSING_TEXT = 'PawScout does not have Shopify\'s permission to cancel orders yet (write_orders). Add it to the app in Shopify\'s developer dashboard, then click Update in the shop. Nothing was changed.';` in `src/order-actions.ts`.
- Changed: the table of Task 2. `queued`, `held` and `error` each gain `cancel-refund`, last in their list, UNLESS a hold reason is exactly `refunded`, `on-hold` or `already-fulfilled`. A `held` row whose reasons hold exactly `STOP_CJ_UNPAID`, and that is not marked paid, also gains `cj-delete-cancel-refund`, placed before `cancel-refund`, but only when `facts.cancelProven` is true (my call 16).
- Changed: `allowedOrderActions(o, facts: { cjGone: boolean; cancelProven?: boolean })`. An absent `cancelProven` is false, so Task 2's callers and tests compile unchanged.
- Produces: `TenantStore.hasDeclinedOrder(): Promise<boolean>`: true when this shop has at least one order whose status is `declined`. The route and `/api/orders` (once per list) pass it as `cancelProven`.
- Changed: `POST /api/order-action` with `cancel-refund` or `cj-delete-cancel-refund` answers `{ ok: true, state: 'declined' | 'waiting' | 'stopped', text, status }` (200), or a refusal `{ ok: false, error }`.

- [ ] **Step 1: Write the failing table tests** in `tests/order-actions.test.ts`:

```ts
it('offers Cancel and refund on an order PawScout still holds, except one already dealt with in Shopify', () => {
  expect(acts(row('queued'))).toEqual(['hold', 'stop', 'cancel-refund']);
  expect(acts(row('held', { hold_reasons: '["high-risk"]' }))).toEqual(['release', 'stop', 'cancel-refund']);
  expect(acts(row('error', { hold_reasons: '["stockout: size M"]' }))).toEqual(['release', 'stop', 'cancel-refund']);
  expect(acts(row('held', { cj_order_id: 'SD1' }), true)).toEqual(['stop', 'cancel-refund']);
  for (const r of ['refunded', 'on-hold', 'already-fulfilled']) {
    expect(acts(row('held', { hold_reasons: JSON.stringify(['incomplete-address', r]) }))).toEqual(['release', 'stop']);
  }
  expect(acts(row('held', { hold_reasons: 'not json' }))).toEqual(['release', 'stop', 'cancel-refund']);
  for (const s of ['awaiting-payment', 'submitted', 'fulfilled', 'cancelled', 'declining', 'declined'] as const) {
    expect(acts(row(s, { cj_order_id: 'SD1' }))).not.toContain('cancel-refund');
  }
});

it('offers the combined button only where a cancel was stopped by an unpaid CJ order, and only once a cancel and refund has worked on this shop', () => {
  const proven = (o: ReturnType<typeof row>) => allowedOrderActions(o, { cjGone: false, cancelProven: true });
  const stopped = row('held', { hold_reasons: JSON.stringify([STOP_CJ_UNPAID]) });
  expect(proven(stopped)).toEqual(['release', 'stop', 'cj-delete-cancel-refund', 'cancel-refund']);
  expect(acts(stopped)).toEqual(['release', 'stop', 'cancel-refund']);   // no cancel and refund has worked here yet
  expect(proven(row('held', { hold_reasons: JSON.stringify([STOP_CJ_LIVE]) }))).toEqual(['release', 'stop', 'cancel-refund']);
  expect(proven(row('held', { hold_reasons: JSON.stringify([STOP_CJ_UNPAID]), owner_paid_at: '2026-12-01T00:00:00.000Z' }))).toEqual(['release', 'stop', 'cancel-refund']);
});
```

And in `tests/order-claim.test.ts`, with its own `seed`: `hasDeclinedOrder is true only once an order of this shop is declined` (false with a `held` and a `declining` order; true after one is ended as `declined`; still false for another shop's store).

Update the Task 2 test `gives each state the buttons the table names` for the states that gain `cancel-refund`.

- [ ] **Step 2: Write the failing route tests** in `tests/order-action-route.test.ts`. The route builds its own Shopify and CJ clients, so these cover what it refuses before any network call; the ending itself is proven in Task 5. In the Task 2 test `refuses a button the order's state does not allow`, drop the two `held` cancel-and-refund pairs, which are now allowed, and add:

```ts
it('refuses Cancel and refund where the table does not allow it, and marks nothing', async () => {
  for (const status of ['awaiting-payment', 'submitted', 'fulfilled', 'cancelled', 'declining', 'declined'] as const) {
    await seed(`CR-${status}`, status);
    const r = await post('/api/order-action', { id: `CR-${status}`, action: 'cancel-refund' });
    expect([r.status, r.json]).toEqual([409, { ok: false, error: NOT_ALLOWED_TEXT }]);
    expect((await store.getOrder(`CR-${status}`))!.status).toBe(status);
  }
});

it('refuses the combined button until a cancel and refund has worked on this shop', async () => {
  await seed('CB1', 'held', [STOP_CJ_UNPAID]);   // this file's seed gains an optional list of hold reasons
  const r = await post('/api/order-action', { id: 'CB1', action: 'cj-delete-cancel-refund' });
  expect([r.status, r.json]).toEqual([409, { ok: false, error: NOT_ALLOWED_TEXT }]);
  expect(await store.listOrderEvents('CB1')).toEqual([]);
});

it('refuses before marking anything when Shopify cannot be reached', async () => {
  await seed('CR1', 'held');   // the test tenant's token ('tok' under the key 'd') is not one the vault can open
  const r = await post('/api/order-action', { id: 'CR1', action: 'cancel-refund' });
  expect([r.status, r.json]).toEqual([409, { ok: false, error: 'Shopify connection unavailable' }]);
  expect((await store.getOrder('CR1'))!.status).toBe('held');
  expect(await store.listOrderEvents('CR1')).toEqual([]);
});
```

- [ ] **Step 3: Run both files**

Run: `npx vitest run tests/order-actions.test.ts tests/order-action-route.test.ts`
Expected: the new tests FAIL.

- [ ] **Step 4: Change `src/order-actions.ts`, `src/tenant-store.ts` and `src/shopify-scopes.ts`** to the interfaces above, and pass `cancelProven: await store.hasDeclinedOrder()` where `/api/orders` builds each order's buttons (read once per list).

- [ ] **Step 5: Add the two actions to `/api/order-action`.** They fall under the table check of Task 2, which now also passes `cancelProven`. Then, in this order, and refusing before anything is marked:
  1. `adminForShop(c.env, store)` in a `try`: null or a throw answers 409 `Shopify connection unavailable`.
  2. `probeGrantedScopes(admin)`: not ok answers 502 `Shopify could not be asked which permissions PawScout holds (<error>). Nothing was changed. Try again.`; `missingScopes(granted, ORDER_CANCEL_SCOPES)` not empty answers 409 `CANCEL_SCOPE_MISSING_TEXT`.
  3. No CJ credential answers 409 `CJ not connected`; otherwise build the CJ client as the `cj-delete` branch does. Then `store.getConfig()`: null answers 404 `Tenant not found`.
  4. `pressDecline(deps, order, action)`: `{ refused: 'busy' }` answers 409 `BUSY_TEXT`, `{ refused: 'gone' }` answers 409 `MOVED_ON_TEXT`; anything else answers 200 `{ ok: true, state, text, status }` with the row's status read after it.
  `deps` is `{ store, admin, cj, send: (subject, text) => alertOwner(c.env, cfg, subject, text), shop: s }`, with the `cfg` read in step 3. The order is taken (inside `pressDecline`) before anything is asked of CJ or deleted there.

- [ ] **Step 6: Let the 15 minute run finish a cancel the owner started.** In `runOrderPipelineForShop` (`src/fulfil-run.ts:1388-1431`), build the CJ client before the supplier-credential guard instead of after it (`const cj = (await store.getSupplierCredential('cj')) ? new CjClient(...) : null;`), and straight after the `recheckUnsettledSupplierOrders` block add one more guarded block:

```ts
// A cancel and refund the owner started is finished here (order flow part 1b).
// It runs whatever fulfil.mode says, because it is the owner's own instruction,
// and with or without a CJ credential: without one it waits, and gives up after an hour.
try {
  const d = await resumeDeclines({ store, admin, cj, send: alert, shop });
  if (d.checked) console.log(`cancel and refund for ${shop}: checked=${d.checked} declined=${d.declined} stopped=${d.stopped} waiting=${d.waiting}`);
} catch (e) {
  console.warn(`cancel and refund resume failed for ${shop}: ${e instanceof Error ? e.message : String(e)}`);
}
```

The guard that follows becomes `if (!cj) return null;`. Nothing else in the function moves, and `processDueOrders` is not touched.

- [ ] **Step 7: Name the button in the owner emails that say "cancel".** Four emails in `src/fulfil-run.ts` tell the owner to cancel an order in the console. With two buttons on the row, "cancel" must mean the one that refunds. At line 784 `release or cancel the order in the console` becomes `press Release in the console, or Cancel and refund`; at lines 813, 818 and 823 the ending `, or cancel it.` becomes `, or press Cancel and refund.`. Change the tests in `tests/fulfil-run.test.ts` that pin those texts with them, and the runbook lines that quote them (326, 353, 354, 543, 798).

- [ ] **Step 8: Change the console.** `ARM_TEXT` gains:

```
'cancel-refund':'Cancel this order in Shopify and refund the customer in full? PawScout asks CJ first and does nothing if CJ holds an order for it. Shopify emails the customer its own cancellation notice. This cannot be undone. Click Cancel and refund again within 8s to confirm.',
'cj-delete-cancel-refund':'Delete this order at CJ for good, then cancel it in Shopify and refund the customer in full? Nothing is refunded unless CJ, read back, shows its order gone. This cannot be undone. Click Delete at CJ, cancel and refund again within 8s to confirm.'
```

In `orderAction`, the existing line `if(action==='cj-delete'){ await loadOrders(); ...` stays exactly as it is and stays before `if(!r.ok)` (`tests/console.test.ts:160-162` pins both). Straight after it, a second branch for the two new actions reloads the list first and then shows the server's own words: `r.text` when `r.ok` (in the `ok` colour only when `r.state==='declined'`), else `'Failed: '+(r.error||'unknown error')`. `orderStatusLabel` answers `being cancelled and refunded` for `declining` and `declined: cancelled and refunded in full` for `declined`. `orderInvoiceActions` treats `declining` and `declined` as it treats `cancelled` (no Invoice button unless an invoice already exists). `GL_ORDER_STATUS` in `src/console/glance-js.ts:41` gains `declining:'being cancelled and refunded'` and `declined:'declined'`.

- [ ] **Step 9: Add the console tests** in `tests/console.test.ts`, beside the ones Task 2 changed:

```ts
expect(statusLabel({ id: 'D1', status: 'declining' })).toBe('being cancelled and refunded');
expect(statusLabel({ id: 'D2', status: 'declined' })).toBe('declined: cancelled and refunded in full');
for (const a of ['cancel-refund', 'cj-delete-cancel-refund']) expect(scripts).toContain("'" + a + "':'");
expect(scripts).toContain('PawScout asks CJ first and does nothing if CJ holds an order for it.');
expect(scripts).toContain("r.state==='declined'");
expect(scripts).toContain("o.status==='declining'");
```

- [ ] **Step 10: Run everything**

Run: `npx vitest run tests/order-actions.test.ts tests/order-action-route.test.ts tests/order-claim.test.ts tests/console.test.ts tests/fulfil-run.test.ts`, then `npm test`, `npm run typecheck`, `npm run lint`
Expected: PASS.

- [ ] **Step 11: Commit**

```bash
git add src/order-actions.ts src/tenant-store.ts src/shopify-scopes.ts src/index.ts src/fulfil-run.ts src/console/page.ts src/console/glance-js.ts docs/RUNBOOK-ORDERS.md tests/order-actions.test.ts tests/order-action-route.test.ts tests/order-claim.test.ts tests/console.test.ts tests/fulfil-run.test.ts
git commit -m "feat(orders): Cancel and refund, pressed by the owner and finished by the order run"
git push
```

### Task 8: The inbox never says "being prepared" about a cancelled order

Today the order-status reply reads the fulfilment status only, so an order cancelled before dispatch is "being prepared" (F14). This is fixed for every cancelled order, whoever cancelled it.

**Files:**
- Modify: `src/shopify-orders.ts:5-49` (`CustomerOrder`, the query)
- Modify: `src/inbox/agents/order-status.ts:45-120` (`ground`, `deterministicAppendix`)
- Test: `tests/agents/order-status-agent.test.ts`, `tests/shopify-orders.test.ts`

**Interfaces:**
- Changed: `CustomerOrder` gains `cancelledAt: string | null`, read from `cancelledAt` on the order node of `ORDERS_BY_CUSTOMER`. Every existing fixture that builds a `CustomerOrder` gains `cancelledAt: null` (the type check names each one; `tests/agents/order-status-agent.test.ts` holds most of them).
- Changed: `ground`, straight after the guarded row lookup it already makes for the stock-out overlay (`row`, null when the store cannot answer) and before the stock-out branch, in this order:
  1. The row is `declining`, or is `held` with a reason starting `cancel-refund-stopped`: `{ confident: true, quotesFigure: false, holdReason: 'order_being_cancelled', facts, data: { ...order, withTeam: true } }`. Facts: `Order <name> is with the team, who are dealing with it now. Do NOT say it is being prepared or dispatched, do NOT give a dispatch or delivery estimate, and do NOT say it has been cancelled or refunded. Say the team is looking at the order and will be in touch by email. Never mention pricing, profit or a supplier.`
  2. Shopify shows the order cancelled (`order.cancelledAt`): `{ confident: true, quotesFigure: true, facts, data: { ...order, cancelled: { on, refunded, declined } } }`, plus `holdReason: 'refund_not_confirmed'` whenever `refunded` is false. `on` is the cancel day as `18 December` (the file's `dayMonth`). `refunded` is true only when `order.financialStatus === 'REFUNDED'`. `declined` is true only when the row's status is `declined`. Facts: `Order <name> was cancelled on <on>` + (`refunded` ? ` and refunded in full` : ``) + (`declined` ? `, because the shop could not fulfil it` : ``) + `. Do NOT say it is being prepared or dispatched and do NOT give a delivery estimate.` + (`refunded` ? `` : ` Do NOT say whether it was refunded.`) + ` Never mention pricing, profit or a supplier.`
- Changed: `deterministicAppendix`: `withTeam` gives `Order <name>: our team is looking at this order and will be in touch by email.`; `cancelled` gives `Order <name>: cancelled on <on>` + (`refunded` ? `, refunded in full` : ``) + `.`. Neither prints a tracking number.

- [ ] **Step 1: Write the failing tests** in `tests/agents/order-status-agent.test.ts`, in that file's own style: `vi.spyOn(orders, 'recentOrdersForEmail').mockResolvedValue([...])` for what Shopify shows, and its `withStore(stockoutStore(row), latest)` helpers (lines 92 and 93) for PawScout's own row. Five tests, each asserting `facts`, `holdReason` and the appendix exactly as built above:

| Test name | Given | Key assertions |
|---|---|---|
| `a cancelled order is never "being prepared"` | Shopify: `cancelledAt: '2026-12-18T10:00:05Z'`, `UNFULFILLED`, `REFUNDED`; no PawScout row | facts start `Order #2001 was cancelled on 18 December and refunded in full.` and do not contain `being prepared`; appendix `Order #2001: cancelled on 18 December, refunded in full.`; no `holdReason` |
| `an order PawScout declined says the shop could not fulfil it` | the same, and a row with status `declined` | facts contain `, because the shop could not fulfil it.` |
| `a cancelled order Shopify does not show as refunded says nothing about a refund and waits for the owner` | `cancelledAt` set, financial status `PAID`; no PawScout row | facts contain `Do NOT say whether it was refunded.` and not `refunded in full`; appendix `Order #2001: cancelled on 18 December.`; `holdReason` is `refund_not_confirmed` |
| `while an order is being cancelled the draft waits for the owner and states nothing about it` | Shopify: not cancelled, `UNFULFILLED`; a row with status `declining` | `holdReason` is `order_being_cancelled`; facts contain `do NOT say it has been cancelled or refunded`; appendix `Order #2001: our team is looking at this order and will be in touch by email.` |
| `a cancel stopped for the owner holds the draft the same way` | a row `held` with reasons `['cancel-refund-stopped: CJ holds an unpaid order']` | `holdReason` is `order_being_cancelled` |

And in `tests/shopify-orders.test.ts`: an order node with `cancelledAt: '2026-12-18T10:00:05Z'` reads back with that value, one without reads `null`, and `ORDERS_BY_CUSTOMER` contains `cancelledAt` (export the constant if the test cannot reach it).

- [ ] **Step 2: Run them**

Run: `npx vitest run tests/agents/order-status-agent.test.ts tests/shopify-orders.test.ts`
Expected: the new tests FAIL (the reply says `being prepared`).

- [ ] **Step 3: Change the two files** to the interfaces above. The stock-out branch and everything after it are untouched.

- [ ] **Step 4: Run them, then everything**

Run: `npx vitest run tests/agents/order-status-agent.test.ts tests/shopify-orders.test.ts`, then `npm test`, `npm run typecheck`, `npm run lint`
Expected: PASS.

- [ ] **Step 5: Commit** (add every test file the type check made you touch for `cancelledAt: null`)

```bash
git add src/shopify-orders.ts src/inbox/agents/order-status.ts tests/agents/order-status-agent.test.ts tests/shopify-orders.test.ts
git commit -m "fix(inbox): a cancelled order is never being prepared, and a draft waits while one is being cancelled"
git push
```

### Task 9: The permission is visible, and the documents say what the owner sees

**Files:**
- Modify: `src/system-states.ts:104-140` and `:240-242` (one new state)
- Modify: `wrangler.toml:98`, `shopify.app.toml:26` (add `write_orders` to each list; production only, staging keeps `read_products`)
- Modify: `docs/STATES.md`, `docs/RUNBOOK-ORDERS.md`, `docs/decisions/0002-money-loop.md`
- Test: `tests/system-states.test.ts`

**Interfaces:**
- Produces: one more state in the group that holds `conn.shopify.redirects`: `{ key: 'conn.shopify.orderCancel', label: 'Cancel and refund permission', value: 'Granted' | 'MISSING' | 'Not probed' | 'Probe failed', on: true | false | null, detail, source: 'Admin API currentAppInstallation.accessScopes' }`. It reuses the probe the function already makes: `missingScopes(probe.granted, ORDER_CANCEL_SCOPES)`. `MISSING` carries the detail `write_orders is not granted: Cancel and refund answers that it has no permission. Add it in the app's Versions page, then click Update in the shop.` A failed probe is `Probe failed`, never `MISSING`.

- [ ] **Step 1: Write the failing test** in `tests/system-states.test.ts`, beside `never reports a probe failure as "no scopes granted"`: with no usable token the new state's value is `Not probed` and `on` is `null`. The existing test `every registry key is documented in docs/STATES.md` then fails until the document names the key.

- [ ] **Step 2: Run it**

Run: `npx vitest run tests/system-states.test.ts`
Expected: FAIL.

- [ ] **Step 3: Add the state, the two config entries, and the `docs/STATES.md` changes**: a row for the key `conn.shopify.orderCancel` (where it lives: Shopify's live grant, checked in Settings, System states); in the `orders.status` row (line 87), drop the "nothing writes either yet" note Task 1 added; in the `orders.hold_reasons` row (line 89), add the five `cancel-refund-stopped: ...` reasons and `refund-not-confirmed`; in the `order_events` row (line 90), name the seven `decline-` kinds.

- [ ] **Step 4: Write the runbook** (`docs/RUNBOOK-ORDERS.md`):
  - "Order statuses" gains `declining` (PawScout is cancelling and refunding it; nothing to press; it ends within two hours at most, as declined, held with a reason, or cancelled with `refund-not-confirmed`) and `declined` (cancelled in Shopify and refunded in full, confirmed by reading Shopify back; nothing to do).
  - A new section, "Cancel and refund", after "Order statuses": what the button does, step by step, in the owner's words; that CJ is always asked first, and that an answer PawScout cannot read means it waits; the combined button, that it appears only once one cancel and refund has ended as declined on this shop, and that PawScout deletes at CJ only at the press; that an order which stays "being cancelled" for more than two hours means something is wrong, and is then settled in the Shopify admin; that Shopify sends the customer its own email; that PawScout does not put the stock back through Shopify and the units return with the next nightly stock sync; that the button is offered on a queued, held or error order and not on one waiting for payment, sent, fulfilled or already dealt with in Shopify; that an order whose CJ order is deleted has no Release; what to do for each answer the console can give (the table of Task 5); that every cancel and refund is the owner's own press.
  - "Hold reasons" gains the five `cancel-refund-stopped: ...` reasons, `refund-not-confirmed`, and what to do for each.
  - "Reading an order's timeline" gains the seven `decline-` lines.
  - "Alerts you might receive" gains the four subjects of Task 5.
  - "What PawScout does not do" no longer says PawScout cannot cancel or refund; it says PawScout never cancels or refunds by itself.
- [ ] **Step 5: Write the decision record entry** in `docs/decisions/0002-money-loop.md`, under "Evidence from the supervised runs", headed with the date of the commit: what CJ answers for an order it does not hold (fact 1, with its one read) and why an empty answer is not "none" (fact 2); that one write on the order row comes before the single send, and PawScout never sends a second time; that only Shopify's read-back makes an order declined; that the cancel does not restock; calls 1 to 17 of this plan as they stand once the owner has answered them.

- [ ] **Step 6: Run everything**

Run: `npm test`, `npm run typecheck`, `npm run lint`
Expected: PASS.

- [ ] **Step 7: Commit, push, open pull request 2**

```bash
git add src/system-states.ts wrangler.toml shopify.app.toml docs/STATES.md docs/RUNBOOK-ORDERS.md docs/decisions/0002-money-loop.md tests/system-states.test.ts
git commit -m "docs(orders): Cancel and refund in the runbook, the states register and the decision record"
git push
```

The pull request's description lists what was reviewed, the known limits below, and that nothing in it acts by itself.

---

# Going live

### Task 10: The deploys and the permission (each on the owner's own go)

Nothing in this task is done without the owner saying so for that step.

- [ ] **Step 1: Pull request 1.** CI green, the owner's go, `gh pr merge <n> --merge`, `npm run deploy -- --env staging`, then `npm run deploy -- --env production` on the owner's go. It carries migration `0052`, so the guarded production deploy rehearses the migration first: keep it off minutes 0, 15, 30, 45 and 04:17 UTC. Then read `/healthz`, and through the console confirm the Orders list still loads and an order row shows its buttons. Between this deploy and the next, four owner emails still say "or cancel it" while the button reads "Stop in PawScout only"; Task 7 rewords them.
- [ ] **Step 2: Pull request 2.** The same path. It can go live before the permission exists: until then Cancel and refund answers `CANCEL_SCOPE_MISSING_TEXT` and changes nothing.
- [ ] **Step 3: The permission.** The owner's own steps: in Shopify's developer dashboard, the app's **Versions** page, **Create version**, **Select scopes**, tick `write_orders`, **Done** (Escape does not close the picker), **Release** with a name and a message; then, in the shop's admin, click **Update** on "PawScout needs access to". Then read Settings, System states: "Cancel and refund permission" must say `Granted`. That proves the grant, not yet that the worker's token can use it: only the first cancel proves that (see `src/shopify-scopes.ts:70-86`). If the token cannot, the press answers "Shopify refused the cancel" at once and changes nothing in Shopify. For that reason the combined button, which deletes at CJ before it cancels, is not offered on any order until one cancel and refund has ended as declined (my call 16): in practice, until the rehearsal of Task 11 has passed.
- [ ] **Rolling back.** Before pull request 2 is rolled back, check that no order is `declining` (`SELECT shopify_order_id FROM orders WHERE status = 'declining'`); let the run finish one that is, or settle it in the Shopify admin. The version before does not know the two new statuses: it leaves such an order alone, but its buttons would accept a release on it.

### Task 11: The rehearsal order (only on the owner's go; it costs about one card fee)

Spec section 8: part 1b is proven on one real order the owner places and then presses Cancel and refund on, and the profit check of part 1c does not start acting before this has worked once on the live shop.

- [ ] **Step 1:** The owner places one real order for one cheap in-stock item, paid with a real card (not a 100 percent discount: a real refund must be seen).
- [ ] **Step 2:** Within its first hour the order is `queued`. The owner presses **Cancel and refund**, twice.
- [ ] **Step 3:** Read, and write down exactly what each showed:
  - the console's answer (expected: the "is cancelled and ... refunded in full" sentence; "was sent ... not confirmed yet" is also a pass if the next run confirms it);
  - the order's timeline (expected, in order: `decline-started`, `operator-action`, `decline-cj-clear` `none`, `decline-cancel-sent`, `owner-alert-due`, `decline-confirmed`, `owner-alerted`, then `cancel-received` `was declining` or `was declined` and `refund-received`, with no hold and no alert after them);
  - the order row (status `declined`);
  - the order in Shopify (cancelled, refunded, the staff note on it);
  - the customer's inbox (Shopify's cancellation email) and the owner's (PawScout's confirmation);
  - the money line a day later: whether Shopify still records the card fee after the refund (this settles the open point of spec section 12);
  - the item's stock in Shopify before the cancel, after it, and after the next nightly sync.
- [ ] **Step 4:** If anything differs: nothing is retried by hand through PawScout. The order is cancelled and refunded in the Shopify admin, the difference is written down, and it becomes a fix with its own pull request before part 1c is planned.
- [ ] **Step 5:** Add a block "What the rehearsal of part 1b showed" to the end of spec section 12 and a dated entry to the decision record, as one small docs pull request, merged on the owner's go.

## Known limits of this part

- The combined button and every stop for a CJ order are proven by tests only: the rehearsal order never reaches CJ. Delete at CJ itself was proven live on 2026-10-09.
- Until one cancel and refund has ended as declined, the combined button is not offered (my call 16). An order stopped for an unpaid CJ order before then is cleared by cancelling that order inside CJ and pressing Cancel and refund again.
- Only the 15 minute run finishes or gives up a cancel the press could not finish. If that run cannot open the shop's Shopify token, or the ending fails every time for one order, the order stays "being cancelled" with no button and no email. It is found with `SELECT shopify_order_id, decline_started_at FROM orders WHERE status = 'declining'` and settled in the Shopify admin.
- That a call Shopify turned away as too busy (HTTP 429, or a throttle error) was not run is Shopify's documented behaviour, not a live read. Those are the only answers after which the cancel is sent again within one press.
- A second press after a stop can send a second cancel while the first is still unanswered at Shopify. The press reads Shopify first, and Shopify's documentation says an order already cancelled cannot be cancelled again; what Shopify does with two cancels in flight is not known.
- If the worker stops after the owner's email was recorded as due and before the order was ended, the retry sweep sends that email in its own short wording while the order still reads "being cancelled", and the next run ends the order. If Shopify changed in between, the owner can get two emails, each true when it was sent.
- A caller whose claim lapsed can still add a `decline-waiting` or `decline-cj-clear` line to the trail. It can never change the status, send the cancel, delete at CJ or email.
- One read is the whole evidence for CJ's "order not found" answer. If CJ words it differently one day, a cancel waits and then stops after an hour with "no answer": the safe side.
- Which Shopify answers mean "refused, the cancel did not run" is from Shopify's documented error shape, not from a live read. A refusal is read back before it is believed, and a cancel is never sent twice, so a wrong guess costs a retry by the owner, not a second refund.
- If Shopify completes PawScout's cancel later than an hour after it was sent, the order ends as "cancelled in Shopify" and not as Declined. The owner has by then been emailed to look at it.
- An order waiting for payment at CJ, or already sent, has no Cancel and refund button (spec 7.16). It is cancelled in the Shopify admin as today, and Delete at CJ is then offered.
- An order held because Shopify shows it partly refunded has no Cancel and refund button (spec 7.9). The rest is refunded in the Shopify admin.
- An order whose CJ order was deleted cannot be released (my call 2). It can be cancelled and refunded, or stopped in PawScout only.
- If the order run dies while it holds an order, that order reads as busy for up to ten minutes.
- If Shopify's own cancel notice for an order arrives while PawScout is cancelling it (the instant of a press, or up to an hour while CJ does not answer), the notice is recorded but its status write is ignored. Nothing wrong is sent. When the ending gets as far as reading Shopify, it finds the order already cancelled and records that. When it stops at CJ first (CJ holds an order), the row is `held` with that reason although Shopify shows the order cancelled, and the usual "do NOT pay" email is not sent; the stop the owner is shown, or emailed, already tells them to remove the CJ order. The 15 minute re-check then records the cancel for a row with a recorded CJ order id; a row without one stays `held` until the next press, which records it. (Corrected after the review of pull request 2.)
- After a claim the run let lapse (a run stalled for more than ten minutes), its owner email can say an order "was cancelled" when it is being cancelled and refunded.
- A `declining` order is not counted on the Glance page's pipeline line. It is on the Orders list with its status.
- The cancelled units come back on sale with the next nightly stock sync, not at once.
- A failed owner email is retried with the sweep's own short wording, not the first wording (F27, part 1c).
- The declined order's money line can still show a profit "on CJ's quote" (spec section 15, part 1c).
- Until part 1c there is no reminder email for an order that sits held after a stopped cancel: the stop itself is said once, at the press or by email.

## What the independent review changed (2026-12-18)

A reader who had not seen the draft's reasoning checked it against the design and the code. Every finding was then checked in the code before it was acted on.

Three would have been serious:
- **A CJ answer PawScout cannot read was treated as "CJ holds no order"** (fact 2). A refund could have gone out while CJ held a live order. Now only CJ's explicit "order not found" counts as none (Task 3, my call 11).
- **The cancel could reach Shopify more than once** (fact 5): the shared caller re-sends on a server error, and two callers could both have sent. Now it is a single attempt, behind one write on the order row that only one caller can win, and a caller that lost the order can write nothing (Tasks 1, 4, 5).
- **A worker stopping between ending the order and sending the email left the owner untold.** Now the email is recorded as due first (Task 5).

Others it found and this plan now carries: the one-hour rules were measured against trail times a test could not control, so the times moved onto the order row; the combined button deleted at CJ before the order was taken or Shopify was read; an order whose check keeps failing would have read as busy most of the time; a refusal by Shopify looked like a lost answer; an order somebody else cancelled would have been called Declined; the inbox could promise a refund that was not due; the states register, more runbook lines and four owner emails needed the new names; several test steps named helpers that do not exist.

**A second, narrower pass by the same reader on the rewritten plan** found the three serious points closed, no test assertion that contradicts the plan's own rules, and no existing caller or test broken by the new guards. It also found, and this plan now carries:
- **A stalled order run could still create or pay at CJ while a press cancels and refunds the same order.** The run's ten minute claim was only a time: once it lapsed a press could take the order, and the run, waking up, never looked at PawScout's own row again before spending. Now a claim is a value the run must prove again straight before it creates and straight before it pays (Task 1 step 5, my call 17). This is the one change in this plan to the existing order run's behaviour.
- **A cancel Shopify was too busy to take would have ended the owner's instruction.** Now those answers are retried as today, and only an answer that leaves it unknown whether the cancel ran is never followed by a second send (Task 4).
- **Letting go of an order could break the run or clear another run's claim.** Now the release names the claim it gives up, never throws, and runs in a `finally` (Task 1).
- Smaller: the claim is renewed before the delete at CJ and before the ending's email; the start of a cancel and its trail line are written together; the combined button waits until a cancel and refund has worked once (my call 16); three console sentences were made true in every case.

Handled differently from what the reader proposed, with the reason:
- **Making the two webhook handlers' own status writes conditional.** The guard went into the store's one unconditional write instead (Task 1), which closes the same gap without rewriting three existing race tests.
- **Recognising PawScout's own cancel when it lands after the one-hour limit.** Not built. The order then ends as "cancelled in Shopify", which is true, and the owner has already been told to look. Listed under known limits.

## What the review of pull request 1 changed (2026-12-19)

A fresh reader reviewed the first branch (Tasks 1 and 2) before its pull request was opened. It found nothing critical. Each point below was checked in the code first, then fixed with a test that failed before the fix.

- **The message after one click.** Release, Hold and Stop in PawScout only take a second click. When the eight seconds passed without one, the page said "Cancelled.", which under a button that used to be called Cancel read as "the order was cancelled". It now says "Not confirmed. Nothing was changed."
- **The Help page** still named the old buttons. It now names Release, Hold and Stop in PawScout only, and says that Stop changes nothing in Shopify.
- **One silent case in the order run** (Task 1, step 5.3), only when PawScout pays CJ orders itself. A run that created the CJ order in that very turn, and then found at the pay position that it had lost the order, left a new unpaid CJ order that no email mentioned. It still pays nothing and writes nothing to the order, but the owner is now emailed: "Order <name> was taken over while its supplier order was being created", naming the CJ order. A run that only could not prove its claim (the database refused the write) sends nothing, and the next run goes on.
- **Two tests added:** the real route against the real store for an order whose CJ order is known gone (no Release, my call 2), and the refused proof just described.
- **The runbook's three refusal messages** now say what the code does: "has moved on" is the rare one, and "not available" is what a stale list gives.

Left as they are, and listed for the owner with the pull request: a console tab left open across the deploy answers "Bad request" with no hint to reload; a refused press does not reload the list by itself; Stop's confirming text does not mention a CJ order the row already carries; a claim whose write landed but whose answer was lost keeps an order busy for ten minutes.

## What the review of pull request 2 changed (2026-12-19)

A fresh reader reviewed the second branch (Tasks 3 to 9) before its pull request was opened. It found nothing critical: no way to send two cancels for one press, to refund while CJ showed a live order, or to call an order declined without Shopify showing it; and each of the five Review Focus conditions holds in the code and in its test. Each point below was fixed with a test that failed before the fix.

- **The customer is no longer told why** (Task 8). This plan had the inbox say "because the shop could not fulfil it" about every declined order. The only way to declined in this part is the owner's press, for any reason, so that sentence was a guess in a customer reply. The reply now says the order was cancelled, and refunded in full when Shopify shows it, and gives no reason.
- **After the combined press has deleted at CJ, every answer and email says so** (Task 5). A cancel that then failed (Shopify unreadable, a refusal, a state PawScout will not cancel, the give-up after an hour) was reported as "nothing was cancelled or refunded", and a cancel the 15 minute run finished later said only that CJ shows the order as `TRASH`. Each now ends with "The unpaid order at CJ, <id>, was deleted at your press and stays deleted." An order CJ already showed gone when PawScout came to delete it is recorded as `gone`, not as deleted by PawScout.
- **The email an hour after the cancel was sent says only what was read** (Task 5). It said "Nothing shows as refunded" also when Shopify could not be read at all. It now says either that Shopify does not show the order cancelled (and whether it shows anything refunded), or that Shopify could not be read and PawScout does not know.
- **Seven runbook sentences** were made to say what the code does: when the same cancel is tried again (only after "too busy"), when CJ is asked a second time, which waits a press can show, which stops hold an Inbox draft, which earlier reasons are replaced, when a waiting line is repeated, and which buttons write the three supplier-order lines. One paragraph was added: "If the delete at CJ worked and the cancel did not".

Left as they are, and listed for the owner with the pull request: the combined button is switched on by any order that reached declined, also one the owner finished by hand in Shopify after PawScout's cancel went unanswered; a refusal is believed when the read after it fails; a wait caused by an alert that could not be recorded uses the "not confirmed yet" sentence; "may be paid" is said of a CJ order in status `UNPAID`; three answers promise an email without checking that an alert address is set; an Inbox reply falls back to the ordinary status when PawScout cannot read its own order row; a failed read of the CJ credential skips the finishing step for that run; a foreign-currency order may never read as refunded in full if Shopify's shop-currency amounts differ by a rounding; and the tests the reviewer listed as missing.
