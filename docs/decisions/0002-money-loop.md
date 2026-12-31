# 0002: The money loop, part 1 (close the holes)

## Status

Accepted, 2026-09-19.

## Context

Measured first-hand on 2026-09-19 (design doc, section 2 and 3): the order to
supplier loop was 639 lines across `src/fulfil.ts`, `src/fulfil-run.ts` and
`src/shopify-orders.ts`, and it had six gaps.

- An order cancelled or refunded during its 60 minute grace window was still
  bought, because the only check before spending read Shopify's fraud
  recommendation and nothing else.
- A cancellation that arrived after the supplier order already existed
  reached nobody, which matters most under the owner's chosen path for the
  first real order: option A, where the owner pays the supplier by hand, so
  a missed cancellation is a real invoice that could still get paid.
- A new webhook topic could never reach the shop that had already installed
  the app, because registration only ran inside the OAuth callback.
- The tracking write-back used a mutation Shopify's schema validator already
  flags as deprecated, and had never run for a real order.
- An order left no record beyond its current status, so a failed or disputed
  order could not be reconstructed.
- An order with lines resolving to more than one supplier warehouse silently
  shipped from whichever line resolved last.

Further gaps came to light during the build itself, closed by the decisions
below: an owner alert could be marked as delivered before it was actually
confirmed sent; a failed order webhook had no bounded retry contract with
Shopify; a cancellation could lose a race against the pipeline that read the
row moments earlier; an order paid by the owner's own hand had no periodic
check once its supplier order existed; and a delivery address that changed
after a supplier order was created could reach a payment silently.

This phase (part 1) closes all of the above. It ships no automatic supplier
payment and no way to cancel a supplier order through the supplier's API;
those stay out of scope (design doc, section 9).

## Decision

Build the following, together closing every gap named above:

- **D1, both a pull gate and webhooks, not one or the other.** A pull check
  (`src/order-gate.ts`) reads Shopify's live state immediately before any
  money moves. Two webhook routes, `/webhooks/orders-cancelled` and
  `/webhooks/refunds-create`, carry the cancel and refund events. Reason: the
  pull check is the only thing that can catch a cancellation that happened
  while no webhook was in flight, and it does not depend on a delivery
  arriving; the webhooks are the only way to learn that an order changed
  after its supplier order already exists, which the pull check by design
  cannot see once money has moved. Neither covers what the other covers.
  Cost if wrong: with the pull check alone, a cancellation or refund that
  lands after the supplier order was created (and, under option A, possibly
  already paid by the owner) would reach nobody, which is exactly the gap
  the webhooks exist to close. With webhooks alone, the order is exposed for
  as long as a delivery is delayed or lost, and Shopify's own delivery is
  not guaranteed on any single attempt.

- **D2, the gate fails closed; the risk policy keeps failing open.** When the
  gate's read of Shopify fails, the order keeps its status and is tried again
  by a later run, normally the next 15 minute one; after four failed reads in
  a row (about an hour) the owner is alerted once. The existing fraud-risk policy
  (`riskHold` in `src/fulfil.ts`) is unchanged: an unreadable risk score still
  lets the order through. Reason: a wrong guess on "was this order cancelled"
  spends real money on a customer who no longer wants the order; a wrong
  guess on "is Shopify's fraud score readable" only costs a further 15 minute
  wait. Cost if wrong: if liveness also failed open, an outage in Shopify's
  API would let a cancelled or refunded order be bought during the outage,
  the exact loss this phase exists to prevent. If risk failed closed instead,
  every order would hold whenever the risk read hiccups, which (per the
  existing comment in `src/fulfil.ts`) trains an operator to rubber-stamp
  holds rather than read them.

- **D3, the worker registers its own webhook subscriptions**, rather than
  declaring them in `shopify.app.toml`. `ensureWebhooks` creates whatever is
  missing and, whenever it created anything, reads the subscriptions back
  (when nothing needed creating, the first read already is the final state),
  both from a console button
  and once a day for every active shop. Reason: it needs no CLI deploy and no
  new app version to reach an already-installed shop, and a subscription that
  Shopify silently drops (Shopify's own guidance says a repeatedly-failing
  subscription gets removed) heals again within a day instead of staying
  broken until the owner notices. Cost if wrong: nothing today stops a future
  change from also declaring a topic in `shopify.app.toml`, which would leave
  two places claiming to own the same subscription list; this decision is
  what makes the worker the one to check first if that ever happens.

- **D4, the three privacy topics left the API topic list.**
  `CUSTOMERS_REDACT`, `CUSTOMERS_DATA_REQUEST` and `SHOP_REDACT` are not
  values of Shopify's `WebhookSubscriptionTopic` (checked against the
  2026-04 schema, 2026-09-19); they are configured in the app configuration,
  not through the Admin API. The existing `registerWebhooks` had been asking
  for all three on every install and failing on them quietly, which this
  phase discovered while building the read-back that `ensureWebhooks` needed
  anyway. Reason: an API call that can never succeed does not belong in a
  list a read-back is meant to make trustworthy. Cost if wrong: had these
  stayed in the list, `ensureWebhooks` would report them missing forever,
  the console's subscription line would never show fully subscribed even
  when every real order topic is fine, and daily alerts about missing
  subscriptions would fire on installs where nothing is actually wrong with
  order events. Leaving the API list does not mean privacy compliance is
  handled: whether those three are correctly configured in the app
  configuration is outside what this worker can check, and is not verified
  by this phase.

- **D5, a refund without a cancellation holds the order rather than
  cancelling it.** When no supplier order exists yet, a refund holds with
  reason `refunded`, for the owner to decide. When a supplier order already
  exists, the refund webhook itself leaves the order's status unchanged and
  alerts the owner with the refund amount and the supplier order id. Reason: a
  partial refund can be a goodwill gesture on an order the shop still intends
  to ship, so treating every refund as a cancellation would stop orders that
  were never meant to stop.

  **What this decision actually delivers, which is less than the paragraph
  above reads as, measured against the code on 2026-09-20.** The gate
  (`src/order-gate.ts`) holds `REFUNDED`, `PARTIALLY_REFUNDED` and `VOIDED`
  for every caller, with no bypass for an operator release, and the 15 minute
  re-check of D13 runs the same gate. So within one tick of the refund
  webhook the row IS held with reason `refunded` and a second alert goes out
  saying not to pay the supplier order; a release puts it back to `queued`
  and the next run holds it again and alerts again. A held row is also not
  polled for tracking. The consequence is that **a refunded or partly
  refunded order cannot be carried any further by PawScout at all**: not sent
  to the supplier, not paid, and its tracking number never written back to
  Shopify. The goodwill-refund case this decision names as its own reason is
  exactly the case the code hands entirely back to the owner, who must buy
  the order at the supplier (or pay the existing supplier order) and enter
  the tracking number in Shopify by hand. The runbook says so plainly under
  "A refund without a cancellation". Nothing here is a money risk: the
  failure is that an order stops, never that one is bought wrongly.

  Cost if wrong: the owner does by hand what they expected to be able to
  release, on every refunded order; weighed against the alternative of
  auto-cancelling (and, worse, alerting as if cancelled) an order a goodwill
  refund should not have stopped. Whether a release should be allowed to pass
  a `PARTIALLY_REFUNDED` order (never `REFUNDED` or `VOIDED`), the way a
  release already passes the fraud check on a row with fraud hold history, is
  an open question for the owner and deliberately not decided here. A second
  one sits beside it, equally not decided: whether the 15 minute re-check
  should leave alone an order whose refund the owner has already been told
  about by the refund notification, instead of holding it. As it stands the
  refund is said twice, once by the notification and once by the re-check
  that holds the row.

- **D6, a mixed-origin order holds.** If an order's lines resolve to more
  than one supplier warehouse, nothing is sent to the supplier and the row
  holds with reason `mixed-origin`. Reason: splitting one order across
  warehouses is phase 5 work; guessing which single origin to use, as the
  code did before this phase (`origin = resolved.origin`, last line wins),
  is worse than asking the owner. Cost if wrong: every mixed-origin order
  needs the owner until phase 5 ships, instead of shipping automatically
  from a guessed warehouse with no warning to anyone.

- **D7, option A first: the owner pays the supplier by hand.** This phase
  builds create-only submission (the supplier order is created and the flow
  stops there) and does not build automatic payment from the supplier
  wallet or a way to read its balance. Reason: the owner's direction on
  2026-09-19 was "fix the holes then do A"; automatic payment is a larger
  and separate risk (spending money with nobody in the loop to catch a
  mistake), and the supplier wallet has never been funded or proven under
  real load. Cost if wrong: fulfilment stays slower than it would be with
  automatic payment, because the owner must log in to the supplier's site
  and pay each order by hand, until automatic payment is designed, built and
  proven as its own separate piece of work.

- **D8, three real orders, not one, prove part 2.** The supervised proof
  (design doc, section 6) runs a happy-path order, an order cancelled during
  the grace window, and an order cancelled after its supplier order exists.
  Reason: the phase's exit criteria name a rehearsed cancellation and a
  rehearsed refund by number; a happy path alone would prove only that money
  can move, not that the guardrails around it work. Cost if wrong: card
  processing fees on the two orders that are deliberately cancelled and
  refunded (runs 2 and 3), against the alternative of shipping this phase
  having only ever exercised its happy path for real.

- **D9, the marker that stops retrying is written only after the thing it
  records has happened.** Every order alert goes through one function
  (`deliverOrderAlert`, `src/order-alert.ts`) that sends first and only then
  writes what happened: `owner-alerted` when the email provider actually
  accepted it, `owner-alert-failed` when it did not, `owner-alert-unconfigured`
  when there is nobody to tell. A failed alert is retried by the 15 minute
  order tick until one is accepted, at most 12 attempts since the alert was
  first raised and for at most 24 hours, at most 10 re-sends in one tick, and
  this runs whatever `fulfil.mode` is set to. Reason: this is the same
  principle as D3's webhook read-back; marking an alert "told" before delivery
  is confirmed can silently lose the one message that stops a payment. Cost if
  wrong: a slightly later trail write while the send itself is awaited, in
  exchange for a trail that only ever claims delivery it can back up.

- **D10, the intent to alert is recorded before the attempt.** Every order
  alert first writes an `owner-alert-due` trail row before the send is even
  attempted; at a webhook door this write is awaited before the route
  answers, and a refused write answers 500 so Shopify redelivers. Reason: the
  send itself can run in a background task that the platform can end shortly
  after the response goes back, and without a durable record of the intent, a
  killed background task leaves nothing behind for the retry sweep to find.
  Cost if wrong: one more trail row per alert attempt, and the sweep
  deliberately leaves a due row alone for its first minute (that send may
  still be genuinely in flight), so a very fast repeat delivery inside that
  minute changes nothing rather than racing it.

- **D11, "nobody to tell" is its own trail kind, never an error line matched
  by its text.** `owner-alert-unconfigured` records that there was no alert
  address or no email key configured, as its own named kind rather than a
  distinctly worded `error` row. Reason: matching on an error line's exact
  wording is fragile - a message can be re-cut at a different length or
  reworded later - and this was found more than once during review. Cost if
  wrong: one more named kind for the owner to see in a trail line, in exchange
  for the trail's own logic never depending on matching text.

- **D12, a cancel always wins, and is recorded before the row's status
  moves.** `applyCancel` (`src/order-cancel.ts`) writes its `cancel-received`
  marker, carrying the row's status at that moment, before it changes the row
  to `cancelled`; if that write is itself refused, the function throws so the
  webhook route answers 500 and Shopify redelivers into what looks, from
  here, like a clean first delivery. A repeat delivery re-applies the status
  change if it never landed, and reconstructs whichever alert was due. Reason:
  a cancellation must win against the order pipeline even when the pipeline
  read the row only seconds earlier, and the only way to guarantee that
  without a lock is to make the whole sequence replayable from any point it
  could be interrupted. Cost if wrong: a marker write the database keeps
  refusing becomes repeated 500 answers, which spend the bounded retries of
  D16 and end in its give-up alert rather than in a quiet loss; and because
  nothing claims the row first, two deliveries of one cancellation arriving
  at the same moment can both alert (see the residuals below).

- **D13, money that moves by hand gets its own periodic check, and that check
  never holds a row for an address change alone.**
  `recheckUnsettledSupplierOrders` (`src/fulfil-run.ts`) re-reads, every 15
  minutes, every order that carries a supplier order and is not yet settled
  (`awaiting-payment`, `held` or `error`), oldest first, rotating through the
  backlog a page at a time. When Shopify shows the order cancelled, refunded,
  not paid, on hold, or without a usable address, it stops the row and tells
  the owner, the same way the pipeline's own pre-spend check does; when only
  the delivery address changed, it saves the new address and alerts, but
  deliberately leaves the row's status untouched. Two findings are neither
  held nor cancelled, but ARE alerted: `already-fulfilled` and
  `order-missing`. Neither says that the money came back, which is why
  neither stops the row (a hold would take it out of this check and out of
  the tracking poll, and no release could pass the gate while Shopify reads
  either way); but both say something about money that is still about to go
  out by hand, which is why the owner hears about each one once. They are
  raised only for an `awaiting-payment` row, and "once" is the
  `owner-alert-due` marker already standing in that order's trail, not the
  alert's delivery state, so an email outage cannot turn either into a
  per-tick repeat. Reason: the pre-spend check
  only exists at the moment the worker itself is about to pay; when the owner
  pays by hand instead there is no such moment, so a cancellation or a stale
  address can only be caught by asking again later, and holding the row for
  an address change alone would pull it out of this very check and out of the
  tracking poll while the owner still has to pay it. Cost if wrong: one more
  Shopify read per unsettled order every 15 minutes, and an order this check
  cancels can only be revived by hand.

- **D14, one walk of the trail is the sole authority on what is pending; the
  database query only chooses candidates.** The store's own query
  (`listOrderIdsWithPendingAlerts`) narrows down which orders the 15 minute
  sweep looks at; for each one, the sweep still reads that order's whole
  trail itself (`pendingAlerts`) before deciding what to resend. Reason:
  keeping the "what still needs telling" rule in exactly one place means the
  database query can stay simple, or change later, without ever being allowed
  to disagree with what actually gets resent. Cost if wrong: the database
  query has to stay conservative - it would rather look at an order that
  turns out not to need resending than skip one that does - which costs a
  small number of wasted reads, never a missed alert.

- **D15, a trail detail is always classified, never copied.** A failed step
  is recorded as a fixed phrase (for example, that writing tracking back to
  Shopify failed), never as the supplier's or Shopify's own error text. A
  failed read of Shopify keeps only our own "Shopify HTTP" plus status number
  wording, which carries nothing of Shopify's; any other failure of that read
  is the fixed phrase `read failed`.
  Reason: a supplier's rejection message, or a Shopify write-back error, can
  echo the address or phone number sent with the order, and trail rows are
  what gets pasted into this decision record as evidence. Cost if wrong: the
  trail says where an order failed but not the full reason; the complete
  message still reaches the worker's own logs, the failed order's own
  `hold_reasons` value (which is stored, is shown in the console, and is NOT
  covered by this rule today), and, where relevant, the text of an alert sent
  to the owner - never the stored trail.

  One consequence of that uncovered `hold_reasons` exception widened during
  this phase, and is recorded here rather than left to be rediscovered: when
  the re-check of D13 stops a row that was already in `error`, it keeps that
  row's own failure reason alongside the new one, because it is the only
  stored record of why the order failed. A `held` row can therefore carry the
  supplier's own message, and the console's landing page prints held reasons
  word for word, so that message is shown there too. Same column, same
  viewer (the owner), so this widens the documented `hold_reasons` exception
  rather than opening a new one; `docs/STATES.md` says the same. What that
  same stop does NOT keep is an `awaiting-payment` row's reason, which names
  a supplier order to pay: a row that has just been stopped must not be paid,
  and the supplier order id is on the row itself either way.

- **D16, a failed order webhook asks Shopify to try again, a bounded number
  of times.** When the processing of a paid, cancelled or refunded event
  throws, the route answers 500, which is safe because every handler can be
  replayed. Failures are counted per delivery (Shopify keeps the same
  `X-Shopify-Webhook-Id` across its own retries of one event,
  `src/webhook-retry.ts`): the first three answer 500, the fourth answers 200
  and sends the owner "An order event from Shopify could not be processed",
  and any after that answer 200 quietly. A payload that can never succeed
  still answers 200 at once. Reason: before this, a route answered 200 even
  when its own processing had thrown, and Shopify only redelivers what did
  not get a 2xx, so one database blip could lose a cancellation for good;
  but Shopify removes a subscription after 8 failed deliveries in 4 hours, so
  asking for retries without a limit would trade one lost event for losing
  all of them. An owner alert that fails to send is deliberately NOT a reason
  to answer 500: Shopify cannot heal our email, and those failures would
  spend the same 8. Cost if wrong: an event that fails four times is dropped
  with one email as its only trace (that email is not recorded in an order's
  trail and is not retried), and the counter lives in the same database as
  everything else (see the residuals below for what that means in an
  outage).

## Alternatives considered and why not

| Approach | Catches a cancel during the grace window | Catches a cancel after the supplier order exists | Survives a missed webhook delivery |
|---|---|---|---|
| A pull check only, just before money moves | Yes | No | Yes |
| Cancel and refund webhooks only | Yes | Yes | No |
| Both (chosen, D1) | Yes | Yes | Yes, for the part where money moves |

A pull-only design was rejected because it cannot see anything once the
supplier order already exists; a webhook-only design was rejected because a
single missed delivery, however rare, is exactly the failure mode a
guardrail on real money cannot accept.

## Consequences

Every order PawScout pays itself clears a live check against Shopify's own
record of it twice: once before the supplier order is created, and again
before it is paid. Under option A, where the owner pays by hand, only the
first of those exists, and the 15 minute re-check of D13 is what watches the
order between creation and payment. A Shopify outage now delays orders rather than risking a wrong spend,
at the cost of the owner being alerted after an hour of that delay. A
webhook subscription that quietly stops working is caught within a day by
the same mechanism that keeps it registered in the first place, instead of
being caught only when a cancellation is missed for real. The owner's one
already-existing off switch, `fulfil.mode` back to `manual`, still stops
every automatic submission and payment at once; nothing in this phase adds a
second way to do that. Real supplier payment stays a manual, one-order-at-a-
time act by the owner until a later phase proves it safe to automate.

## Accepted residuals

Known, deliberately unclosed gaps, each judged safer to leave than to fix in
this phase.

- PawScout never learns by itself that the owner paid a supplier order by
  hand; `submitted` is only ever written when PawScout itself paid. Every text
  that reads `awaiting-payment` therefore says "PawScout has not paid it",
  never "it is unpaid", and says what to do in both cases. **Closed in part
  on 2026-10-07 (owner decision, aramid 87a8dc74):** the owner can now tell
  PawScout with the console's "I paid this" (two clicks; "Not paid after all"
  undoes it). It records `orders.owner_paid_at` and does NOT move the row to
  `submitted`, the option this residual originally weighed, because that
  would change what `submitted` means and take the order out of the periodic
  check of D13. The row stays `awaiting-payment`, so that check and the
  tracking poll still watch it; the banner and the overview stop counting it,
  a cancellation alert says the owner marked it paid, and the order pipeline
  never pays a marked supplier order (it puts a released one straight back
  to waiting for tracking). What is left: until the owner presses it, a
  hand-paid order still reads as not paid by PawScout, so the runbook still
  says to check a supplier order's own state before paying it.
- When Shopify reports a watched order already fulfilled some other way, or
  cannot find it at all, the periodic check alerts once and changes nothing:
  the row keeps its status and the console keeps listing its supplier order
  as one PawScout has not paid. Acting on either automatically would be
  guessing; the owner decides.
- A retry marker for one alert can delay a DIFFERENT alert's own
  consecutive-failure count on the same order, for as long as that other
  alert keeps retrying, bounded at about three hours (12 attempts, 15 minutes
  apart). The order itself stays exactly as safely held back as before;
  only the second alert's timing shifts.
- An alert not delivered inside its 24 hour retry window is not retried
  again. If it reached 12 failed attempts first, the trail records an
  `error` line naming it as abandoned. If it simply aged past 24 hours on
  fewer failures, there is today no such line, only its individual
  failed-attempt rows. Either way, a later webhook redelivery of the same
  event is still treated as never having been told, and alerts again.
- If the database accepts a trail write but reports it as failed, the same
  line is written a second time. This shows as a harmless duplicate row in
  the order's trail, never as a duplicate action.
- If the trail row that marks an alert as delivered cannot itself be
  written, the alert is sent again on the next 15 minute run even though it
  already reached the owner. The owner may see the same email more than
  once.
- Once an order has been paid (`submitted`), nothing re-reads it against
  Shopify again until it either gets a tracking number or an operator
  releases it. A `held` order that already has a supplier order is not
  polled for tracking either, only re-checked against Shopify, until it is
  released.
- Pressing "Run fulfilment now" more than once inside the same 15 minute
  window re-reads the same page of watched orders rather than moving on to
  the next one; it does not make extra progress through a large backlog
  faster than pressing it once would.
- A run takes each due order for itself for ten minutes before it does
  anything to it, which is what stops one Shopify order becoming two supplier
  orders when the schedule and the console's button overlap. The ten minutes
  are counted from the moment that order is taken, not from the start of the
  run, so the last order of a long run gets the same ten minutes as the
  first; they outlast the run itself. Three visible costs: a second press of
  "Run fulfilment now" inside those ten minutes skips an order the first
  press is still working on; an order released after a run held it, and an
  order whose check against Shopify could not be read, are both left alone by
  the button for the rest of their ten minutes; and the `queued` trail line's
  "fulfil after" time goes stale (it still names the original grace deadline,
  while the order's real due time has moved). A run killed mid-order leaves
  nothing to clean up: the order simply comes due again after the ten
  minutes, before the next-but-one 15 minute run. The one exception is a kill
  between the supplier accepting an order and its id being saved, which has
  its own residual below. If the database refuses the write that takes the
  order, that order is skipped and nothing at all is written about it, not
  even a trail line, so a later run finds it still queued and works it then
  (at once if the write never landed, after the ten minutes if it landed and
  only its answer was lost).
- Two failure counters on one order can hold each other at one for ever. An
  `awaiting-payment` order whose tracking number exists while Shopify reads
  AND writes both fail (a dead token, a long outage) writes one
  `gate-unreadable` line and then one `tracking-write-failed` line on every
  run; each counter stops at the first line of the other kind, so neither
  ever reaches the four in a row that would alert. Money impact is nil (the
  order has shipped, so it was paid), but the customer is never told their
  tracking number and nothing says so. This is NOT the bounded retry-marker
  residual above: that one clears after about three hours, this one has no
  bound.
- A tracking write that reached Shopify can still be recorded here as failed,
  if the row update after it is refused or the run is killed between the two.
  Every later attempt then fails with "no open fulfillment order", and about
  once an hour the owner is emailed that the write could not be confirmed.
  The customer HAS been told by Shopify. The email says how to tell which
  case it is, and there is no console action that ends the loop.
- The tracking poll reads the 30 most recent orders per status. The periodic
  check of D13 was given oldest-first paging for exactly this reason and the
  tracking poll was not; because an order paid by hand stays
  `awaiting-payment` until it ships, that status is now long-lived, so above
  30 in flight at once the oldest (the ones about to ship) would stop being
  polled. Far from today's volume.
- Only `cancelled` is sticky. A refund that lands while a supplier order is
  being created writes `held ["refunded"]` with no alert (correct at that
  moment: no supplier order existed yet), and the pipeline then writes
  `awaiting-payment` over it and sends the "pay it" email. The periodic check
  repairs this on the next run, holding the row and sending "Do NOT pay it",
  so the exposure is one run, the same as for a lost refund notification.
- An alert subject that was given up on, or that aged out of its 24 hour
  window undelivered, keeps that first timestamp until a delivery clears it.
  A later, genuinely new raising of the same subject on the same order
  therefore gets one direct send attempt and no retries behind it. The
  subjects this can affect are the recurring ones: an order that cannot be
  checked, tracking that could not be written, an order stopped with a
  supplier order, and a delivery address that changed.
- The check before spending does not read whether a Shopify order is a test
  order, and does not read its line items again. A test-gateway order placed
  while the mode is on gets a real supplier order (create-only keeps the
  owner in the loop, which is the only thing that stops it). An order EDITED
  in Shopify to add an item raises a second paid notification, which is
  ignored as a duplicate, so the supplier order lacks the added item.
- `runOrderPipelineForShop`, the function that wires the whole pipeline
  together, has no test of its own beyond the ordering one added for the
  credential guard, and the alert channel it passes down is an optional
  argument at every step. The wiring is correct as written, but dropping that
  argument from one call would silence every pipeline alert with the whole
  test suite still green. Making it a required argument was considered and
  left out of this phase: it touches every test call site.
- A run killed between `applyCancel` writing a row to `cancelled` and its
  alert's due marker being recorded loses that alert, because the row has
  left the watched set by then. It heals only if Shopify also redelivers the
  cancellation, which is the very case the periodic check exists to cover.
  The spec's "a kill at any point heals on redelivery or on the next tick"
  overstates this one case; the other two it named were closed in this phase
  by recording the intention to alert before the write.
- The checks that stop an order or flag a changed address decide from the
  order's own current status and reasons, not from whether an alert about it
  was ever delivered. An alert that was already given up on is therefore not
  raised again by these particular checks, even if it was never actually
  read.
- During a Shopify outage, an order stuck on the pre-spend check is re-read
  every 15 minutes and adds one trail line each time it fails (about 96
  lines a day for one order checked on every tick). The owner is alerted
  once after the fourth failed check in a row; because that alert's own
  trail lines interrupt the run of failures, the next alert waits for
  another four in a row, so once an outage settles in, the owner hears about
  it roughly once an hour, not once every 15 minutes.
- If PawScout is interrupted at the exact moment between the supplier
  accepting an order and this system saving that order's id, a real supplier
  order can exist that this system cannot name or find again. What happens
  next depends on how it was interrupted, and the two cases differ sharply.
  If the step THROWS, the row is left in `error` and the owner is emailed
  that the supplier may already hold an order for it, with the order number
  PawScout gave the supplier (the long Shopify order id, as the runbook
  describes under the `error` status) to look for there before anything is
  retried. If the run is KILLED outright, nothing is written anywhere: the
  row is still `queued`, comes due again once its ten minutes are up, and
  that run creates a SECOND supplier order for the same Shopify order, unless
  the supplier happens to reject the repeated order number, which is not
  verified either way. Nobody is emailed in that second case, because nothing
  ran to notice it.
- With create-only OFF, the `record` step is also the step that follows a
  payment going through. The error email's "the supplier may already hold an
  order for it" is true there, but it does not say that PawScout may already
  have PAID that order. Not reachable in create-only mode, which is the only
  mode this phase proves.
- Three alerts say an order "was cancelled in Shopify" because a status write
  was refused on a row that reads `cancelled`. The console's own Cancel button
  makes a row read that way too, and it cancels nothing in Shopify, so for an
  order cancelled from the console in the same seconds those two words are
  wrong. What the owner is told to do is the same either way. One of the
  three, the email for an order that failed and stayed cancelled, also keeps
  the ending written for an `error` order ("before anything is retried"),
  where for a cancelled order the point of looking at the supplier is to
  cancel whatever is found there.
- Two deliveries of the exact same Shopify cancellation arriving at the same
  moment can both raise an alert. The result is at most a duplicate email,
  never a duplicate action at the supplier.
- If the 15 minute schedule itself stops running, an alert that is due
  simply waits until the schedule starts again. Nothing is lost, only
  delayed.
- If PawScout's own database is down at the exact moment a cancel or refund
  webhook arrives, the failure counter for that delivery cannot be recorded
  either, so PawScout always asks Shopify to try the delivery again rather
  than ever reaching its own fourth-failure alert. If the database and the
  underlying problem both stay down for long enough, Shopify can still give
  up on its own (after 8 tries over 4 hours) and remove the subscription,
  with nobody told by this path; only the daily order-events check (see the
  runbook) would eventually notice and re-create it.
- The order trail's table carries an index meant to keep a growing table's
  own alert lookups fast, but a database only starts using a new index once
  it has enough real data to judge it worthwhile. This was measured during
  the build on a local copy of the schema holding 326 thousand trail rows: the same
  timing with or without the index before that judgement had been made, and
  about five times faster once it had. This is a local measurement, not a
  claim about production performance today, since the live table starts out
  far smaller. Nothing to do until the trail has grown substantially; then
  whoever maintains PawScout should run `PRAGMA optimize` and check that the
  index is actually being used.

## Evidence from the supervised runs

Written when the runs happen; this record is not complete without it.

### 2026-10-08, the no-money create-only test (order #1002)

A test order, marked paid by hand in Shopify so no card was charged, was the
first order PawScout itself ever sent to the supplier's create call. (The
CREATED order seen on 2026-06-15 came from the supplier's own Shopify app,
since uninstalled, not from PawScout.)

- 11:51Z received and queued, no holds. 13:01Z gate passed, stock checked,
  and the live freight counter-check passed (CN to GB, USD 3.51 by CJPacket
  Ordinary against USD 3.65 allowed).
- 13:01:35Z the supplier answered the create with an error: "Balance is
  insufficient (CJ code 1604000, /shopping/order/createOrderV2)". The order
  went to `error` with no supplier order id recorded, and the owner was
  alerted that the supplier may already hold an order under the number
  8505727222098 (a failure at the create step always says so). No money
  moved.
- The supplier HAD created the order despite the error. Its order list, read
  through `/api/cj-order-diag` at 16:17Z, holds order 2610081301260650000,
  order number 8505727222098, created 13:01:26, status `UNPAID`, no payment
  date, USD 3.97 (0.46 product, 3.51 delivery by CJPacket Ordinary, from
  Jinhua). So an order created with `payType: 2` that the wallet cannot pay
  is left at the supplier as `UNPAID`, and the error does not mean nothing
  was created. The two June orders created by the supplier's own app, also
  never paid, now read `TRASH`.
- The list shows the recipient as "Ina" where PawScout sent "PawScout Test
  Order"; the address, city and phone match what was sent. The list view
  showed the account name in June while the order detail held the right
  recipient, so this may be the same thing, but the detail of this order
  was not read. Unexplained.
- Cause: the create call sent `payType: 2`. The supplier's order API notice
  (read 2026-10-08) says `payType=2` means "pay with balance directly while
  creating the order", and `payType=3` means "create the order only, then
  call Pay Balance V2 yourself". So create-only mode, the whole of D7, would
  have paid the supplier from the wallet at creation whenever the wallet held
  enough money. It was safe on 2026-10-08 only because the wallet was empty.
  The value had never been checked against the docs: the build-time spec of
  2026-06-15 lists `payType` among the fields to confirm, and the docs site
  refused automated reads then.
- Fix: the create call sends `payType: 3`. A test pins it.
- Not fixed here, because automatic payment is not part of this phase (D7):
  the supplier's notice points an order created with `payType=3` at Pay
  Balance V2 (`/shopping/pay/payBalanceV2`, keyed by `shipmentOrderId`),
  while PawScout's automatic-payment path calls the older `payBalance` with
  the order id. Whoever builds automatic payment must settle which call pays
  an order created this way before turning create-only off.
- 16:00Z the fix went live (729e17e5a25f). 16:01:53Z the order was released
  for a retry (the console shows no Release button on an `error` row, so the
  same `/api/order-action` release the held-row button sends was called from
  the console frame). 16:16Z gate, stock and freight passed again, and the
  supplier refused the create: "Order exist, please do not duplicate create
  (CJ code 1603003)". This settles the residual above about a second run
  after a crash between create and record: the supplier refuses a repeated
  order number, so no second supplier order is made. PawScout still does not
  learn the existing order's id from that answer; the row went back to
  `error`.
- 16:19Z the order was cancelled in Shopify with a refund of the GBP 9.99
  marked paid by hand (no money), restock on, no customer notification.
  PawScout recorded `refund-received` and then `cancel-received` ("was
  error") within a second and set the row to `cancelled`. No "do not pay the
  supplier" alert was sent, because the row carries no supplier order id;
  the only warning the owner has about supplier order 2610081301260650000 is
  the 13:01 error email. That order must never be paid.
- Not proven by this test: an order created with `payType: 3` (no create has
  succeeded since the fix), the status the supplier gives such an order, the
  awaiting-payment email, the "I paid this" button and its undo, and the
  cancel alert for an order whose supplier order PawScout knows about. The
  second run below covers these.

### 2026-10-08, the second no-money create-only test (order #1003)

A copy of #1002 (same product, same test customer, same business address),
marked paid by hand in Shopify so no card was charged, run on production
729e17e5a25f, the first build that creates with `payType: 3`.

- 17:28:11Z received and queued, no holds. 18:31Z gate passed, stock
  checked, and the live freight counter-check passed (CN to GB, USD 3.51 by
  CJPacket Ordinary, 4-9 days, against USD 3.65 allowed).
- 18:31:17Z the create succeeded with no error, PawScout recorded supplier
  order `SD2610081831150667400` (`supplier-order-created`), and at
  18:31:18Z the row went to `awaiting-payment`. Create-only mode now
  creates without paying.
- The supplier's order list, read through `/api/cj-order-diag` at about
  18:33Z, holds order 2610081831170660600, order number 8506621854034,
  created 18:31:17, status `CREATED`, USD 3.97 (0.46 product, 3.51 delivery
  by CJPacket Ordinary). So an order created with `payType: 3` reads
  `CREATED`, where the `payType: 2` order of #1002 reads `UNPAID` (still so
  at 18:33Z). The recipient again reads "Ina"; still unexplained, the order
  detail was not read.
- The supplier's list carries two ids for every order: `orderId`
  (2610081831170660600 here) and `cjOrderId` (`SD2610081831150667400`, read
  again at 18:56Z; #1002's is `SD2610081301230654600`). PawScout recorded
  the `SD` one, which is what the create answer's order id field held, so
  the recorded id is the supplier's own `cjOrderId` for this order. (The
  first version of this entry called it a mismatch; it was written before
  the `cjOrderId` field was read.) The supplier's docs say the order detail
  call takes "custom order id, CJ order id" without saying which of the two
  ids that means. The tracking poll reads every awaiting-payment row by its
  recorded id, and it ran at 18:45Z under a live log tail (18:35Z to
  18:49Z): no "tracking poll failed" line was seen. That is weak evidence:
  the tail caught no log line of any kind from those runs, so nothing shows
  it would have caught a failure line, and a read that answers with no
  order would log nothing either. Whether that read returns this order's
  tracking once it ships is not proven. Which of the two ids the supplier's website shows the owner was
  not checked; the console banner and the awaiting-payment email name the
  `SD` one.
- Banner and "I paid this": the banner listed the order by its `SD` id. The
  first click asks for confirmation, the second within 8 seconds marks it:
  at 18:36:20Z `owner_paid_at` was set, the trail gained `owner-paid`, the
  row read "paid by you, waiting for tracking", the banner went away, and
  the status stayed `awaiting-payment`, so the cancel watch and the tracking
  poll still cover it. At 18:36:47Z "Not paid after all" cleared
  `owner_paid_at`, the trail gained `owner-paid-undone`, and the banner
  listed the order again.
- The awaiting-payment email was delivered, read from Resend's record rather
  than from the inbox, which this test could not read. The trail keeps no
  marker for this email (a failed send leaves only a log line), but the
  `email_events` table, filled by Resend's delivery webhook, holds a
  `delivered` event to the alert address at 18:31:21.756Z, 3.6 seconds
  after the row went to `awaiting-payment`, and no order alert was raised
  between 18:29Z and 18:34Z. The table keeps no subject, so the email's
  text was not read. The two cancel alerts below have matching `delivered`
  events at 18:51:40Z.
- 18:51:39Z the order was cancelled in Shopify with a refund of the GBP 9.99
  marked paid by hand (no money), restock on, no customer notification.
  Within the same second PawScout recorded `refund-received`,
  `cancel-received` ("was awaiting-payment"), set the row to `cancelled`
  with the supplier order id kept, and delivered two owner alerts
  (`owner-alert-due` then `owner-alerted`, which is written only for a send
  that succeeded): "Order #1003 was refunded GBP 9.99" and "Order #1003 was
  cancelled: do NOT pay the supplier".
- Two supplier orders from these tests must never be paid: 2610081301260650000
  (#1002, `UNPAID`) and 2610081831170660600, recorded by PawScout as
  `SD2610081831150667400` (#1003, `CREATED`). PawScout cannot cancel an order
  at the supplier.
- Still not proven: that the tracking poll picks up tracking through an `SD`
  id once an order ships, the awaiting-payment email's text, and anything
  about automatic payment (D7, not built).

### 2026-10-08, what the two runs changed

- A failed create now reads the supplier back by the order number it was
  given (the order detail call, which the supplier's docs say takes a
  custom order id) and takes over a live order held under exactly that
  number: the id is recorded, the trail says `supplier-order-found`, and the
  row goes to `awaiting-payment` with its own reason and email. PawScout
  never pays an order it took over, in either mode, because it did not see
  it being made and the owner may have paid it by hand after the create
  error email. A different number, a `CANCELLED` or `TRASH` order, an empty
  status or a failed read leaves the create error exactly as before. Not yet
  proven live: that the detail call answers by order number, and which id
  field its answer carries.
- An `error` row has Release and Cancel in the console, and the error email
  points at Release. A retry cannot order twice: the supplier refuses a
  repeated order number (1603003, above), and the read-back takes over the
  order it holds.
- The awaiting-payment email leaves `awaiting-payment-emailed` or
  `awaiting-payment-email-failed` in the trail, never the provider's text.
- `/api/cj-order-diag` takes an `orderId` and answers the supplier's order
  detail as sent, never cached (it holds the recipient's address). It is
  how the open questions above get settled: the recipient name ("Ina"),
  whether a detail read takes the `SD` id, and whether it takes the order
  number.
- Not changed: the automatic-payment call (`payBalance` by order id, where
  the supplier's notice points `payType: 3` orders at `payBalanceV2` by
  `shipmentOrderId`). Automatic payment is off (D7), a wrong call there
  fails into an error and an owner alert rather than a wrong payment, and
  settling it needs a paid order: no pay endpoint is ever called as a test.
- Not built: cancelling the supplier's order when the Shopify order is
  cancelled, which would empty the never-pay list above. That is a new
  feature, not a fix.

### 2026-10-09, the supplier's order detail, read after the deploy

- 00:34Z `1cddfef09535` went to production on the owner's go (the guarded
  deploy, after one transient 7403 refusal on its migrations read; smoke
  3 of 3). `/healthz` reported `1cddfef09535` at 00:34:53Z.
- About 00:35Z, through `/api/cj-order-diag` with an `orderId`, the detail
  call answered the same order for every form of id it was given: the `SD`
  id, the numeric order id, the order number PawScout gave, and, for #1002,
  a `CJ`-prefixed id. So the read-back after a failed create answers by
  order number, and the tracking poll's read by the `SD` id PawScout records
  answers too.
- The detail answer names its ids differently from the list. In the detail,
  `orderId` is the numeric id, `orderNum` is PawScout's order number,
  `cjOrderCode` is the `SD` id (the one the list calls `cjOrderId`, and the
  one the create answer gives), and `cjOrderId` is something else: null on
  #1003 (`CREATED`) and `CJ26100854844661980370` on #1002 (`UNPAID`, which
  also had a warehouse assigned). The same field name means two things, and
  in the detail it changes as the order moves on.
- That caught the read-back in `1cddfef`: it took the detail's `cjOrderId`
  first, so an order it takes over would be recorded under the numeric id
  or a `CJ` id, where every created order is recorded under its `SD` id.
  Every one of those ids reads back, and a taken-over order is never paid,
  so no money was at risk; but the awaiting-payment email and the never-pay
  trail would have shown a different kind of id from every other row. Fixed
  by taking `cjOrderCode`, then the numeric `orderId`, never the detail's
  `cjOrderId`; the tests now use the detail's real shape.
- Recipient: the detail holds "PawScout Test Order" for both orders. The
  "Ina" above is how the list shows the order, as in June; the create call
  sends the right name and is unchanged.
- Tracking: the tracking poll reads `trackNumber`, `trackingUrl`,
  `logisticName` and `orderStatus`, and those are the names the live detail
  carries (the tracking ones empty, nothing has shipped). That the tracking
  number fills in when an order ships is still not proven.
- At 00:35Z #1003 was `CREATED` and #1002 `UNPAID`, neither with a payment
  date. The never-pay list stands, and #1002 can also appear at the
  supplier as `CJ26100854844661980370`.

### 2026-10-09, Delete at CJ

- At 03:08Z the owner said both test orders were cancelled; the supplier
  showed neither as cancelled. #1002 had moved from `UNPAID` to `IN_CART`
  since 00:35Z, #1003 was still `CREATED`, neither had a payment date, and
  the two June orders that were cancelled read `TRASH`. PawScout's rows were
  both `cancelled`, neither marked paid.
- The supplier's Order Delete (order API page, read 2026-10-09):
  `DELETE /shopping/order/deleteOrder?orderId=...`, and "only orders whose
  status is CREATED (created, not yet added to cart) or IN_CART (in cart)
  can be deleted"; an `UNPAID` or later order cannot be. Its example id is
  the numeric kind. No cancel call for an `UNPAID` order was found in the
  order section that was read.
- Built on the owner's go: **Delete at CJ** next to a `cancelled` order the
  owner has not marked paid. It looks the supplier order up by the order
  number PawScout gave it (so it finds #1002, whose id PawScout never
  recorded), and deletes only when the answer carries exactly that number,
  no payment date, a status of `CREATED` or `IN_CART` and a numeric id; the
  delete is sent by that numeric id. Every other answer is refused with the
  reason and nothing is sent. It takes a second click. After the delete it
  reads the order back and reports what the supplier shows, and the trail
  records `supplier-order-deleted` with the `SD` id.
- Not built: deleting automatically when Shopify reports a cancel. A delete
  cannot be undone and the owner asked for a button.
- Not proven until it is first used: that the delete call takes the numeric
  id, and what the detail read answers for a deleted order (`TRASH`, nothing,
  or an error). The console says which of those it got.

### 2026-10-09, Delete at CJ, first use

- 09:31Z `d832897b30c3` went to production on the owner's go (the guarded
  deploy, after one transient 7403 refusal on its migrations read; smoke
  3 of 3). `/healthz` reported `d832897b30c3` at 09:31:39Z.
- Read just before, at 08:12Z: #1003 `CREATED`, #1002 `IN_CART`, neither
  with a payment date.
- 09:34Z, **Delete at CJ** pressed in the console on #1003 (both clicks):
  the route answered `before: CREATED`, `after: TRASH`, `readBack: true`,
  and the trail recorded `supplier-order-deleted` with
  `SD2610081831150667400` at 09:34:42Z. 09:35Z, the same on #1002:
  `before: IN_CART`, `after: TRASH`, trail event at 09:35:45Z with
  `SD2610081301230654600`.
- Settled: the delete call takes the numeric id (the detail's `orderId`),
  sent through the relay as a `DELETE`. A deleted order is not gone from
  the supplier: the detail still answers it under the order number, the
  `SD` id and the numeric id alike, with `orderStatus` `TRASH` and no
  payment date, and the list still carries it, as `TRASH` (4 orders, all
  `TRASH`, at 09:35:59Z). That is how the two June orders read too.
- Both test orders are off the never-pay list: the supplier shows each as
  `TRASH`, with no payment date, under every id it has.
- Still open: the route reports success once the supplier accepts the
  delete, whatever the read-back shows. Here the read-back said `TRASH`
  both times. Had it still said `CREATED` or `IN_CART`, the console would
  have shown that state in its message, but the trail would still have
  recorded `supplier-order-deleted`. The button also stays on a cancelled
  row after its supplier order reads `TRASH`; pressing it again is refused
  ("already shows this order as TRASH") after a read, and nothing is sent.

### 2026-10-09, Delete at CJ counts only a confirmed delete

- The gap recorded at first use is closed: the trail says
  `supplier-order-deleted`, and the console says "Deleted at CJ", only when
  the order read back after the delete carries the same order number and
  the same `SD` id and shows `TRASH` or `CANCELLED`.
- Anything else after CJ accepted the delete is recorded as
  `supplier-delete-unconfirmed`, with the `SD` id and one of `still
  <status>`, `not found`, `answered as another order` or `read-back failed`
  (fixed words, never CJ's own text), and the console shows it as a failure
  with CJ's answer and asks for a check in CJ's dashboard.
- An order CJ no longer finds counts as unconfirmed, not as deleted: at
  first use both deleted orders still answered under every id, as `TRASH`.
- A second press after an unconfirmed result reads CJ first. If CJ shows
  `TRASH` by then it is refused and nothing more is recorded, so the trail
  keeps the unconfirmed entry. That is left as it is.
- Production cannot show this working: no order at CJ is deletable now
  (both test orders read `TRASH`), and no test order is made to prove it.
  The evidence is the tests.

### 2026-10-09, Delete at CJ leaves a row CJ shows as gone

- The button was still offered on a cancelled row whose supplier order CJ
  already shows as `TRASH`. Pressing it was harmless (a read, then a
  refusal, nothing sent), but the owner was offered an action with nothing
  left to do.
- A press that finds the order already `TRASH` or `CANCELLED` now records
  `supplier-order-gone`, with the `SD` id and the status CJ showed. Nothing
  is sent to CJ, as before.
- The orders list marks a row `cjGone` when its trail holds
  `supplier-order-deleted` or `supplier-order-gone`. The console then shows
  no Delete at CJ button for it, and its status reads `cancelled · supplier
  order removed at CJ`. An unconfirmed delete does not count, so its button
  stays.
- This replaces "That is left as it is" in the section above: a press after
  an unconfirmed delete that finds the order `TRASH` now records it as gone.
- A refused press reloads the orders list as a successful one does, so the
  button goes at once.
- #1002 and #1003 already carry `supplier-order-deleted`. #1001 was put in
  `TRASH` by hand at CJ in June (read 2026-10-09 14:52Z through the
  diagnostic route: order number `8016041476434`, `SD26061516452006560001`,
  `TRASH`), so it carries neither, and it keeps the button until one press
  records it as gone.

### 2026-12-19, Cancel and refund (order flow part 1b)

Built and tested; not deployed at the date of this entry, and nothing below
has been shown on a live order yet. The plan is
`docs/superpowers/plans/2026-12-18-order-flow-part-1b-cancel-and-refund.md`.

What was read before building:

- CJ's answer for an order number it has never held (one live read,
  2026-12-18 17:52Z, through the read-only diagnostic route with a made-up
  number): HTTP 400, code `1600300`, `"order not found"`. One read is the
  whole evidence. If CJ words it differently one day, a cancel waits and
  then stops after an hour with "no answer": the safe side.
- `findOrderByNumber` answers null for more than "none": also for an empty
  answer, and for an order object that carries no id PawScout can read,
  which can be a live order. So null is never read as "CJ holds no order".
  The ending asks CJ through a new three-way question (an order, none, or
  unreadable), and only CJ's explicit "order not found" counts as none.
- Shopify's `orderCancel` runs as a job: its answer does not say the cancel
  is done. It is irreversible and needs `write_orders`.
- The worker's Shopify caller repeats a call up to four times on a busy or
  failed answer. A cancel sent through it unchanged could reach Shopify four
  times, so the cancel goes out marked "once".

What was decided:

- **CJ is asked before Shopify, always.** A live order at CJ stops the
  cancel and nothing is refunded. A customer is never refunded while CJ
  could still be paid for the same purchase.
- **One write on the order row comes before the single send.** Only one
  caller can win that write, and a row that carries it is never sent again:
  after an answer that leaves it unknown whether Shopify ran the cancel,
  only reading Shopify back decides. The one repeat is inside a single send,
  when Shopify turned the call away as too busy before running it. A second
  cancel can go out only if the owner presses again after a stop, and that
  press reads Shopify first.
- **Only Shopify's read-back makes an order `declined`:** cancelled, and net
  payment (received less refunded) zero. Shopify's answer to the cancel
  never does.
- **The cancel does not restock** (`restock: false`). PawScout holds its own
  stock figures and a restock from Shopify would add units on top of them.
  The units return with the next nightly stock sync.
- **The state of a cancel lives on the order row** (`claimed_until`,
  `decline_started_at`, `cancel_sent_at`, migration 0052), not in the
  timeline: a timeline write can be refused, and it is stamped with the real
  time whatever clock the caller runs on.
- **Nothing here acts by itself.** Every cancel starts with the owner's
  second click. The one unattended step is the 15 minute run finishing a
  cancel the owner started, and it never deletes at CJ.

The builder's calls. The owner approved the plan with these in it on
2026-12-19; seven were put to the owner in a summary and none was discussed
one by one, so any of them can be changed by a later decision:

1. Stop in PawScout only stays on every queued, held and error order (the
   design lists it for an order's first 60 minutes only).
2. Release stays on every held and error order, except one whose CJ order is
   known to be deleted or gone: a release would ask the owner to pay an
   order that no longer exists.
3. Two new statuses, `declining` and `declined`.
4. A cancel the owner started is finished by the 15 minute run whatever the
   mode switch says. It gives up if the cancel could not be sent within 60
   minutes of the press.
5. Sixty minutes after the cancel was sent without Shopify confirming it,
   the order leaves `declining`: `cancelled` with `refund-not-confirmed`
   when Shopify shows it cancelled but not refunded in full, otherwise
   `held` again. The owner is emailed either way. So two hours is the
   longest an order is "being cancelled".
6. The cancel is sent once per press (above).
7. "Refunded in full" means cancelled with net payment zero (above).
8. Only an order Shopify shows as `PAID` is cancelled by the button.
9. The new owner emails are not shipped switched off: each can only follow
   the owner's own press, and "the owner is told if it cannot be confirmed"
   is a must-never rule.
10. The combined button, Delete at CJ, cancel and refund, is built here. It
    deletes at CJ only at the press, and only after Shopify has been read as
    cancellable.
11. Only CJ's explicit "order not found" counts as "CJ holds no order".
12. When PawScout's record names a CJ order and CJ finds nothing under the
    order number, CJ is asked once more by the recorded id.
13. An order somebody else already cancelled in Shopify ends as `cancelled`,
    never as `declined`.
14. The inbox holds its draft for any cancelled order Shopify does not show
    as refunded, and says nothing about a refund in it.
15. I paid this, Not paid after all and Delete at CJ keep their own server
    checks; the table only decides whether they are shown.
16. The combined button appears only once one cancel and refund has ended as
    `declined` on this shop. Until then nothing proves the worker's token
    can cancel, and deleting at CJ first could leave a paid order with no CJ
    order and a cancel Shopify refuses.
17. The order run proves it still holds an order before it creates or pays
    at CJ. This changes the existing run: without it, a run that stalled for
    more than ten minutes could create or pay a CJ order for an order the
    owner is cancelling at that moment.

Decided while building, beyond the plan's text:

- No Cancel and refund button next to an order held as `refunded`, `on-hold`
  or `already-fulfilled`: Shopify has dealt with it, or will not let it be
  cancelled.
- Once an order's CJ order is known to be deleted or gone, the emails that
  tell the owner to check that CJ order are no longer sent for a held,
  queued or error order. They are kept for an order waiting for payment,
  sent or fulfilled, where a "gone" line is not enough to rest on.
- A press whose work fails after the order was taken answers "started", not
  an error: the order is `declining` and the 15 minute run goes on with it.
- A run that lost its order after creating at CJ (call 17) emails the owner,
  because a CJ order then exists that no run is watching.

Changed by the independent review of this branch (2026-12-19), each with a
test that failed first:

- **The customer is given no reason for a cancelled order, also a declined
  one.** The plan had the reply say "because the shop could not fulfil it"
  for every declined order. In this part the only way to `declined` is the
  owner's press, for any reason, and neither PawScout nor Shopify knows it.
- **Once the combined press has deleted at CJ, every answer and email says
  so.** A cancel that then fails used to be reported as "nothing was
  cancelled or refunded", with the delete nowhere in the sentence.
- **An hour after the cancel was sent, the owner is told only what was
  read:** that Shopify does not show the order cancelled (and whether it
  shows anything refunded), or that Shopify could not be read at all.

Not known until one real order has been cancelled this way: whether the
worker's token can use `write_orders` once it is granted; whether Shopify
accepts the cancel exactly as written; how fast Shopify shows an order
cancelled and refunded; what the net payment reads while a refund is
pending; which codes a refused cancel carries; whether it works on an order
paid through Managed Markets; whether Shopify gives the card fee back.

### 2026-12-31, Cancel and refund: the rehearsal, and how long a refund may take

Part 1b has been live since 2026-12-19. The permission `write_orders` was
granted on 2026-12-30, and the button was pressed for the first time that day,
on test order #1005 (GBP 11.99, Shopify's test mode in one browser session,
because the owner asked for no real card). Times are UTC.

| Time | What happened |
|---|---|
| 20:07:38 | The order arrived and was queued for its hour. |
| 20:08:51 | Cancel and refund was pressed: the order became `declining`. |
| 20:08:55 | CJ answered that it held no order. The cancel was sent. |
| 20:08:59 | Shopify's refund notice and cancel notice arrived. |
| 20:09:00 | Shopify did not show it refunded in full: `decline-waiting`. |
| 21:15:07 | More than an hour after the send, Shopify showed it cancelled, `PAID`, net paid GBP 11.99. It ended as `cancelled` with `refund-not-confirmed`, and the owner was emailed. |

The cancel passed. The ending did not: Shopify kept the refund pending, and an
hour is less than the up to 2 business days its help page gives.

What was decided (pull request 42, live since 2026-12-31 08:03):

- **A pending refund is waited for, up to 7 days after the cancel was sent.**
  This changes call 5 of the 2026-12-19 entry. Its hour, and its "two hours is
  the longest", now hold only while Shopify has not shown the refund as
  pending. Seven days is the builder's figure: 2 business days with a weekend
  and public holidays in between.
- **The order stays `declining`, marked `refund-pending`, and the owner is
  told once.** A refund that fails, or is not complete after the 7 days, ends
  as before, `cancelled` with `refund-not-confirmed`, and the email says which.
- **`declined` keeps its one meaning** (call 7): cancelled, and nothing left to
  refund. A pending refund is never called done.
- **A failed read during the wait ends nothing.** Before, it would have put an
  order Shopify had already cancelled back to `held`, with the button on it.

What the rehearsal settled of the list that ends the 2026-12-19 entry, on this
one test order:

| Question | Answer |
|---|---|
| Can the worker's token use `write_orders`? | Yes. |
| Does Shopify accept the cancel as written? | Yes. |
| How fast does Shopify show it? | The cancel within 3 seconds or so. The refund was still pending at the last read, 2026-12-31 05:41. |
| What does the net payment read while a refund is pending? | The full amount, with the order still `PAID`. |
| Which codes does a refused cancel carry? | Not known: nothing was refused. |
| Does it work through Managed Markets? | Not known. |
| Does Shopify give the card fee back? | Not known: a test order has no real fee. |

Not proven: an order that ends as `declined`, the new wait on any order, money
reaching a real card, and the emails as received. Until one order has ended as
`declined`, the combined button stays hidden (call 16) and nothing in part 1c
may cancel by itself.
