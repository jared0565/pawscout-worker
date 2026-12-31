# Order flow, parcel tracking and profit protection: design

Date: 2026-12-17. Status: APPROVED BY THE OWNER on 2026-12-17 ("go"), with the
second audit's changes. Building started with delivery 0 and part 1a (plan:
`docs/superpowers/plans/2026-12-17-order-flow-part-0-and-1a.md`); every later
part gets its own plan and its own go. An
independent reader has checked it, and the owner's answers to the four
questions that check left are in (decisions 10 to 13). On the owner's
instruction it was then audited a second time by two more independent readers:
one checked every statement against the code, one looked for ways it could
fail. Section 14 lists what that audit changed.

This replaces the draft `2026-12-16-order-tracking-design.md`, which covered
tracking only. The plan `docs/superpowers/plans/2026-12-16-order-tracking.md` is
NOT READY and is never to be executed; it is rewritten after this design is
approved.

Words used here: "the shop" is Active Paw on Shopify. "CJ" is the supplier, CJ
Dropshipping. "PawScout" is this worker. "The console" is PawScout's page inside
the Shopify admin. "A size" is one variant of a product.

## 1. What the owner asked for (verbatim)

1. "I need to have a proper tracking system designed end-to-end accessible by the
   shop owner. Links must also be provided and clickable if available."
2. "The switch to CJ App, was an unwanted click caused by me figuring out how to
   access the tracking history. This experience is the driving force for this
   update. Also, the order processing needs to be simplified as long as the set
   gates are all satisfied. i.e. 1. Order verified available and all financial
   calculations are accurate, shop must always gain net profit from any
   transaction. 2. Verified by Shopify that the order is fully paid and that the
   transaction is not fraudulent 3. Pawscout must then create further process if
   there is/are any 4. Must then send a notification email to the shop owner/or
   anyone assigned by the shop owner that a new order is ready for submission to
   CJ 5. Based on the setting/toggle PawScout may autoforward the order or wait
   for the human reviewer, which will click approved/Submit 6. then so on..."

## 2. What the owner decided on 2026-12-17

Quoted words are the owner's. Nothing in this list is reopened below.

| # | Decision |
|---|---|
| 1 | Net profit on one order is "this order's own money" (the owner's answer "A"): what the customer paid, less the tax in it, CJ's item price today, CJ's live delivery cost, and the card fee. Not the wider view that also counts adverts and overheads. |
| 2 | Step 3 of the brief means what happens to the order after Submit. "I find it hard to locate my orders in teh CJ dashboard, so it is a waste of time." |
| 3 | "Keep paying by hand now", and keep it a switch. |
| 4 | Two blockers: "how to locate the created order in the CJ dashboard" and "where to track the order. So maybe links will be of great help on this". |
| 5 | Two CJ accounts, both switchable, "default it to A for the meantime". A is the account PawScout's key belongs to. B is the account the owner's browser was signed in to. (The account numbers are kept out of this document: the repository is public.) |
| 6 | "Never surface any losing deal at all, only surface winning deals with the minimum net profit". There is no "approve anyway". |
| 7 | A paid order below the minimum is cancelled and refunded by PawScout itself, "but PawScout must endeavor harder to avoid the possibility of getting into this kinds of transaction. i.e. too low stock level in CJ inventory, etc." |
| 8 | Delivery cost is CJ's live cost plus a percentage, not the "allowed for" figure. "starting with 10% is fine, but run a further audit first before building". The audit is done (section 4). |
| 9 | Prevention: "option 2". Tighter stock rules, plus a nightly check of every item on sale against the same profit definition. An item that cannot clear the minimum is shown as sold out, never archived, the owner gets a note, and it returns by itself. |
| 10 | An order the owner makes inside the Shopify admin (a replacement, a goodwill order, a test) is never cancelled by PawScout for being below the minimum. It waits for the owner's Approve. Chosen from three options: "Wait for my Approve". |
| 11 | To pay #1004 at CJ by hand, the owner first had to confirm it inside CJ ("Yes, I had to confirm it"). So a **Prepare for payment** button is built. |
| 12 | The "CJ app" button is removed ("Remove it"). |
| 13 | The minimum profit per order starts at GBP 3 ("3 pounds"). It stays a setting. |

Everything else in this document is **my call**. Section 10 lists every one of
them in one place so they can be checked or corrected.

## 3. Why

- Finding order #1004 for a customer took a hand search across four places.
  While looking for its tracking history the owner clicked a mode button by
  accident, and PawScout stopped sending orders to CJ without anybody noticing.
- An order CJ has received is hard to find in CJ's dashboard, and nothing in
  PawScout links to it or to the parcel.
- Nothing between "the customer paid" and "CJ is paid" works out whether the
  order makes money. The one money check that exists compares CJ's delivery
  cost with a stored figure, and it stops good orders.

## 4. How it works today

Read from the code at commit `b71ae4e` and from the live database on
2026-12-17. One real order exists, #1004.

Today's flow: Shopify tells PawScout an order is paid. It is recorded and waits
60 minutes. Every 15 minutes PawScout takes the orders that are due and, for
each: reads Shopify again (paid, not cancelled, address, fraud), finds each
item at CJ, checks stock, asks CJ what delivery costs, creates the CJ order,
and either stops for the owner to pay (the live setting) or pays from the CJ
wallet. Later it writes the tracking number to Shopify and stops watching.

What the audit found (215 live CJ quotes, two independent code reviews,
database reads). Each line is the reason for a part of the design.

| # | Finding | Evidence |
|---|---|---|
| F1 | No profit is worked out for an order anywhere between payment and CJ being paid. | Code review of the whole order path |
| F2 | The order record keeps the order total, its currency, and each line's unit price and quantity. Tax, discount, delivery charged and the payment fee are not kept. | `orders` table columns, read live; `src/fulfil.ts` 100 to 107 |
| F3 | CJ's own bill is never read. CJ's answer to "create order" carries it (`orderAmount`, `productAmount`, `postageAmount`), and so does CJ's order record. | CJ's API documentation; `src/cj.ts` reads only the order id |
| F4 | The delivery check compares CJ's live cost with what was "allowed for": the stored route rate per unit (on a UK order, the line's own stored figure when that is higher), plus 25% and USD 1. On last night's quotes it would have stopped 9 of 56 non-UK cases that the customer's delivery charge fully covered. | `src/fulfil-run.ts` 98 to 131 and 755 to 827; audit arithmetic |
| F5 | CJ's live quote equalled the figure stored 22 hours earlier on all 14 items shipped from China. Delivery cost is stable from day to day, so 10% is a fair margin. | Live quotes, 2026-12-17 03:25Z |
| F6 | Stock before booking is the size's stock added up across ALL CJ warehouses, though the order ships from one. If the stock read fails, the order goes ahead. PawScout's reading of that answer also drops every size with no stock, so a size CJ has none of reads as "not known", and the order goes ahead too. | `src/fulfil-run.ts` 701 to 710; `src/cj.ts` 549 to 581 |
| F7 | In the nightly stock sync, a size missing from the stock figures is given the stock of the product's best-stocked size. The sync's second stock reading, used when the first shows no stock at all, drops every size with zero stock. That is PawScout's own reading of CJ's answer, not CJ. | `src/jobs.ts` 483 to 500 and 564; `src/cj.ts` 562 |
| F8 | The 15 minute low-stock re-check covers only a product whose stock is exactly 10: a product is paused below 10 and watched at 10 or under. It is watching nothing today. | `src/jobs.ts` 91 and 501; `src/tenant-store.ts` 1888; live read |
| F9 | Fraud: Shopify's "cancel" verdict stops an order, and "investigate" stops it only above GBP 40. A missing verdict lets it through with nothing recorded, and Shopify's "no recommendation" answer lets it through recorded as low risk. The fraud check is skipped once a CJ order exists, and after the owner releases an order from a fraud hold. An order above GBP 100 is held, checked once, when it arrives. Letting an unreadable verdict through was chosen on purpose in October (recorded decision D2): holding on every hiccup "trains an operator to rubber-stamp holds". | `src/fulfil.ts` 9 to 31 and 148; `src/order-gate.ts` 98 to 102; `src/fulfil-run.ts` 624; `docs/decisions/0002-money-loop.md` 61 to 74 |
| F10 | PawScout creates the CJ order with CJ's "create only" option. CJ's documentation says this does no "add-to-cart, or order confirmation", and that an order becomes "UNPAID" (waiting for payment) only after it is confirmed. PawScout's email links to CJ's list of orders waiting for payment. Where an unconfirmed order shows in CJ's dashboard is not documented. | `src/cj.ts` 637 to 640; CJ documentation, read 2026-12-17 |
| F11 | PawScout's key belongs to one CJ account (A). The owner's browser was signed in to another (B). An order made by PawScout is not in the account the owner was looking at. | Seen earlier on 2026-12-17; not read again for this document |
| F12 | Manual, CJ app and Create-only each change on ONE click. Only "PawScout auto" asks for a second click. After the accidental click of 16 December the mode read "CJ app". In that mode, and in Manual, orders are still recorded and watched, but none is sent to CJ. Manual is the documented off switch. Today the mode reads "PawScout auto" with Create-only on. | `src/console/views/ops.ts` 14 to 17; `src/console/page.ts` 813 to 833; `docs/RUNBOOK-ORDERS.md` "The off switch"; handover 2026-12-16; live read 2026-12-17 |
| F13 | PawScout cannot cancel or refund. It has no permission to change orders (`read_orders` only) and no code for it. Staging has no shop, so a first cancel can only happen on the live shop. | `shopify.app.toml` 26 (the live grant is the app version in Shopify's developer dashboard); `wrangler.toml`; code review |
| F14 | For an order cancelled before dispatch, the inbox's order-status reply would say it is "being prepared". It reads the fulfilment status only. | `src/inbox/agents/order-status.ts`; `src/shopify-orders.ts` |
| F15 | Prices are raised as well as lowered automatically, by the hourly pricing job (108 live raises on record, the latest on 15 December). An item that job cannot make profitable is flagged and stays on sale. | `profit_actions` table, read live; `src/profitability.ts` |
| F16 | Every discount code PawScout creates is a percentage off everything, with no check of what profit is left. PawScout's records hold three affiliate codes at 5% and one at 10%; whether any is still live in Shopify was not checked. Order #1004 was bought with 15% off. A storewide sale code can be set anywhere from 1% to 90% off. | `src/affiliate-discounts.ts`; `src/recurring-events.ts`; `src/storewide-event.ts` 37; database read earlier on 2026-12-17 |
| F17 | Parcel tracking stops the moment the tracking number is written to Shopify. Only the number is kept. The console shows it as plain text. | `src/fulfil-run.ts` 1082 to 1165 |
| F18 | The tracking step would write a tracking number to Shopify, which emails the customer, even when CJ shows the order cancelled. Whether CJ ever returns a number on such an order is not known. | `src/fulfil-run.ts` 1118 to 1127 |
| F19 | The shop is not VAT registered, so no tax sits inside its prices. The hourly pricing job still takes a sixth of every price as tax (20% VAT counted as inside the price). | `src/sales-invoice.ts` 16 (the owner's statement of 2026-12-01); `src/profitability.ts` 51 and 303 |
| F20 | **A live fault.** CJ's own name for the delivery channel (order #1002's was "CJPacket Ordinary") is written to Shopify as the carrier, with the customer notified, and the inbox's order-status reply repeats it. Any web link CJ returns is kept for the customer. The standing rule is that the supplier is never named to a customer. What was written for #1004 was not checked. | `src/fulfil-run.ts` 403 and 1126; `src/inbox/agents/order-status.ts` 109; `src/tracking-link.ts` 29 to 33 |
| F21 | **A live fault.** "Save alert email" also sends the mode, taken from the page. The page holds "Manual" until the orders list has been loaded with Refresh. So saving the email on a freshly opened page switches the live mode to Manual, and the message only says the email was saved. The same press also writes the address that is hard-coded in the box over the stored one, because the stored address is filled in only by Refresh. | `src/console/page.ts` 795, 851 and 946 to 948; `src/console/views/ops.ts` 21 and 24; `src/index.ts` 1369 to 1386 |
| F22 | Release, Hold and Cancel on an order row each act on one click, on an order in any state. Cancel changes PawScout's record only: the Shopify order stays open and paid. | `src/console/page.ts` 1003; `src/index.ts` 1910 to 1918 |
| F23 | When an order stops for stock, the email to the owner prints CJ's raw error text, and when the size cannot be identified every size of the product is set to zero. | `src/fulfil-run.ts` 1034 to 1057 |
| F24 | A cancel or refund in Shopify reaches PawScout three ways: Shopify's cancel notice, its refund notice, and PawScout's own re-read every 15 minutes. Each acts by itself. A refund on a waiting order holds it as "refunded"; on an order with a CJ order it emails the owner to decide. A cancel on an order with a CJ order emails "do NOT pay". A CJ order id, once recorded on an order, cannot be cleared. | `src/order-cancel.ts` 62 to 113, 209 to 220 and 285 to 287; `src/fulfil-run.ts` 1251 to 1255; `src/tenant-store.ts` 1227 |
| F25 | PawScout's own invoices from the inbox are Shopify draft orders that a customer pays. So an order "made in the admin" is not always the owner's own. | `src/shopify-drafts.ts` 10 to 24 |
| F26 | Orders from the US and Canada run through Shopify's Managed Markets, which has its own fees; PawScout has never read them. The payment fee PawScout assumes is a bare 2.5%, with no fixed part per payment. | `src/shipping/us-price-list.ts` 3 to 7 (a note of 2026-07-07; whether it is still so was not checked); `src/types.ts` 320 |
| F27 | The owner-alert path sends at least once, not exactly once, and its retry rebuilds a fixed "do not pay" text: the original wording is not kept. | `src/order-alert.ts` 213 to 251 and 290 |

Profit on today's catalogue, by the owner's definition, one unit to a UK
address: no tax (F19), last night's live CJ delivery cost plus 10%, the
exchange rate with its safety margin, a payment fee of 2.5%. 25 items are on
sale. The lowest profit on any item is GBP 5.23 at full price, GBP 4.35 with
10% off, GBP 3.88 with 15% off and GBP 3.30 with 20% off. So against the
minimum of GBP 3 (decision 13) nothing on sale fails at full price or with a
discount of up to 20%. With 30% off the lowest is GBP 2.13. Seven make less
than GBP 6 at full price. These are a
snapshot, and they treat each product as its cheapest size. They leave out any
fixed part of the payment fee and any affiliate commission, so the true
figures are a little lower. Figures given to
the owner earlier on 2026-12-17 were lower, because they took 20% tax off
every price; that was wrong for this shop.

Not proven: CJ quotes GBP 0 delivery for items in its UK warehouse sent to a UK
address (11 of the 25). No such order has ever been placed, so no bill has ever
confirmed it.

## 5. Goals, limits, and what must never happen

### Goals

1. An order goes to CJ only when it is in stock, paid, not flagged as fraud,
   and makes at least the minimum profit. The owner never has to work any of
   that out.
2. The owner, and anyone the owner names, is told by email when an order is
   ready for CJ. One switch decides whether it goes on by itself or waits for
   Approve.
3. Once an order is at CJ, the owner can find it and pay it from a link, and can
   see where the parcel is, in one place, with clickable links.
4. A paid order that cannot make the minimum is cancelled and refunded without
   the owner doing anything, and the customer is told.
5. PawScout keeps such orders from happening: items that cannot make the
   minimum, and sizes CJ is nearly out of, are not on sale.
6. No setting that changes how orders are handled can change on a single click,
   or as a side effect of saving something else (F21).
7. One switch position stops everything at once, as Manual does today.

### Not in this work

- Telling the customer about parcel progress ("delivered", "delayed"), or a
  tracking page on the storefront.
- Writing "delivered" back to Shopify. It can email the customer again.
- Splitting one order across two CJ warehouses. Such an order is held, as today.
- Excluding single items from a discount code. A discount that makes an item
  unprofitable takes that item off sale while the code is live.
- Placing an order at CJ entirely by hand, outside PawScout.
- Changing how prices are set. The hourly pricing job is left as it is.
- Proving payment from the CJ wallet. That switch position stays as it is.
- Changing which CJ country an order ships from.
- CJ's tracking webhook, tracking aggregators, and carrier APIs.

### Must never happen

- CJ is paid for a customer's order below the minimum profit.
- A customer's order below the minimum is offered for approval. (The one
  exception is the owner's own order, decision 10 and 7.3.)
- A customer is refunded while a CJ order for the same purchase is paid, or may
  be paid, without the owner being told and deciding.
- An order is cancelled and refunded before CJ has been asked whether it holds
  an order for it.
- An order is cancelled automatically on one reading. It takes the same failing
  sum on two runs.
- An order is cancelled because a question could not be answered. "CJ did not
  answer" and "Shopify did not answer" always mean wait.
- PawScout deletes an order at CJ without the owner's press.
- A refund is assumed. It is read back from Shopify, and the owner is told if
  it cannot be confirmed.
- A live product is archived, unpublished or deleted by any of this.
- The supplier's name, its links or its tracker reach a customer.
- A customer's name, address, email or phone is written to an order trail, a
  new table or an owner email.
- A parcel is called delivered on a guess.
- The same alert is sent twice for the same order and the same problem (the one
  daily reminder list apart).
- An em dash or en dash in code, text or documents.

## 6. Approaches considered

### Where profit is judged

| | Approach | For | Against |
|---|---|---|---|
| A | When prices are set only (today) | Already built. | A price set last week says nothing about today's cost, a discount code, or a basket. Finding F1. |
| B | **On every order, before CJ is sent anything** (the owner's gate 1) | Judges the real order: real discount, real basket, today's CJ prices. | Runs after the customer has paid, so a failure means a refund. |
| C | **Every night, for every item on sale** (the owner's "option 2") | Stops most failing orders before a customer can place them. | One unit per item only, so it cannot see baskets. |

**B and C together, chosen by the owner.** C keeps B's refunds rare. B is the
guarantee.

### What happens to a paid order below the minimum

| | Approach | Why not |
|---|---|---|
| A | **Cancel and refund automatically** | Chosen by the owner (decision 7). |
| B | Hold it for the owner to decide | The owner: "Never surface any losing deal at all". |
| C | Fulfil it at a loss | Against gate 1 of the brief. |

### The delivery cost used in the check

| | Approach | For | Against |
|---|---|---|---|
| A | Compare CJ's live cost with a stored "allowed for" figure (today) | Built. | The stored figure is one light sample size per route. It stops good orders (F4) and says nothing about profit. |
| B | **CJ's live quote plus 10%, inside the profit sum** | Chosen by the owner. The audit found no day-to-day drift (F5). | A quote is still not a bill. |
| C | **CJ's own bill on the order it has just created, before anything is paid** | The true figure. Also settles the unproven UK-warehouse cost on the first real order. | Exists only after a CJ order has been created. |

**B first, then C as the last check before any money moves (my call).** B
decides whether the order is offered at all. C catches the case where the bill
differs from the quote.

### How the owner approves

| | Approach | For | Against |
|---|---|---|---|
| A | **A button in the console; the email links to it** | Only a signed-in owner can press it. The checks are run again at the press. | One more click than a link. |
| B | A link in the email that approves when opened | One click. | Mail scanners and previews open links. Anyone the email is forwarded to could approve. |

**A (my call).**

### How a parcel is followed

| | Approach | For | Against |
|---|---|---|---|
| A | **Keep reading CJ's order record on a schedule** | Proven on #1004 through to "delivered". Uses what exists. A missed read is simply repeated. | Three coarse stages. No delivery time. |
| B | CJ's tracking webhook | Finer stages, pushed within minutes. | A new public address. A failed push is never resent, so A is needed anyway. Untested. |
| C | A tracking aggregator | One feed for every carrier. | Paid. 17track already shows "Not found" for Royal Mail numbers. |
| D | Each carrier's own API | The most exact. | One integration per carrier and market. |

**A (my call; the owner called this approach fine on 2026-12-16).** CJ's
tracking lookup is probed read-only first, because it may give a real delivery
time. B can feed the same table later.

### What the nightly check does to an item that fails

| | Approach | Why |
|---|---|---|
| A | **Shown as sold out, kept in the catalogue** | Chosen by the owner (decision 9). The page, its address and its search ranking stay. |
| B | Archive it | Forbidden by the owner's standing rule: a live product is never archived. |
| C | Flag it and leave it on sale (today) | Leaves the failing order possible. |

## 7. The design

### 7.1 The flow

```
Customer pays in Shopify
   |
Recorded. Waits 60 minutes (time for the buyer to change or cancel).
   |
CHECKS, every 15 minutes until each one has an answer
   1. Shopify: paid in full, not cancelled, not refunded, not changed, address complete
   2. Shopify: the fraud verdict
   3. CJ: every item in stock at the warehouse it ships from
   4. Money: profit on this order, at CJ's prices now, is at or above the minimum
   |
All four pass: READY FOR CJ. Email to the people on the list.
   Switch "Forward to CJ" on Automatically: goes on at once.
   Switch on After I approve: waits for Approve in the console.
   Switch on Paused: nothing is checked, sent, cancelled or emailed. Orders wait.
   |
AT CJ: order created, unpaid. CJ's own bill is checked against the minimum.
   |
PAYMENT
   Switch "Who pays CJ" on I pay by hand: email with the CJ account, the CJ order number and the link.
   Switch on PawScout pays: paid from the CJ wallet, and you are told.
   |
PAID (seen in CJ's record, or you press "I paid this")
   |
PARCEL: label made, in transit, delivered. Shown on the Tracking card.

Profit below the minimum at check 4, on two runs in a row, with nothing at CJ:
   cancelled and refunded automatically, the customer told by Shopify, you told.
Profit below the minimum on CJ's bill (a CJ order now exists):
   listed under "Needs you" with one button: Delete at CJ, cancel and refund.
A check that cannot be answered:
   wait, try again every 15 minutes, tell you after the 4th failure in a row.
Any other stop (out of stock, fraud, address, no delivery route):
   listed under "Needs you" with the reason and the buttons that apply.
```

### 7.2 Check 3: in stock

**Which warehouse.** PawScout tells CJ a country to ship from, not a single
warehouse. The country is chosen per product, by the rule the order path uses
today: the product's recorded origin, and without one, the UK when the UK has
at least the stock floor, else the best-stocked country. A product with a
stored warehouse record has it looked at again every night as stock moves; one
without is chosen from live stock when the order is placed. It does not depend
on the size or on where the customer is. **This work does not change that rule (my call).** Everywhere in
this document, "the warehouse it ships from" means that size's stock in that
country, with CJ's warehouses inside the country added together.

- For each line, CJ's stock for that size **at the warehouse the order will
  ship from** must cover the quantity ordered. Today it is the total across all
  warehouses (F6). The same CJ call already returns the per-warehouse figures.
- CJ's answer must name the size. Named with enough: pass. Named with too few,
  or with none: out of stock. Not named, or no answer at all: wait. Today a
  size that is not named, and an answer that cannot be read, both mean go
  ahead (F6).
- Short of stock: parked as out of stock, as today. (Today such an order's
  status reads "error", and the inbox's reply to the customer depends on that
  word, so the status is kept.) That size is set to zero in the shop at once
  and the owner is emailed, as today. Changed: the email uses PawScout's own
  words and no longer prints CJ's raw text, and it says which sizes were set to
  zero (F23). New: the parked order offers **Cancel and refund**.
- Items from more than one warehouse: held, as today.
- The check is repeated whenever nothing exists at CJ yet, including at the
  moment of Approve.

### 7.3 Check 4: the money

**The sum.** All in pounds.

```
profit = paid
       - tax
       - duties
       - CJ cost
       - payment fees
       - affiliate commission
```

| Figure | Where it comes from |
|---|---|
| paid | Shopify, read at the time of the check: everything the customer paid for this order, delivery included, after discounts, in the shop's currency |
| tax, duties | Shopify's own figures on the same order; "duties" includes any import fees Shopify collected with them. The shop is not VAT registered (F19), so on a UK order this is normally nothing. |
| CJ cost, first check | For each line, CJ's price for that size read now, times the quantity. Plus CJ's live delivery quote for the whole basket to the order's country, times 1.10. In US dollars, turned into pounds. |
| CJ cost, second check | CJ's own total on the order it has just created (F3) |
| dollars to pounds | The exchange rate and safety margin already set for pricing (0.78 and 2% today). One rate for pricing and for this check. |
| payment fees | The fee Shopify recorded on the order's payment, when it has one. Whether Shopify records it at once is not known, so a missing fee means wait, for up to 2 hours after payment. After that, or for a payment Shopify records no fee for, PawScout's own rate plus a fixed amount per payment is used, and the sum says "fee estimated". The rate is 2.5% today and there is no fixed amount (F26). The fixed amount is a new setting; both are set from the fee Shopify recorded on #1004, which part 1a reads. |
| affiliate commission | Only when the order used an affiliate's code: the commission that order earns the affiliate. **My call:** the owner's definition did not name it, but it is money this order itself causes to leave. |

**The rule.** Profit at or above the minimum passes. The minimum is one setting
for the whole order, however many items it holds. It starts at GBP 3
(decision 13).

| Result | What happens |
|---|---|
| At or above the minimum | Passes. |
| Below the minimum | The ending in 7.8. Never offered for approval. |
| Cannot be worked out: Shopify or CJ did not answer, or a figure is missing | Wait and retry every 15 minutes. The owner is told after the 4th failure in a row, and the order is listed under "Needs you" as "cannot be checked", with **Check again** and **Cancel and refund**. Never cancelled automatically. |

**A figure that cannot be right counts as no answer.** A CJ item price of
zero, a CJ bill of zero, or a missing figure is never used as a cost. CJ is
known to return a false zero for a delivery service that does not carry the
parcel (`src/cj.ts` 526 to 530). A delivery quote of zero is accepted only
for an item sent within one country (CJ's UK warehouse to a UK address), which
is how CJ quotes it today; the bill check (7.7) is what confirms it.

**Orders outside the UK.** US and Canada orders run through Shopify's Managed
Markets, whose fees PawScout has never read (F26). Until part 1a has recorded
the money of one real order from a market and the owner has looked at its sum,
an order from that market is never forwarded or cancelled automatically. If it
passes, it waits for Approve, marked "first order from this market". If it
fails, it is listed with the Cancel and refund button. **My call.**

**Kept.** Every figure of the sum is stored with the order and written to its
trail, so the owner can open any order and see the sum. The order record gains
the money facts it lacks today (F2). No personal data.

**Replaces** the "allowed for" comparison and its hold (F4). The route rate
stays where it is used for pricing and for the delivery charge at checkout. The
trail line that records the delivery quote keeps a form the inbox can still
read for delivery times, for old orders and new ones.

**The order was changed after payment.** If the items Shopify shows now differ
from the ones PawScout recorded, the order is held as "changed in Shopify". The
sum would otherwise mix two different baskets. **My call.**

**An order the owner made on purpose (decision 10).** A free replacement for a
lost parcel, a goodwill order or a test order is below the minimum by design.
Such an order is never declined by PawScout. When it is below the minimum it
waits for Approve, marked "your own order, below the minimum", whatever the
forwarding switch says, and its email says the same. Every other check still
applies to it. The exemption holds all the way: at the press of Approve the
sum is shown as it stands and the second click approves that sum, and at the
CJ bill check (7.7) the order goes on unless CJ's bill makes the profit lower
than the sum the owner approved, in which case it waits for Approve again with
the new sum.

**Which orders count as the owner's own (my call).** "Made in the admin" is
not enough: PawScout's own inbox invoices, and any invoice the owner emails
from the admin, are made in the admin and then paid by a customer (F25). So an
order is the owner's own when both are true: Shopify says it was made in the
admin, and no customer payment by card or wallet was taken for it (it is
free, or the owner marked it paid by hand). An order on which the customer
paid nothing at all is treated the same way wherever it was made: there is
nothing to refund, so it is never cancelled automatically. Every other order
follows decision 6 with no exception, including an invoice a customer paid.

### 7.4 Checks 1 and 2: paid, and not fraudulent

Check 1 is today's and is kept: the order exists, is not cancelled, is paid in
full, is not refunded in part or in full, is not already fulfilled or on hold
in Shopify, and has a complete address.

Check 2 is tightened (F9). **My call.** This reverses recorded decision D2 of
October, which let an order through when no verdict could be read, so that
routine holds would not train the owner to approve without looking. The
reason for reversing it is the brief's own gate 2: "Verified by Shopify ...
that the transaction is not fraudulent". No verdict is not a verification.
D2's worry is met another way: the real verdicts are recorded first (last
bullet below), and the rule is settled from them before it acts. The decision
record gets an entry saying so when this is built.

| Shopify's fraud verdict | Today | New |
|---|---|---|
| Accept | Goes | Goes |
| Investigate | Goes up to GBP 40, held above | Always waits for Approve, with the verdict shown, even when forwarding is automatic |
| Cancel | Held | Held. The owner can release it on purpose, or Cancel and refund. |
| Shopify answered and gave no verdict | Goes, with nothing recorded or recorded as low risk | Waits for a verdict for up to 2 hours after payment. Then waits for Approve, marked "Shopify gave no fraud verdict". |
| Shopify did not answer | Waits and is tried again, as every unanswered check | The same. Never turned into an approval by time alone. |

Also:

- The verdict is read again every time PawScout itself is about to pay CJ.
  Today it is skipped once a CJ order exists. An order the owner released from
  a fraud hold is not stopped again by the same verdict.
- An order above GBP 100 always waits for Approve. Today it is held. The figure
  becomes a setting.
- Shopify's verdict is recorded exactly as given, on every order, from part 1a
  (section 8). Today's record cannot tell "accept" from "no recommendation"
  (F9), so what this shop's ordinary orders read is not known. If they read
  "no recommendation", the last row of the table changes to "goes", and only
  Investigate and Cancel stop an order. Otherwise forwarding could never be
  automatic. This is settled from the recorded verdicts before part 1c is
  planned.

### 7.5 Ready for CJ, the email, and Approve

An order that passes all four checks becomes **Ready for CJ**.

**The email** goes to every address on a list the owner keeps in the console
(up to five). Two alert addresses exist today, one for orders and one for the
inbox, and they can differ; the list starts with the one order emails go to
today. If a send fails, the retry rebuilds the email from the stored sum:
today's retry sends a fixed "do not pay" text instead (F27). It carries the order
number, the items and quantities, the profit sum, a link to the order in
Shopify, and a link that opens PawScout's Orders view. It carries no customer
name or address.

```
Subject: Order #1012 is ready for CJ

Order #1012 passed every check.

  1 x Dog cooling mat, size M

  Customer paid          GBP 24.99
  Tax                    GBP  0.00
  CJ items               GBP  8.11
  CJ delivery, plus 10%  GBP  5.20
  Payment fee            GBP  0.62
  Profit                 GBP 11.06   (minimum GBP 3.00)

It is waiting for your approval.
Open PawScout orders:  <link>
Order in Shopify:      <link>
```

When forwarding is automatic, the last lines say instead that the order has
gone to CJ, and give the pay link from 7.7. Things that happen in the same run
are told in one email, not two.

**Approve** is a button in the console, pressed twice within 8 seconds like
"I paid this" today. At the press, all four checks are run again, and the
result is shown at once: gone to CJ, or stopped and why. A customer's order
that now fails check 4 is not approved; it takes the path in 7.8. The owner's
own order is the exception described in 7.3.

An order waiting for Approve also offers **Hold** and **Cancel and refund**.
One reminder a day lists the orders still waiting for Approve, for payment, or
for the owner's confirmation of a cancel and refund.

### 7.6 The switches

Two switches replace Manual, CJ app, PawScout auto and Create-only. A third
arrives with the second CJ account (7.14).

| Switch | Positions | Today's setting becomes |
|---|---|---|
| Forward to CJ | **Automatically**, **After I approve**, or **Paused** | PawScout auto becomes Automatically. Manual and CJ app become Paused. Live today (read 2026-12-17): Automatically. |
| Who pays CJ | **I pay by hand**, or **PawScout pays from the CJ wallet** | Create-only on becomes I pay by hand. Live today: I pay by hand. |
| CJ account | **A**, or **B** (each shown with its own account number) | A |

So on the day this goes live, nothing changes in what happens to an order
except the new checks.

**Paused is the off switch.** Manual is the documented off switch today
(`docs/RUNBOOK-ORDERS.md`, "The off switch"), and it is kept under a plainer
name. While paused, nothing is checked, sent to CJ, cancelled, refunded or
emailed as ready. Orders are recorded and wait. PawScout still watches orders
that already have a CJ order, and still tells the owner about a cancel or a
refund in Shopify, exactly as Manual does today. **My call:** the first
version of this design turned Manual into After I approve, which would have
left no position that stops automatic cancels.

Guards (F12, F21), for every switch:

- A change needs a second, confirming click within 8 seconds.
- Each switch is saved by its own request. Saving anything else (an email
  address, the invoice details) can never change a switch (F21).
- Each change is recorded with its time, and the console shows it beside the
  switch ("last changed 16 December 22:28").
- A change never touches an order that is already at CJ. "Who pays CJ" and the
  CJ account are written on the order when its CJ order is first attempted, and
  that order keeps them whatever the switches say later.
- Turning forwarding to Automatically says first how many orders are waiting
  only because of the switch, because they go to CJ on the next run. An order
  that must wait for Approve for its own reason (a fraud verdict, above GBP
  100, the owner's own order, a first order from a market) keeps waiting.
- Number settings are bounded so a slip of the keyboard cannot cancel orders:
  minimum profit GBP 0 to 20, exchange rate 0.50 to 1.20, delivery margin 0%
  to 50%. A value outside the range is refused.

The "CJ app" position is removed (decision 12). It made PawScout stand aside
for CJ's own Shopify app, which the project's record of 2026-10-08 says was
uninstalled from the shop. With both running, an order would be placed at CJ
twice.

### 7.7 At CJ

1. **Create.** As today: the order is created at CJ unpaid, on the delivery
   channel CJ quoted, under the order number PawScout gives it. That number is
   Shopify's long internal id for the order, not "#1012". The CJ account and
   the "Who pays CJ" position are written on the order BEFORE the first
   attempt, so a failed attempt followed by a change of switch can never
   create a second order in the other account.
2. **Check CJ's bill.** CJ's total for the order is read from its answer, or
   from its order record if the answer lacks it. The profit sum is run again
   with that total in place of the estimate.
   - Passes: go on.
   - Below the minimum: nothing more is done at CJ, no pay email is sent, and
     the order is listed under "Needs you" as "CJ's bill is higher than its
     quote: below the minimum", with the sum and one button, **Delete at CJ,
     cancel and refund**. The owner is emailed once. Pressed (two clicks), it
     deletes the CJ order, reads CJ back until it shows the order gone, and
     only then runs the ending in 7.8. If CJ does not show it gone, nothing is
     refunded and the row says what CJ showed.
     PawScout does not delete at CJ by itself, here or anywhere: a delete
     cannot be undone, and the decision record says "the owner asked for a
     button" (`docs/decisions/0002-money-loop.md`, 2026-10-09). **My call:**
     this one case of decision 7 waits for a press. It needs CJ's bill to
     differ from CJ's own quote by more than the 10% margin, so it should be
     rare.
   - The owner's own approved order: see 7.3.
   - The bill cannot be read, or reads zero: nothing more is done at CJ. It is
     retried on the next run, and the owner is told after the 4th failure.
3. **Finding it at CJ.** The order is left exactly as CJ creates it, as today.
   PawScout does NOT confirm it at CJ by itself. The reason: an unconfirmed
   order can still be deleted from the console when a customer cancels before
   it is paid ("Delete at CJ", built 2026-10-09). CJ's API refuses to delete a
   confirmed order, and no API call that cancels one was found, so each such
   cancellation would have to be done by hand inside CJ's dashboard
   (`docs/decisions/0002-money-loop.md`, entries of 2026-10-09).
   What is added instead: the email and the console row name the CJ account
   that holds the order (F11), the amount CJ will charge, and every number CJ
   holds for the order, each labelled: CJ's own order number (it starts "SD"),
   CJ's numeric id, and the order number PawScout gave it. Which of these CJ's
   dashboard search finds has never been checked. It is settled on #1004,
   which sits in account A today, and that number is then shown first.
   The owner had to confirm #1004 inside CJ before it could be paid
   (decision 11). So the row of an order waiting for payment carries a button,
   **Prepare for payment**. Pressed when the owner is ready to pay, it does
   CJ's two confirmation steps (add to cart, confirm), reads the order back,
   expects CJ's status "UNPAID", and says what CJ answered. Those two calls
   are documented by CJ and have never been run by PawScout, so their first
   use is with the owner watching. If CJ refuses, the order stays as it was
   and the owner confirms it inside CJ as before: no worse than today. If only
   the first of the two steps takes, CJ shows the order "in cart"; the row
   says so and the button can be pressed again to finish.
   After a successful press PawScout reads the amount CJ now asks and compares
   it with the bill it checked. If it is higher and the profit would fall
   below the minimum, the row and an email say so before anything is paid: do
   not pay, cancel it inside CJ.
   After a successful press the order can no longer be deleted from the
   console, and the row says so before the press. The button does not appear
   when "Who pays CJ" is on PawScout pays.
4. **Pay.**
   - *I pay by hand.* The same email and console row carry a link to that
     account's order list at CJ, and a link to the order in Shopify. No link to
     the single order inside CJ is known to work. If one is found on the first
     real order, it is added.
   - *PawScout pays.* Today's payment step, with every protection it has now:
     Shopify is read again just before paying, an order that may already have
     been paid by hand is never paid again, and a short wallet turns into "pay
     by hand". This position has never paid a real order, and CJ's own notice
     points orders created this way at a newer payment call than the one
     PawScout uses (`docs/decisions/0002-money-loop.md`, 2026-10-08). Proving
     it needs a real payment and is not part of this work. The switch stays,
     and the console says "never yet run on a real order" when it is turned on.
5. **Payment seen.** On every run PawScout reads CJ's record for each order
   waiting for payment. When CJ shows a payment date, PawScout records it,
   stops asking, and shows "Paid at CJ on 18 December". **I paid this** stays,
   for when the owner wants to say so before CJ's record shows it. An order
   paid by hand keeps every watch it has today (cancellation in Shopify,
   address change, tracking). CJ's payment date has never been seen filled
   in: part 1a reads it on #1004, which was paid by hand, before this step is
   built on it.
6. **What the same read also notices.**
   - CJ shows the order deleted or cancelled while the shop's order is live:
     listed under "Needs you" as "the CJ order is gone", with Release (to
     create it again) and Cancel and refund.
   - The owner pressed "I paid this" and, 24 hours later, CJ still shows no
     payment: one email asks the owner to look. Nothing else changes.
   - Paid at CJ, and no tracking number after the processing days plus slack
     (7 days today): the parcel alert in 7.11.
   - The row always shows CJ's own status word for the order, so a step back
     is visible (order #1002 went from waiting for payment back to "in cart"
     after the owner acted inside CJ).

### 7.8 The ending for an order below the minimum

Named **Declined** in the console.

**When it runs by itself.** Only when every line below is true. If any is not,
the order is listed under "Needs you" as "Below the minimum, to be cancelled
and refunded", with the sum and one button, **Cancel and refund**, and no
Approve.

- The sum was below the minimum on two runs in a row, at least 15 minutes
  apart, each from fresh figures. One bad answer from CJ cannot cancel an
  order.
- None of CJ's figures in the failing sum is more than 50% above the figure
  PawScout stored at the last nightly sync, where one is stored. A jump like
  that is far more likely a bad answer than a real price.
- CJ has been asked whether it holds an order for this purchase, and has
  answered that it holds none, or only a deleted one (step 2).
- It is a customer's order, the customer paid something, and it is from a
  market whose money has been proven (7.3).
- Fewer automatic cancels than the daily limit have happened in the last 24
  hours. The limit is a setting and starts at 1, so each of the first
  automatic cancels is seen by the owner before the next can happen.
- "Below-minimum orders" is on Automatically, and "Forward to CJ" is not
  Paused.

**The steps.**

1. The order is marked as being declined, with the sum that failed, in its
   trail. From this moment it is never forwarded and never offered for
   approval, and every action but the ones this ending offers is refused.
2. **CJ is asked first.** PawScout looks the order up at CJ by its order
   number, in the account written on the order, or in every account it holds a
   key for when none is written. It does this even when PawScout's own record
   shows no CJ order: a create call that failed, or a run that died, can leave
   an order at CJ that PawScout never recorded (order #1002 was one).
   - CJ holds none, or shows it deleted: go on.
   - CJ holds a live one: PawScout does not cancel by itself. The order is
     listed with **Delete at CJ, cancel and refund** when CJ shows it unpaid
     and not yet confirmed. Otherwise the row says plainly that CJ holds an
     order that may be paid, for the owner to settle at CJ first.
   - CJ does not answer: wait.
3. Shopify is read again. If the order is already cancelled or refunded, that
   is recorded and nothing more is done.
4. PawScout cancels the order in Shopify with a full refund to the customer's
   original payment method, and asks Shopify to send the customer its own
   cancellation email. The reason given to Shopify is "other". A staff note,
   which customers cannot see, says why. PawScout does NOT ask Shopify to put
   the stock back: that would add units on top of a size PawScout is holding
   at zero. PawScout writes the right quantities itself in step 9.
5. PawScout reads the order back until Shopify shows it cancelled and refunded
   in full. Only then is it **Declined**, and the owner gets one email: the
   order, the sum, and the confirmation.
6. If that is not confirmed within an hour, the owner is told to look at the
   order in Shopify, with the link, and it is listed under "Needs you" until
   confirmed.
7. Every step can be repeated safely, and each takes the order for itself
   before acting, so two runs, or a run and a button press, cannot both act. A
   run that dies part way is picked up by the next one, which starts again at
   step 2.
8. **PawScout's own cancel comes back to it** as Shopify's cancel notice, its
   refund notice, the check 1 read and the 15 minute re-read (F24). Each of
   those recognises an order PawScout is declining or has declined, records
   what it saw, and does nothing else: no "cancelled in Shopify" written over
   the ending, no "refunded" hold, no "do NOT pay" email. A CJ order that was
   deleted and confirmed gone counts as no CJ order in every email.
9. The stock of the items in the order is written again from CJ's figures. If
   one unit of a size, at full price with no discount, is itself below the
   minimum, that size is held at zero (the hold in 7.12) until it clears or
   the owner releases it. If the order failed only because of a discount or
   the basket, nothing is taken off sale, and the owner's email names the
   cause.
10. A declined order earns no affiliate commission.

**What the customer is told.** Shopify's cancellation email. If they write in,
the inbox's order-status reply says the order was cancelled and refunded in
full on that date, and that the shop could not fulfil it. It never says
"being prepared" (F14), and never mentions profit or the supplier. While an
order is marked to be declined, or waits for the owner's confirmation, the
inbox does not answer a question about it by itself: the draft goes to the
owner with the order's state shown.

**The owner's own button.** **Cancel and refund**, on any order that offers
it, runs the same steps 2 to 8 after a second confirming click. Step 2 applies
to the owner's press exactly as it does to PawScout: no refund while CJ holds
a live order.

**The new permission.** Cancelling needs Shopify's permission to change orders
(`write_orders`). It is added as a new version of the app in Shopify's
developer dashboard, and takes effect when the owner clicks Update in the shop.

**A guard for the first time (my call).** A setting, "Below-minimum orders",
starts on **After I confirm**: such an order is listed under "Needs you" as
"Below the minimum, to be cancelled and refunded", with one button, **Cancel
and refund**, and no Approve. Steps 1 and 2 have already run by then (it is
marked, and CJ has been asked); steps 3 to 6 run on the press. Once a cancel
has been seen to work on the live shop, the owner turns it to
**Automatically**, which is the owner's decision 7. The reason is F13: the
first cancel cannot be rehearsed anywhere but live. Listing such an order so
it can be cancelled is not offering it for approval: decision 6 stands, and
there is never an Approve on it.

**The brakes (my call).** The conditions at the top of this section, the
daily limit, the bounded settings (7.6) and the Paused position exist because
a refund cannot be taken back. Without them, one wrong answer from CJ or one
mistyped setting would cancel and refund every order waiting. They slow an
automatic cancel by one run (15 minutes) and otherwise change nothing in
decision 7.

### 7.9 Orders that stop for another reason

All listed under "Needs you", each with its reason in plain words.

| Reason | Buttons |
|---|---|
| Out of stock at CJ | Check again, Cancel and refund |
| Items from more than one CJ warehouse | Cancel and refund |
| CJ has no delivery channel to that country | Check again, Cancel and refund |
| Fraud verdict "cancel" | Release, Cancel and refund |
| Address incomplete; item not linked to a CJ product; changed in Shopify | Check again, Cancel and refund |
| Refunded, on hold or already fulfilled in Shopify | none: the order was dealt with in Shopify |
| Cannot be checked (4 failures in a row) | Check again, Cancel and refund |
| Below the minimum, to be cancelled and refunded (7.8) | Cancel and refund |
| CJ's bill is higher than its quote: below the minimum (7.7) | Delete at CJ, cancel and refund |
| The CJ order is gone (7.7 step 6) | Release, Cancel and refund |
| First order from this market; your own order; fraud verdict to look at; above GBP 100 | Approve, Hold, Cancel and refund |
| A step at CJ failed | as today: the order number to look for at CJ, then Release |

Today's row buttons change with this (F22). **Release** and **Hold** take a
second click. Today's **Cancel**, which changes PawScout's record only and
leaves the Shopify order open and paid, is renamed **Stop in PawScout only**
and takes a second click, so it cannot be mistaken for Cancel and refund.
Section 7.16 lists which button is allowed in which state; the server refuses
the rest.

### 7.10 What the owner sees

The Orders card on the Operations page. The rows are examples; only #1004 is a
real order.

```
Orders

Forward to CJ   ( Automatically )  [ After I approve ]  [ Paused ]   last changed 16 December 22:28
Who pays CJ     ( I pay by hand )  [ PawScout pays ]                 last changed 1 December 13:02
CJ account      ( A, its number )  [ B, its number ]                 last changed: never

NEEDS YOU
#1012  Ready for CJ         Profit GBP 11.06 (paid 24.99, tax 0.00, CJ 13.31, fee 0.62)   [Approve] [Hold] [Cancel and refund]
#1011  Pay at CJ            CJ order SD2612181345 in account A, USD 16.74                 [Prepare for payment]   Open CJ orders   [I paid this]
#1010  Out of stock at CJ   Size M: CJ has 0 at its China warehouse                       [Check again] [Cancel and refund]

IN PROGRESS
#1009  Paid at CJ on 17 December, waiting for dispatch
#1008  In transit, expected 20 to 26 December

DONE
#1007  Declined on 12 December: profit GBP 0.40 was below the minimum, refunded in full
#1004  Delivered (CJ confirmed, seen 16 December)
```

Every row links to the order in Shopify, and the order number opens its trail.
The Tracking card (7.11) sits above this one.

### 7.11 Parcel tracking

The draft of 2026-12-16 stands, changed by its own audit. In full:

**What is kept.** One row per parcel: the tracking number, CJ's channel name
(owner only), the link CJ gave, the stage, CJ's own status word, when CJ says
it left the warehouse, the expected delivery window, when delivery was first
seen and who said so (CJ or the owner), the last successful read and the last
attempt. Each value from CJ is checked before it is stored: a known status
word, a number of the expected form, an `https` link only.

**Stages.**

| CJ says | Stage | Shown as |
|---|---|---|
| Paid, no tracking number yet | Paid, no label | Paid at CJ, no label yet |
| Created, in cart, unpaid, unshipped, with a tracking number | Label made | Label made, waiting for dispatch |
| Shipped | In transit | In transit |
| Delivered | Delivered | Delivered (CJ confirmed, seen 16 December) |
| Cancelled or trashed | Cancelled at CJ | Needs attention |
| Nothing new for 45 days after dispatch | Unconfirmed | Needs attention: delivery never confirmed |

A delivered parcel never goes back by itself. CJ gives no delivery time, so the
date shown is the day PawScout first saw it, and the wording says "seen". A
parcel whose order is cancelled or declined in Shopify is shown as "Order
cancelled in Shopify", and is not read or alerted on.

**Following.** A step at the END of the 15 minute run, after the money work, in
its own guard so it can never delay it. It adopts fulfilled orders of the last
45 days that have no parcel row (this is how #1004 enters). It reads each
parcel that is not yet delivered and has not been tried for 2 hours, at most 10
a run, one a second. Until the tracking number has been written to Shopify, the
existing tracking step owns the order and the new step leaves it alone. A
failed read changes nothing and is tried again.

**Needs attention.** Decided in a separate pass, from what is stored after the
reads, never from what was read before them.

| Condition | Rule |
|---|---|
| Overdue | In transit and the day after the window's last day has begun |
| No label | Paid at CJ for more than 7 days with no tracking number (processing days plus slack, from settings: 5 plus 2 today) |
| Not dispatched | Label made for more than 7 days (the same settings) |
| Tracking number changed | CJ shows a different number AFTER the first was written to Shopify. Both numbers are kept. Shopify is left alone, because changing it emails the customer; the alert says Shopify still shows the old number. The inbox's replies use the newest number. |
| Cancelled at CJ | CJ shows the order cancelled or trashed while the shop's order is live |
| Never confirmed | 45 days after dispatch with no delivery |
| Cannot be read | No successful read for 24 hours |

Each is told once per parcel and condition, by email and on the Glance page.
"Once" is kept by the parcel's own record: the condition is written on the
parcel as told BEFORE the email is sent, so two runs at once cannot send it
twice. The existing owner-alert path does not give this by itself: it sends at
least once, and its retry replaces the text with a fixed one (F27). So these
alerts keep their own wording for a retry.

**Links, clickable wherever one works.** Each is named for what it is.

| Link | Shown when | Opens |
|---|---|---|
| Royal Mail tracking | A Royal Mail number, after dispatch | Royal Mail's page for that number |
| CJ's link | CJ gave a working `https` link that is not its own tracker, after dispatch | That link |
| Tracking lookup (may show nothing) | Any other number, after dispatch | A 17track search |
| CJ's own tracker (do not share) | The channel is one of CJ's own | `https://www.cjpacket.com/?trackingNumber=<n>` |
| Order in Shopify | Always | The order in the Shopify admin |
| CJ orders, account A | The order has a CJ order | That account's order list, with the CJ order number beside it to copy |

A link sent to a customer never points at a CJ address (`cjpacket.com`,
`cjdropshipping.com`), whatever CJ hands back.

**The Tracking card.** Fed from the parcels themselves, so an old order with a
late parcel stays on it. The rows are examples; only #1004 is a real order.

```
Tracking                                                                       [Refresh]
Order  Stage                                 Dispatched   Expected           Last checked   Links
#1006  In transit, past its delivery window  2 December   7 to 13 December   10:15 today    Royal Mail tracking · CJ's own tracker (do not share) · Order in Shopify   [Check now] [Mark delivered]
#1008  In transit                            15 December  20 to 26 December  10:15 today    Royal Mail tracking · CJ's own tracker (do not share) · Order in Shopify   [Check now] [Mark delivered]
#1009  Label made, waiting for dispatch      not yet      not known          10:15 today    Order in Shopify · CJ orders, account A                                    [Check now]
#1004  Delivered (CJ confirmed, seen 16 December)  4 December  9 to 15 December  16 December  Royal Mail tracking · CJ's own tracker (do not share) · Order in Shopify
```

Needs attention first, then waiting, in transit, delivered.

| Button | Does | Guard |
|---|---|---|
| Check now | Reads that parcel at CJ and says honestly what happened, including "CJ did not answer" | none, it only reads |
| Mark delivered | Sets delivered, said by the owner. Reading and alerts stop. | A second click within 8 seconds. Only offered on a parcel in transit. |
| Not delivered after all | Undoes the owner's own mark | Only on a parcel the owner marked |

The console refuses any action the row does not offer, whatever is sent to it.

**The delivery window** is the one the inbox already tells customers, moved to
one shared place so the owner and the customer are told the same dates. The
inbox's own path keeps its order of work, so it never makes an extra call to
CJ.

**Fixed on the way (F18).** A tracking number is never written to Shopify for
an order CJ shows as cancelled or trashed.

**Fixed on the way (F20).** The carrier name written to Shopify, and repeated
by the inbox, is never CJ's channel name. A real carrier that a hand
fulfilment stored is kept. Otherwise it is the carrier the number shows (Royal
Mail for a Royal Mail number), and failing that it is left out. A link CJ returns is given to a customer only when it is not a CJ
address. CJ's channel name is kept for the owner only.

**Probed first.** CJ's tracking lookup is read once, read-only, on #1004. If it
gives a real delivery time or a last-mile carrier, the table takes it. If not,
nothing changes.

### 7.12 Prevention: the nightly profit check

Named **Profit watch** in the console.

**When.** Every night after the stock and delivery-cost sync. Also at once for
the items of an order that was declined, and at once whenever PawScout creates
or changes a discount code.

**What.** Every size on sale, in every market where the item is offered. One
unit, by the same sum as 7.3, with these figures in place of an order's:

| Figure | Where it comes from |
|---|---|
| paid | The size's price, plus what that market's checkout charges to deliver one unit (nothing in the UK) |
| tax | None. The shop is not VAT registered (F19). It is a setting of its own, apart from the pricing job's 20%. |
| CJ item price | Last night's sync |
| CJ delivery | CJ's quote for that size, from the product's shipping country (7.2) to the market's main country, no older than 24 hours, times 1.10. For the UK this is the per-size figure the sync has just refreshed. Today one time is kept per product, not per size, and a size CJ did not answer for keeps its old figure; the sync is changed to keep a time per size, so "no older than 24 hours" can be tested. For other markets it is one live quote per product, for its dearest-to-ship size. |
| payment fees | PawScout's rate plus the fixed amount per payment (7.3) |
| discount | Every discount live in Shopify that a new customer could use on one unit of the item: a percentage or a fixed amount, by code or automatic, including codes limited to one use per customer. Not counted: a discount limited to named customers, one whose minimum spend is above the item's price, and free delivery. The sum is run once for each discount, and the worst result decides. |
| affiliate commission | When the discount is an affiliate's code, the commission that sale would earn the affiliate |

At most 150 CJ calls a night, about 3 minutes at CJ's one call a second. If
more are ever needed, the other markets take turns across nights. The UK is
never skipped.

**The rule.** A size goes off sale when, at full price or with any counted
discount, it is below the minimum in the UK on two checks in a row. It comes
back when it clears the minimum on two checks in a row, so it cannot flicker.
"Two checks in a row" and not "two nights": a size that could not be checked
one night is simply checked the next.

**Other markets are reported, not acted on (my call).** Setting stock to zero
takes a size off sale everywhere, and the figures for other markets are not
proven: Managed Markets fees (F26), prices and taxes there. So a size that
fails only outside the UK is named in the note with its sum and stays on
sale. Taking a size out of one market only is possible (PawScout already
keeps items out of markets it cannot ship to, `src/shipping/market-exclusion.ts`)
and is left for later, once a market's money is proven.

**How.** The size's stock in the shop is set to zero, and every part of
PawScout that writes stock keeps it at zero for as long as the hold stands:
the nightly sync, "Sync now", the 15 minute low-stock re-read, the stock-out
zero, the three-nights-silent zero, the import of a new product, and the
re-write after a cancel (7.8 step 9). The
hold is recorded per size with its reason and its sum. The product is never
archived, unpublished or deleted, and its page stays up. Because it reads as
out of stock, the inbox and the storefront already treat it correctly.

**Told.** One email on a night when something changed: which sizes went off
sale, the sum and the market for each, and which came back. The console gets a
Profit watch card: every size off sale for profit, its sum, since when, and a
**Check now** button.

**Could not check.** No fresh quote, or CJ silent: the size stays exactly as it
was. A size unchecked for three nights running is named in the note. Nothing is
ever taken off sale on a missing answer.

**The first week (my call).** Profit watch only reports what it would take off
sale. It starts acting on the owner's word.

**Left alone.** The hourly pricing job. It may raise a held item's price, and
the item then clears and returns by itself.

### 7.13 Prevention: stock rules

| # | Rule | Today |
|---|---|---|
| 1 | A size is shown sold out when CJ has fewer than 10 of it at the warehouse it ships from. The figure is a setting. | Only the whole product is paused, when its best-stocked size is under 10. A size with 2 left is still sold. |
| 2 | Stock is the stock at the shipping warehouse. | The order pre-check uses the total across all warehouses (F6). The nightly sync uses the best single warehouse, whichever it is. |
| 3 | PawScout's reading of CJ's stock answer keeps a size CJ reports at zero as zero. A size CJ's answer does not name at all is "not known": its quantity in the shop is left alone, and after three nights unnamed it is set to zero. | A zero size is dropped from one of the two readings, and a size with no figure is given the best-stocked size's figure (F6, F7). |
| 4 | Every 15 minutes, every size with 30 or fewer is re-read, at most 10 products a run, lowest first. | Only a product at exactly 10 (F8). |
| 5 | When 10 or fewer are left, one fewer than CJ shows is sold. | Kept as it is. |
| 6 | A stock answer that cannot be read leaves the shop's quantities alone. After three nights with no answer at all for a product, it is set to sold out. | Kept as it is. |

Rules 1 to 3 are built with the order checks (part 1c), not later: check 3
judges an order on shipping-warehouse stock, so the shop must sell on the same
figure, or it would keep selling what check 3 then stops. For its first night
the new figure only reports what it would change, and the owner sees that list
before it acts (**my call**).

By the stock figures stored with each product today, none of the 71 sizes on
sale is under 10, and one is at 30 or under. Those stored figures are not
shipping-warehouse figures (rule 2), so the real counts can only be the same
or lower, and how fresh they are was not checked. What rule 1 would really
take off sale is what the first night's report shows.

### 7.14 The second CJ account

- PawScout holds a key for each account. The owner pastes account B's key into
  the console, where account A's was entered. It is sealed, never shown again,
  and never handled by anyone else.
- The switch chooses the account in which NEW CJ orders are created. It starts
  on A. It refuses a position that has no key.
- Every order remembers its account, written before the first attempt to
  create its CJ order (7.7 step 1). Everything done for that order afterwards
  (a retry of the create, the bill, the confirmation steps, payment seen,
  tracking, deletion) uses that account, whatever the switch says later. CJ's
  refusal of a repeated order number has only been seen inside one account,
  and nothing says it reaches across two. So without this a failed create, a
  change of switch and a retry could leave one order in each account.
- Before any cancel and refund, an order with no account written (every order
  made before this is built) is looked up in every account PawScout holds a
  key for (7.8 step 2).
- Every email and console row that names a CJ order names its account.
- Stock, prices and delivery quotes are read with the account the switch is on.
  **My call.**
- "Which CJ account" shows the name and email behind each key.

### 7.15 Settings

| Setting | Starts at | Whose figure |
|---|---|---|
| Forward to CJ | Automatically (as today); also After I approve, and Paused | owner's switch; Paused is **mine** |
| Who pays CJ | I pay by hand (as today) | owner's decision 3 |
| CJ account | A | owner's decision 5 |
| Minimum profit per order | GBP 3 (allowed range 0 to 20) | owner's decision 13; the range is **mine** |
| Margin on CJ's delivery quote | 10% (allowed range 0 to 50) | owner's decision 8; the range is **mine** |
| Below-minimum orders | After I confirm, then Automatically | **my call** for the first time; owner's decision 7 after |
| Automatic cancels in 24 hours, at most | 1 | **mine** |
| A CJ figure this far above the stored one stops an automatic cancel | 50% | **mine** |
| Payment fee: rate, and fixed amount per payment | 2.5% and nothing, then the figures read from #1004 | today's rate; the fixed amount is **mine** |
| Who gets the order emails | today's order alert address | owner fills in |
| Always wait for Approve above | GBP 100 | today's figure |
| Wait for a fraud verdict | 2 hours | **mine** |
| Tax inside prices, for Profit watch | none | the owner's statement of 2026-12-01 that the shop is not VAT registered |
| Size sold out below | 10 at CJ | today's product figure, applied per size |
| Re-read a size every 15 minutes at or under | 30 at CJ | **mine** |
| Profit watch | Report only, then On | **my call** |
| Parcel re-read every | 2 hours | **mine** |
| Stop following a parcel after | 45 days | **mine** |
| Parcel alert emails | Off, then On once proven on #1004 | **my call** |

### 7.16 Every state, and what may be done in it

Today the console's order buttons are accepted for an order in any state
(F22). In this design the server holds one table and refuses anything not in
it, whatever the page sends. Each automatic step and each button press first
takes the order for itself, so two cannot act on one order at once. Today
only the first step (taking a due order) is protected that way.

| State | PawScout does by itself | The owner may press |
|---|---|---|
| Waiting (the first 60 minutes) | nothing | Hold, Cancel and refund, Stop in PawScout only |
| Being checked | the four checks, every 15 minutes | Hold, Cancel and refund |
| Ready, waiting for Approve | re-checks at the press; daily reminder | Approve, Hold, Cancel and refund |
| Held, with its reason | watches Shopify for a cancel or a refund | the buttons 7.9 gives for that reason |
| Below the minimum, waiting for confirmation | nothing | Cancel and refund |
| Being declined | steps 2 to 8 of 7.8 | nothing |
| Declined | nothing | nothing |
| At CJ, bill being checked | reads CJ's bill | nothing, until there is an answer or 4 failures |
| At CJ, waiting for payment | reads CJ every run (7.7 steps 5 and 6) | Prepare for payment, I paid this, Not paid after all |
| Paid at CJ | follows the parcel | Mark delivered (7.11) |
| Cancelled in Shopify | nothing new | Delete at CJ, while CJ still holds an unpaid order |
| A step at CJ failed | nothing | Release, Cancel and refund |

While "Forward to CJ" is Paused, the second column is "nothing" for every
state before CJ, and the watches on orders already at CJ go on.

Left to the builder: the names of the states, and how they map onto the
statuses used today (queued, held, awaiting-payment, submitted, fulfilled,
error, cancelled), provided every watch an order has today is kept.

## 8. Deliveries

A small first fix and four deliveries, in this order (**my call**). Each gets
its own implementation plan, written when its turn comes, reviewed by an independent reader before the
owner sees it, and built as several small pull requests.

| # | Delivery | Parts, in order |
|---|---|---|
| 0 | Two live faults | F20 (CJ's channel name reaching customers) and F21 (saving the alert email can switch the mode). Each is wrong today whatever else is built, each is small, and they go first as one change of their own. |
| 1 | The order flow | a. **See the money.** The money facts and Shopify's fraud verdict are read and kept, the profit sum is worked out and shown on every order, and CJ's bill, payment date and Shopify's fee are read (on #1004 first). Nothing is acted on. b. **Cancel and refund**, pressed by the owner: the new permission, the ending with "CJ is asked first", the existing cancel and refund handlers taught to recognise it, the button, the table of allowed actions (7.16), the inbox wording. c. **The checks and the switches**: the profit check replaces the delivery-cost hold; the stock check and stock rules 1 to 3; the size hold; the fraud rule; Ready, the email list, Approve; the Forward switch with Paused and the guards; the CJ bill check and its hold; the brakes on automatic cancels. d. **At CJ**: the pay email with the account and every CJ number, Prepare for payment, payment seen, and what the same read notices. |
| 2 | Parcel tracking | The read-only probe; the link rules; the table and the following; the card; then alerts on. |
| 3 | Prevention | Stock rules 4 to 6 as changed; Profit watch reporting only; then acting, in the UK. |
| 4 | The second CJ account | The second key, the switch, the account on every order. |

Rules for every delivery:

- Staging first. Staging has no shop and no schedule, so only the tests and the
  database changes are proven there. Production only on the owner's explicit go.
- Database changes only add, so the version before still runs on the changed
  database. Going back is the runbook's rollback (`docs/RUNBOOK-DEPLOY.md`,
  "Roll back"), on the owner's go.
- Every new setting and state is added to `docs/STATES.md` in the same change;
  CI fails otherwise. Where this design reverses a recorded decision (the
  fraud rule D2, the off switch's name), `docs/decisions/0002-money-loop.md`
  and `docs/RUNBOOK-ORDERS.md` get an entry in the change that does it.
- New alert emails ship switched off and are switched on once proven.
- The profit check does not start acting (1c) before the cancel-and-refund
  ending (1b) has worked once on the live shop.
- 1b is proven on one real order the owner places and then presses Cancel and
  refund on. It costs about the card fee. Only on the owner's go.
- The CJ steps of 1d are rehearsed with a CJ test order first if CJ's test
  mode works as its documentation says (untested). Otherwise they are proven
  on the first real order, with forwarding on After I approve so each step
  happens while the owner watches. No payment call is ever made as a test.

## 9. Constraints

- The worker is the only thing that acts on Shopify. No other app or script.
- Production settings, merges and deploys only on the owner's explicit go.
  Deploys only through `npm run deploy`. A migration is never edited once
  applied.
- The order pipeline's existing protections stay: one run owns an order at a
  time; a CJ order is never created twice; an order that may have been paid by
  hand is never paid again; a cancel that lands mid-step is honoured; no raw
  supplier text or personal data in a trail.
- Customer-facing text never names the supplier and never promises what cannot
  be shown.
- Console scripts are template literals: `tests/console.test.ts` and
  `npm run lint` after every edit.
- No em or en dash anywhere.

## 10. My calls, in one place

1. Affiliate commission counts as a cost in the profit sum.
2. The owner's own order is one made in the Shopify admin for which no
   customer payment by card or wallet was taken; an order nobody paid anything
   for is treated the same. A customer-paid invoice is a customer's order.
   (That the owner's own order waits for Approve is the owner's decision 10.)
3. The exchange rate in the sum is the pricing one, with its 2% margin.
4. Two profit checks: CJ's quote plus 10% first, CJ's bill second.
5. The fraud rule is tightened: only "accept" goes on automatically. This
   reverses recorded decision D2 (7.4 gives the reason).
6. Above GBP 100 an order waits for Approve instead of being held.
7. An order changed in Shopify after payment is held.
8. Approve is a console button, not a link in the email.
9. Order emails go to everyone on the list; one reminder a day.
10. Manual and "CJ app" both become Paused when settings are carried over,
    and Paused is the off switch. (Removing "CJ app" is the owner's decision
    12.)
11. PawScout does not confirm an order at CJ by itself, so "Delete at CJ"
    keeps working until the owner is ready to pay. Confirming happens on the
    owner's press of Prepare for payment. (That the button is built is the
    owner's decision 11.)
12. Payment is noticed from CJ's record; "I paid this" stays.
13. The customer is told by Shopify's own cancellation email, reason "other".
14. Out-of-stock and other held orders get a Cancel and refund button, but are
    not cancelled automatically.
15. "Below-minimum orders" starts on After I confirm until one cancel has
    worked live.
16. PawScout never cancels and refunds by itself while CJ holds a live order
    for the purchase, and it asks CJ before every cancel, whatever its own
    record says. It never deletes at CJ without the owner's press, so a failed
    bill check waits for one button.
17. Profit watch takes a size off sale only when it fails in the UK. A size
    that fails only in another market is reported and stays on sale, until
    that market's money is proven.
18. Profit watch takes a size off, and brings it back, on two checks in a row,
    reports only for its first week, and also runs when a discount code is
    created.
19. Per-size stock floor of 10; fast re-read at 30 or under.
20. Stock, prices and quotes are read with whichever CJ account is selected.
21. Tracking by reading CJ's order record; every figure in its section.
22. The order of the four deliveries, and the parts of the first.
23. Not adding the 10% inside shelf prices: prices are set by the hourly
    pricing job, so it would have had no effect.
24. The shipping country stays chosen as it is today, per product. Stock and
    cost follow it.
25. Shopify's fraud verdict is recorded as given from part 1a, and the "no
    verdict" rule is settled from real orders before part 1c.
26. Profit watch counts no tax, counts every discount a new customer could
    use, and lets the worst one decide.
27. "PawScout pays" is kept as it is, unproven, with a warning.
28. The brakes on an automatic cancel: the same failing sum on two runs, no CJ
    figure more than 50% above the stored one, at most 1 automatic cancel in
    24 hours to start with, and bounded number settings.
29. An order from a market whose money is not yet proven is never forwarded or
    cancelled automatically.
30. The cancel does not ask Shopify to put stock back; PawScout writes the
    quantities itself.
31. A size whose one unit at full price is below the minimum is held at zero
    after a decline. A decline caused by a discount or a basket takes nothing
    off sale.
32. The payment fee waits up to 2 hours for Shopify's own figure, then uses
    PawScout's rate plus a fixed amount, marked "fee estimated".
33. A zero or missing CJ price or bill is no answer, never a cost of nothing.
34. Stock rules 1 to 3 are built with the order checks, and report for one
    night before they act.
35. Release and Hold take a second click; today's Cancel becomes "Stop in
    PawScout only"; the server refuses any button a state does not allow.
36. The carrier name given to Shopify and to customers is never CJ's channel
    name.
37. The two live faults (F20, F21) are fixed first, as their own small change.
38. The CJ account and "Who pays CJ" are written on the order before the first
    attempt to create its CJ order.
39. While an order is marked to be declined, the inbox does not answer a
    question about it by itself.
40. A parcel paid for at CJ with no label after 7 days, a CJ order that
    vanishes, and an "I paid this" CJ does not confirm in 24 hours are each
    told to the owner.

## 11. Open points for the owner

None of these changes what is built. Each is a setting, or a go that is asked
for when its turn comes.

1. **The email list.** Who should get the order emails besides you? It starts
   with today's alert address.
2. **The rehearsal order** for Cancel and refund, at about the cost of one card
   fee. Asked for when part 1b is ready.
3. **The pricing job's tax figure.** It counts 20% of every price as tax (F19),
   which the shop does not pay. That makes it price higher, and flag more
   items, than the real numbers need. It is left alone in this work. Say so if
   you want it looked at.
4. **Telling the customer about a parcel** and marking Shopify "delivered" are
   left out. Say so if either is wanted next.
5. **Which number finds an order in CJ's dashboard.** CJ holds three numbers
   for each order (7.7 step 3). Searching CJ's dashboard for #1004 by each
   one, in account A, settles which to show first. It takes a minute and is
   needed before part 1d, not before.
6. **Until part 0 is built:** press Refresh on the Orders card before pressing
   Save alert email, and look at the mode line afterwards (F21).

## 12. Known limits

- One real order is the whole live evidence: one parcel, one route, China to
  the UK.
- CJ's GBP 0 delivery for UK-warehouse items is unproven until a first bill.
  The bill check (7.7 step 2) is what protects the money until then.
- The exchange rate is a setting kept by hand, not a live rate.
- CJ's two confirmation steps, its test mode and its tracking lookup are known
  from documentation only.
- Whether Shopify returns the card fee on a refund for this shop is not known.
  If it does not, each declined order costs that fee.
- Profit watch judges one unit. A basket is judged only when it is ordered.
- Outside the UK the money is not proven: Managed Markets fees, prices and
  taxes there have never been read. So orders from those markets wait for the
  owner, and Profit watch only reports on them, until a real order from each
  has been looked at.
- An automatic cancel is one run (15 minutes) slower than it could be, and at
  most one happens a day until the owner raises the limit. Both are on
  purpose.
- A failed CJ bill check, and any cancel while CJ holds a live order, wait for
  the owner's press. Decision 7's "by itself" covers the case where nothing
  exists at CJ, which is the usual one.
- The cancel does not put stock back through Shopify. Until PawScout's own
  stock write runs (step 9 of 7.8), the cancelled units stay off sale.
- CJ's payment date is filled in for an order the owner paid by hand: part 1a
  read it on #1004 on 2026-12-18 (see "What the first live read showed" at the
  end of this section). Which of CJ's numbers its dashboard finds an order by
  has still never been checked. It is settled on #1004 before anything is
  built on it.
- Shopify does record its payment fee: part 1a read GBP 1.49 on #1004, which
  was paid through Shopify Payments. That read came 17 days after the payment,
  so whether Shopify records the fee at once is still not known. What it
  records for an order paid outside Shopify Payments is not known either.
- The shipping country is chosen per product and not by where the customer is.
  One product today is stocked in two countries. Stock and cost follow the
  chosen country, so the money is right, but such an order may not ship from
  the nearest warehouse.
- "PawScout pays" has never paid a real order, and this work does not prove it.
- The payment fee is Shopify's own figure on a real order, but PawScout's rate
  plus a fixed amount in Profit watch.
- The first cancel, the first confirmation steps and the first parcel follow
  all happen on the live shop, because staging has no shop.
- An order from two CJ warehouses is still held for the owner.

### What the first live read showed (order #1004, 2026-12-18)

Part 1a went live on 2026-12-18. The first order run after the deploy read
order #1004 with no failure. It is one order, so each line below is evidence
from one order and not yet a rule.

- **The question put to Shopify is accepted** at the pinned API version
  (2026-04). Every figure came back.
- **Shopify's fraud verdict reads ACCEPT** for this ordinary, accepted order,
  and not "no recommendation". So on this evidence the last row of the table
  in 7.4 stays as written. More orders are recorded before part 1c is planned.
- **The payment fee was GBP 1.49 on GBP 39.95 paid**, recorded by Shopify, not
  estimated. As one rate that is 3.73%. The estimate part 1a uses when Shopify
  has recorded no fee (2.5% and no fixed amount) would have said GBP 1.00,
  which is 49p too low and so shows a profit that is too high. One order cannot
  tell a rate from a fixed amount per payment: 3.1% plus 25p also gives
  GBP 1.49. The two fee settings in 7.15 are set from this and from later
  orders before part 1c acts on an estimated fee.
- **CJ sends its three amounts under the names its documentation gives**: the
  goods, the delivery and the total. On #1004 they add up (USD 18.85 plus
  13.95 is 32.80).
- **CJ's payment date is filled in** for an order the owner paid by hand.
- **CJ's bill matched the quote PawScout held, to the cent**: the same price
  for the goods and the same delivery cost.
- **CJ answered under the order code PawScout had recorded**, so the check
  that a bill belongs to the order asked for passed on a live answer.
- **The sum for #1004**: paid 39.95, no tax, CJ 26.10 (15.00 for the goods and
  11.10 for delivery, at the exchange rate setting), fee 1.49, no partner
  commission. Profit GBP 12.36, on CJ's bill, above the minimum of GBP 3.

### What the rehearsal of part 1b showed (order #1005, 2026-12-30)

The owner asked for no real card, so #1005 was a test order: Shopify's own test
mode in one browser session, GBP 11.99, one item. The cancel worked. PawScout's
ending did not: the order ended as "cancelled, refund not confirmed" and not as
**Declined**. It is one order, so each line below is evidence from one order
and not yet a rule.

- **The worker can cancel.** The permission was granted that day, and Shopify
  accepted the cancel exactly as it is written. Its cancel notice came back
  3 seconds after the send. The order showed the staff note, and Shopify's
  order page said it had emailed the customer.
- **CJ was asked first** and answered that it held no order.
- **The refund stayed pending.** Shopify's refund notice also came within
  3 seconds, but it says a refund was made, not that the money has arrived.
  The refund still read pending on 2026-12-31 at 05:41 UTC, nine and a half
  hours later. Shopify's help page says up to 2 business days.
- **While a refund is pending, Shopify goes on showing the order as paid**,
  with the full amount as net payment. Only the order's transactions show that
  a refund is on its way.
- **So one hour was too short.** Step 6 of 7.8 tells the owner to look when
  nothing is confirmed within an hour. That hour ran out and PawScout emailed
  that the refund could not be confirmed, which would happen on any refund
  that stays pending for longer than an hour. Changed on 2026-12-31: once
  Shopify shows the order cancelled and its refund pending, PawScout says so
  once and goes on reading for up to 7 days after the cancel was sent. In
  every other case the hour stands. No order has gone through the longer wait
  yet.
- **The stock came back by itself.** 999 before the order, 998 after it and
  after the cancel, 999 again on 2026-12-31 at 05:41 UTC, with nothing put
  back through Shopify.
- **Shopify's fraud verdict read "none"**, 7 minutes after the payment. It is
  a test order, so it does not settle the last row of the table in 7.4.
  Verdicts of real orders do.

Still not known: money going back to a real card; whether Shopify keeps its
card fee; what the emails look like as received; which codes a refused cancel
carries; a cancel on an order paid through Managed Markets.

**The rule in section 8 is not met yet.** The profit check of part 1c does not
act before one order has ended as Declined on the live shop, and the combined
button (delete at CJ, cancel and refund) stays hidden until then.

## 13. Left to the builder

The names of tables, columns, statuses, events and settings. The exact SQL and
test fixtures. The console markup inside the sketches above. How "paid at CJ"
is stored, provided the order keeps every watch it has today. Which Shopify
fields supply each money fact, checked against the API version the worker
uses. How the pull requests inside each delivery are cut.

## 14. What the second audit changed

On 2026-12-17 the owner asked for one more audit before the build plan. Two
independent readers ran it. One checked every finding and every "as today"
statement against the code: 9 of the 19 findings stood as written, 8 were
partly wrong in their wording, 2 could not be checked from the code. The other
looked for ways the design could fail and found 14. The faults in the first
table below, and the live faults, were checked again first-hand in the code
and the records before they were acted on. Two of them rest on reasoning and
not on a test: what Shopify's restock does to a size held at zero (7), and
that CJ's refusal of a repeated order number does not reach across two
accounts (8). Nothing in decisions 1 to 13 changed. What changed is how safely
they are carried out.

**Faults that would have cost money or refunded a customer wrongly.**

| # | What was wrong | Fixed in |
|---|---|---|
| 1 | The owner's own approved order (decision 10) would still have been declined at Approve and again at the CJ bill check. | 7.3, 7.5, 7.7 |
| 2 | "Made in the admin" does not single out the owner's own orders: a customer-paid invoice is made there too. | 7.3 |
| 3 | One wrong answer from CJ, or one mistyped setting, would have cancelled and refunded every order waiting, and no switch position stopped it. | 7.6 (Paused, bounds), 7.8 (two runs, the 50% test, the daily limit) |
| 4 | A cancel relied on PawScout's own record that nothing exists at CJ. CJ can hold an order PawScout never recorded (#1002). | 7.8 step 2 |
| 5 | The fee in the sum had no fixed part, and orders through Managed Markets were treated as plain UK orders. | 7.3 |
| 6 | PawScout would have deleted an order at CJ by itself, against the recorded wish for a button. | 7.7 step 2 |
| 7 | Asking Shopify to put stock back on a cancel would have put a held size back on sale. | 7.8 step 4 |
| 8 | A failed create followed by a change of CJ account could have left one order in each account. | 7.7 step 1, 7.14 |

**Gaps closed.**

- PawScout's own cancel comes back through four existing handlers, each of
  which would have acted on it (F24). 7.8 step 8.
- The order buttons were accepted in any state on one click (F22). 7.9, 7.16.
- The bill check was planned after forwarding started. It moves into part 1c,
  with stock rules 1 to 3. Section 8.
- Manual, the documented off switch, was being turned into After I approve.
  It becomes Paused. 7.6.
- The fraud rule reverses a recorded decision without saying so. 7.4 now says
  so and why.
- Stuck states nobody was told about: paid with no label, a CJ order that
  vanishes, a mistaken "I paid this". 7.7 step 6, 7.11.
- Profit watch would have taken sizes off sale everywhere on unproven figures
  for other markets. It now acts on the UK only. 7.12.
- A retried alert loses its wording (F27). 7.5, 7.11.

**Faults found in what is live today.** F20: CJ's channel name can reach a
customer. F21: saving the alert email can switch the mode to Manual. F23: the
stock-out email prints CJ's raw text. The first two are fixed first (section
8, delivery 0).

**Wording corrected.** F2, F4, F6, F7, F9, F12, F16, F19; "held as out of
stock" (the status is "error"); the 5 days that are 7; "today's alert
address" (there are two); "the Shopify order's number" (it is the long id);
the rollback; the stored stock counts in 7.13.

**Left for later, on purpose.** Taking a size out of one market only (7.12).
Proving "PawScout pays" (7.7). Reading Managed Markets money, which needs a
real order from that market (7.3). The daily limit applies to automatic
cancels only; the owner's own press is never limited.

## 15. What the review of part 1a carries into part 1c

Part 1a only shows the profit figure. The whole-branch review of it found
these points. None misleads the owner badly today, and each must be settled
before anything acts on the figure.

- The shop's currency is never checked. The sum assumes pounds and a dollar
  to pound rate. A shop in another currency must get no answer, not a figure.
- The estimated payment fee is worked on what is paid now, so after a part
  refund it is too low. Estimate it on what was charged.
- A payment fee recorded in another currency is dropped and the fee is then
  estimated. Keep what Shopify recorded, with its currency.
- "Paid" is the order's price now, not money received. An order edited upward
  and not yet paid for reads as paid. Read the outstanding amount and give no
  answer when it is not zero.
- Only the first 20 payment transactions of an order are read, and nothing
  checks whether there were more.
- When CJ's item and delivery amounts do not add up to its total, the total is
  used even when it is the smaller figure. Decide this from a real CJ answer:
  take the larger, or give no answer.
- After CJ has answered "no such order", a later failed read can still fall
  back to the bill stored before. Remember the "no such order" answer.
- The delivery quote taken from the timeline is not checked against the
  order's destination or its number of units.
- The read queue takes the oldest orders first, five a run, with no
  tie-breaker, and the count of attempts is never used. Under load an old
  order's daily read can delay a new order's first read, and an order that
  keeps failing keeps its place.
- If an order is erased while a run holds it, the run can write its money row
  and its timeline line again. They hold nothing personal, but nothing would
  erase them later. Make the claim depend on the order still existing.
- The console's "Run fulfilment" button now also waits for the money reads, a
  few seconds at most.
- Tests still missing: an authorisation followed by a capture, two captures, a
  gateway named "Manual" in mixed case, a fee of exactly zero, fees in two
  currencies, a line with no CJ product id, a stored product detail that
  cannot be read, a stored price that is negative or not a number, and a
  failure after the claim.
