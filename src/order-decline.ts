import type { TenantStore, OrderRow, OrderEventRow, OrderEventKind } from './tenant-store';
import type { CjClient, CjOrderAnswer } from './cj';
import type { AdminGraphql } from './shopify-admin';
import type { OwnerAlert } from './order-cancel';
import { readCancelState, sendOrderCancel, refundedInFull, type CancelState } from './shopify-order-cancel';
import { recordAlertDue, deliverOrderAlert, alertState, type AlertSend } from './order-alert';
import { deleteAtSupplier } from './order-supplier-delete';

// The ending "Cancel and refund" (order flow part 1b, spec 7.8). The owner's
// press, or the 15 minute run that finishes what a press began, takes an order
// that is being cancelled ('declining') through these steps:
//
//   1. take it: one caller at a time, by a claim written on the row;
//   2. ask CJ whether it holds an order for this purchase. A live one stops
//      everything: nothing is cancelled or refunded while CJ could still be
//      paid for it;
//   3. read the order in Shopify: only an open, paid, unfulfilled order is
//      cancelled from here;
//   4. mark on the row that the cancel is going out, then send it, once;
//   5. read the order back until Shopify shows it cancelled AND refunded in
//      full. Only then is it called declined. A refund that Shopify shows as
//      pending is on its way: the order waits for it, for days if need be.
//
// The cancel refunds the customer in full and cannot be taken back, so every
// doubt ends on the side of sending nothing: an answer PawScout cannot read is
// a wait, never "CJ holds none"; a cancel whose fate is unknown is read back,
// never sent again.
//
// The state is on the order row (decline_started_at, cancel_sent_at, the
// claim, the refund-pending reason), so a run that dies part way is picked up
// by the next one, and no step depends on a trail line having been written.
//
// Nothing personal is written: a trail line and a hold reason carry fixed
// words, CJ's order id, a status word in a known shape, a code, a date or an
// amount. CJ's and Shopify's own message text reach neither.

export const DECLINE_FROM: readonly OrderRow['status'][] = ['queued', 'held', 'error'];
export const DECLINE_CLAIM_MS = 2 * 60_000;
export const DECLINE_GIVE_UP_MS = 60 * 60_000;
/** How long a pending refund is waited for, from when the cancel was sent.
 *  Shopify says up to 2 business days (help page "Refunds" for Shopify
 *  Payments, read 2026-12-31); with a weekend and public holidays in between
 *  that can be most of a week. */
export const REFUND_PENDING_DAYS = 7;
export const REFUND_PENDING_GIVE_UP_MS = REFUND_PENDING_DAYS * 24 * 60 * 60_000;
export const DECLINE_READBACKS = 3;          // at the press; an unattended run reads once
export const DECLINE_READBACK_GAP_MS = 2_000;
export const STOP_CJ_UNPAID = 'cancel-refund-stopped: CJ holds an unpaid order';
export const STOP_CJ_LIVE = 'cancel-refund-stopped: CJ holds an order that may be paid';
export const STOP_NO_ANSWER = 'cancel-refund-stopped: no answer within an hour';
export const STOP_SHOPIFY_REFUSED = 'cancel-refund-stopped: Shopify refused the cancel';
export const STOP_NOT_CONFIRMED = 'cancel-refund-stopped: Shopify has not shown the order cancelled';
export const REFUND_NOT_CONFIRMED = 'refund-not-confirmed';
/** On a `declining` row only: Shopify has shown the order cancelled with its
 *  refund pending. No ending keeps it. */
export const REFUND_PENDING = 'refund-pending';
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

const BUSY: DeclineOutcome = { state: 'busy' };
const SENT_WAIT_TEXT = 'The cancel was sent to Shopify, which has not confirmed it yet. PawScout reads the order again on each 15 minute run and emails you when Shopify shows it, or after an hour if it does not.';
const UNKNOWN_STATUS = 'a status PawScout does not recognise';

/** What one call of continueDecline carries from step to step. `claim` is the
 *  caller's proof that it holds the order: every write that matters names it,
 *  and a write the store refuses means another caller has the order. */
interface Work {
  deps: DeclineDeps; id: string; name: string; link: string; attended: boolean;
  now: () => number; iso: () => string;
  row: OrderRow; claim: string; cancelSentAt: string | null;
}

/** Starts a cancel and refund: the order becomes 'declining', and the trail
 *  line `decline-started` is written with it. */
export async function startDecline(deps: DeclineDeps, order: OrderRow): Promise<'begun' | 'busy' | 'gone'> {
  return deps.store.beginDecline(order.shopify_order_id, DECLINE_FROM, new Date((deps.now ?? Date.now)()).toISOString());
}

/** What the owner's press runs: start, say who asked, then do the work now.
 *  A `busy` from the work means the 15 minute run took the order in the same
 *  moment and is doing it. */
export async function pressDecline(
  deps: DeclineDeps, order: OrderRow, action: 'cancel-refund' | 'cj-delete-cancel-refund'
): Promise<{ refused: 'busy' | 'gone' } | Exclude<DeclineOutcome, { state: 'busy' }>> {
  const began = await startDecline(deps, order);
  if (began !== 'begun') return { refused: began };
  await deps.store.addOrderEvent(order.shopify_order_id, 'operator-action', action);
  let r: DeclineOutcome;
  try {
    r = await continueDecline(deps, order.shopify_order_id, { attended: true, deleteAtCj: action === 'cj-delete-cancel-refund' });
  } catch (e) {
    // The order is taken ('declining'), so the 15 minute run goes on with it
    // whatever failed here: the owner is told it has started, not shown an
    // error for an order that is in fact being worked on.
    console.warn(`cancel and refund for order ${order.order_name || order.shopify_order_id} did not finish at the press: ${e instanceof Error ? e.message : String(e)}`);
    return { state: 'waiting', text: STARTED_TEXT };
  }
  return r.state === 'busy' ? { state: 'waiting', text: STARTED_TEXT } : r;
}

/** The 15 minute run: goes on with every order that is being cancelled. It
 *  never deletes at CJ (PawScout deletes there only at the owner's press), and
 *  one order that fails never stops the rest. */
export async function resumeDeclines(deps: DeclineDeps): Promise<{ checked: number; declined: number; stopped: number; waiting: number }> {
  const out = { checked: 0, declined: 0, stopped: 0, waiting: 0 };
  for (const o of await deps.store.listDecliningOrders()) {
    let state: DeclineOutcome['state'];
    try {
      state = (await continueDecline(deps, o.shopify_order_id, { attended: false })).state;
    } catch (e) {
      console.warn(`cancel and refund for order ${o.order_name || o.shopify_order_id} did not finish this run: ${e instanceof Error ? e.message : String(e)}`);
      state = 'waiting';
    }
    if (state === 'busy') continue;   // another caller is on it
    out.checked++;
    out[state]++;
  }
  return out;
}

export async function continueDecline(
  deps: DeclineDeps, shopifyOrderId: string, opts: { attended: boolean; deleteAtCj?: boolean }
): Promise<DeclineOutcome> {
  const r = await workDecline(deps, shopifyOrderId, opts);
  if (r.state === 'busy') return r;
  // Whatever happened in Shopify afterwards, an answer says so when this
  // cancel and refund deleted the order at CJ: that cannot be undone, and
  // "nothing was cancelled or refunded" alone would hide it.
  let note = '';
  try { note = deletedNote(await sinceStartOf(deps.store, shopifyOrderId)); } catch { /* the answer stands without it */ }
  return note ? { ...r, text: r.text + note } : r;
}

async function workDecline(
  deps: DeclineDeps, shopifyOrderId: string, opts: { attended: boolean; deleteAtCj?: boolean }
): Promise<DeclineOutcome> {
  const now = deps.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();

  // 1. Take it.
  const claim = new Date(now() + DECLINE_CLAIM_MS).toISOString();
  if (!(await deps.store.claimDecline(shopifyOrderId, iso(), claim))) return BUSY;
  const row = await deps.store.getOrder(shopifyOrderId);
  if (!row) return BUSY;
  const w: Work = {
    deps, id: shopifyOrderId, name: row.order_name || shopifyOrderId,
    link: `https://${deps.shop}/admin/orders/${shopifyOrderId}`, attended: opts.attended,
    now, iso, row, claim, cancelSentAt: row.cancel_sent_at ?? null
  };

  // 2. Already sent? Then only the read-back is left: it is never sent again.
  if (w.cancelSentAt) return readBack(w, null);

  // 3. Give up on a cancel that could not be sent within the hour.
  const started = Date.parse(row.decline_started_at ?? '');
  if (!Number.isFinite(started) || now() - started >= DECLINE_GIVE_UP_MS) {
    return stop(w, STOP_NO_ANSWER, 'PawScout could not get the answers it needs within an hour, so nothing was cancelled or refunded. Press Cancel and refund again to retry.');
  }

  // 4. Ask CJ.
  const held = await clearAtCj(w, opts.deleteAtCj === true);
  if (held) return held;

  // 5. Read Shopify. After a delete at CJ this is a second read, on purpose:
  // the delete took three calls to CJ, and the cancel goes out on what Shopify
  // shows now.
  const gate = await shopifyGate(w);
  if ('outcome' in gate) return gate.outcome;

  // 6. Send the cancel, once. The mark is on the row before the send, and only
  // one caller can write it, so no later call ever sends a second cancel.
  const sentAt = iso();
  if (!(await deps.store.markCancelSent(w.id, w.claim, sentAt))) return BUSY;
  w.cancelSentAt = sentAt;
  await deps.store.addOrderEvent(w.id, 'decline-cancel-sent', 'sent');
  const sent = await sendOrderCancel(deps.admin, w.id, STAFF_NOTE);
  if (sent.result === 'refused') {
    // A refusal is read back before it is believed.
    const back = await readCancelState(deps.admin, w.id);
    if (back.ok && back.state.cancelledAt) return readBack(w, back.state);
    const busy = sent.codes.every((c) => c === 'THROTTLED' || c === 'HTTP_429');
    return stop(w, STOP_SHOPIFY_REFUSED,
      busy
        ? 'Shopify was too busy to take the cancel. Nothing was cancelled or refunded. Press Cancel and refund again.'
        : `Shopify refused the cancel (${sent.codes.join(', ')}). Nothing was cancelled or refunded. Look at the order in Shopify.`,
      { detail: sent.codes.join(',') });
  }

  // 7. Read back.
  return readBack(w, null);
}

// ---- the steps -------------------------------------------------------------

/** Step 4. Null when CJ is clear (it holds no order for this purchase, shows
 *  it gone, or its unpaid order was deleted at the owner's press); else the
 *  outcome that ends this call. */
async function clearAtCj(w: Work, deleteAtCj: boolean): Promise<DeclineOutcome | null> {
  const cj = w.deps.cj;
  if (!cj) return wait(w, 'CJ is not connected');
  const ask = async (by: string): Promise<CjOrderAnswer | null> => {
    try { return await cj.askOrderByNumber(by); } catch { return null; }
  };
  // By the order number PawScout gives CJ; when that finds nothing and the
  // row records a CJ order id, once more by that id.
  let answer = await ask(w.id);
  if (answer?.held === 'none' && w.row.cj_order_id) answer = await ask(w.row.cj_order_id);
  if (!answer) return wait(w, 'CJ did not answer');
  if (answer.held === 'unreadable') return wait(w, 'CJ gave an answer PawScout cannot read');
  if (answer.held === 'none') {
    await w.deps.store.addOrderEvent(w.id, 'decline-cj-clear', 'none');
    return null;
  }
  const o = answer.order;
  if (o.orderNum !== w.id) return wait(w, 'CJ answered as another order');

  const status = o.status.toUpperCase();
  if (status === 'CANCELLED' || status === 'TRASH') {
    await w.deps.store.addOrderEvent(w.id, 'decline-cj-clear', `${o.cjOrderId} ${status}`);
    // What Delete at CJ writes when it finds an order already gone, so the
    // console and the owner emails count it as no CJ order.
    const trail = await w.deps.store.listOrderEvents(w.id);
    if (!trail.some((e) => e.kind === 'supplier-order-deleted' || e.kind === 'supplier-order-gone')) {
      await w.deps.store.addOrderEvent(w.id, 'supplier-order-gone', `${o.cjOrderId} ${status}`);
    }
    return null;
  }

  // CJ holds a live order.
  const word = statusWord(o.status);
  const detail = `${o.cjOrderId} ${word}`;
  if (o.paymentDate || (status !== 'CREATED' && status !== 'IN_CART')) {
    return stop(w, STOP_CJ_LIVE,
      `CJ holds an order for this purchase that may be paid (${o.cjOrderId}, ${word}). Nothing was cancelled or refunded. Settle it at CJ first, then press Cancel and refund again.`,
      { detail });
  }
  const unpaid = `CJ holds an unpaid order for this purchase (${o.cjOrderId}, ${word}). Nothing was cancelled or refunded. Remove it at CJ first: press Delete at CJ, cancel and refund if this order shows that button, or cancel it inside CJ, then press Cancel and refund again.`;
  if (!deleteAtCj) return stop(w, STOP_CJ_UNPAID, unpaid, { detail });

  // The combined press. Shopify is read first, with every one of its stops, so
  // nothing is deleted at CJ for an order Shopify will not let PawScout
  // cancel; then the claim is taken afresh, so the delete's calls to CJ start
  // with a full one.
  const gate = await shopifyGate(w);
  if ('outcome' in gate) return gate.outcome;
  if (!(await renew(w))) return BUSY;
  const del = await deleteAtSupplier(w.deps.store, cj, w.row);
  if (del.ok || del.gone) {
    // 'deleted' only for a delete of PawScout's own that CJ confirmed; an
    // order somebody else removed in the meantime is 'gone'.
    await w.deps.store.addOrderEvent(w.id, 'decline-cj-clear', `${o.cjOrderId} ${del.ok ? 'deleted' : 'gone'}`);
    return null;
  }
  // The owner reads the delete's own sentence; an email, were one ever due
  // here, gets the fixed one.
  return stop(w, STOP_CJ_UNPAID, del.error, { detail, emailText: unpaid });
}

/** Step 5. The order's state when Shopify shows it open, paid in full and not
 *  fulfilled; else the outcome that ends this call. */
async function shopifyGate(w: Work): Promise<{ state: CancelState } | { outcome: DeclineOutcome }> {
  const read = await readCancelState(w.deps.admin, w.id);
  if (!read.ok) return { outcome: await wait(w, 'Shopify did not answer') };
  const s = read.state;
  const notOurs = (reason: string, words: string) =>
    stop(w, reason, `Shopify shows this order as ${words}, so PawScout did not cancel it. Deal with it in Shopify.`);
  if (!s.exists) return { outcome: await notOurs('order-missing', 'not found') };
  if (s.cancelledAt) return { outcome: await endAlreadyCancelled(w) };
  const fin = (s.financialStatus ?? '').toUpperCase();
  const ful = (s.fulfillmentStatus ?? '').toUpperCase();
  if (fin === 'REFUNDED' || fin === 'PARTIALLY_REFUNDED' || fin === 'VOIDED') return { outcome: await notOurs('refunded', 'refunded') };
  if (ful === 'FULFILLED' || ful === 'PARTIALLY_FULFILLED') return { outcome: await notOurs('already-fulfilled', 'fulfilled') };
  if (fin !== 'PAID') return { outcome: await notOurs('not-paid', 'not paid in full') };
  return { state: s };
}

/** Step 7. `first` is a read already in hand (the one made after a refusal).
 *  At the press the order is read a few times; an unattended run reads once
 *  and leaves the rest to the next run. */
async function readBack(w: Work, first: CancelState | null): Promise<DeclineOutcome> {
  if (first && refundedInFull(first)) return endDeclined(w, first);
  let last = first;   // the newest state Shopify actually showed
  const pause = w.deps.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const reads = w.attended ? DECLINE_READBACKS : 1;
  for (let i = 0; i < reads; i++) {
    if (i > 0) await pause(DECLINE_READBACK_GAP_MS);
    const r = await readCancelState(w.deps.admin, w.id);
    if (!r.ok) continue;
    if (refundedInFull(r.state)) return endDeclined(w, r.state);
    last = r.state;
  }
  const sentAt = Date.parse(w.cancelSentAt ?? '');
  const sentAgo = Number.isFinite(sentAt) ? w.now() - sentAt : Infinity;
  const pending = !!last?.cancelledAt && last.refundPending > 0;
  const wasPending = reasonsOf(w.row).includes(REFUND_PENDING);

  // Cancelled, and the refund is on its way: neither finished nor failed.
  if (last && pending && sentAgo < REFUND_PENDING_GIVE_UP_MS) return refundOnItsWay(w, last, wasPending);
  // Once it was on its way, a read that shows it neither pending nor failed is
  // no ending: the order's money may lag behind the refund, or the list of
  // transactions could not be read this once.
  if (last?.cancelledAt && wasPending && !last.refundFailed && sentAgo < REFUND_PENDING_GIVE_UP_MS) return wait(w, 'Shopify has not shown the refund complete yet');
  // Over days of reads one will fail. The row remembers that Shopify showed
  // the order cancelled, so that is a wait, and never puts the button back.
  if (!last && wasPending) {
    if (sentAgo < REFUND_PENDING_GIVE_UP_MS) return wait(w, 'Shopify did not answer');
    return endUnconfirmed(w,
      `Shopify showed this order cancelled with its refund pending, but could not be read ${REFUND_PENDING_DAYS} days after the cancel was sent, so PawScout does not know whether the refund was completed. Check the refund in Shopify.`,
      'cancelled; refund pending when last read; Shopify could not be read');
  }
  if (sentAgo < DECLINE_GIVE_UP_MS) return wait(w, 'Shopify has not confirmed the cancel yet');

  // An hour or more after the cancel was sent, by what Shopify showed in this call.
  if (last?.cancelledAt) {
    const fin = statusWord(last.financialStatus ?? '');
    const owed = money(last.currency, last.netPaid);
    const [what, mark] = pending ? [`is still pending ${REFUND_PENDING_DAYS} days after the cancel was sent`, 'refund pending; ']
      : last.refundFailed ? ['failed', 'refund failed; ']
      : [`is not complete ${wasPending ? `${REFUND_PENDING_DAYS} days` : 'an hour or more'} after the cancel was sent`, ''];
    return endUnconfirmed(w,
      `Shopify shows this order cancelled, but its refund ${what} (${fin}, ${owed} not refunded). Check the refund in Shopify.`,
      `cancelled; ${mark}${fin}; net paid ${owed}`);
  }
  // The owner is told only what was read. No read that worked in this call
  // means PawScout does not know, and says that.
  if (!last) {
    return stop(w, STOP_NOT_CONFIRMED, 'Shopify could not be read an hour after the cancel was sent, so PawScout does not know whether this order was cancelled or refunded. Look at the order in Shopify before you press Cancel and refund again.');
  }
  const refundShown = Math.round(last.refunded * 100) > 0 ? `It shows ${money(last.currency, last.refunded)} refunded.` : 'Nothing shows as refunded.';
  return stop(w, STOP_NOT_CONFIRMED, `Shopify has not shown this order as cancelled an hour after the cancel was sent. ${refundShown} Look at the order in Shopify, or press Cancel and refund again.`);
}

/** Shopify shows the order cancelled and its refund pending. The first time,
 *  the row is marked and the owner is told: on the screen at the press, by one
 *  email from the 15 minute run. After that it is a plain wait. */
async function refundOnItsWay(w: Work, s: CancelState, marked: boolean): Promise<DeclineOutcome> {
  const phrase = 'Shopify shows the refund pending';
  const text = `Order ${w.name} is cancelled in Shopify and its refund of ${money(s.currency, s.refundPending)} is on its way. Shopify can show a refund as pending for up to 2 business days. PawScout reads the order again on each 15 minute run and emails you when the refund is complete, if it fails, or if it is still pending after ${REFUND_PENDING_DAYS} days.`;
  if (marked) return wait(w, phrase, text);
  return endMaybeTelling(w,
    w.attended ? null : (since) => ({ subject: `Order ${w.name} was cancelled, and its refund is on its way`, text: `${text}${deletedNote(since)} Order in Shopify: ${w.link}` }),
    () => w.deps.store.markRefundPending(w.id, w.claim, [...reasonsOf(w.row), REFUND_PENDING], w.iso()),
    ['decline-waiting', phrase],
    { state: 'waiting', text });
}

// ---- the endings -----------------------------------------------------------

/** Cancelled, but PawScout could not see the refund completed: it stops
 *  checking, and the owner is always emailed. */
async function endUnconfirmed(w: Work, text: string, detail: string): Promise<DeclineOutcome> {
  return endTelling(w,
    (since) => ({ subject: `Order ${w.name} was cancelled, but its refund could not be confirmed`, text: `${text}${deletedNote(since)} PawScout has stopped checking this order. Order in Shopify: ${w.link}` }),
    () => w.deps.store.endDecline(w.id, w.claim, 'cancelled', ['shopify-cancelled', REFUND_NOT_CONFIRMED], w.iso()),
    ['decline-unconfirmed', detail],
    { state: 'stopped', text });
}

/** Cancelled and refunded in full, read back from Shopify: the only way an
 *  order is ever called declined. The owner is always emailed. */
async function endDeclined(w: Work, s: CancelState): Promise<DeclineOutcome> {
  const paid = Math.round(s.received * 100) > 0;
  const refunded = money(s.currency, s.refunded);
  const day = /^\d{4}-\d{2}-\d{2}/.test(s.cancelledAt ?? '') ? s.cancelledAt!.slice(0, 10) : 'on a date PawScout could not read';
  return endTelling(w,
    (since) => {
      const first = paid
        ? `Order ${w.name} was cancelled in Shopify and ${refunded} was refunded to the customer's original payment method. PawScout read the order back and Shopify shows both.`
        : `Order ${w.name} was cancelled in Shopify. Nothing had been paid for it, so nothing was refunded. PawScout read the order back and Shopify shows it cancelled.`;
      const cj = cjLine(since);
      return {
        subject: `Order ${w.name} was cancelled and refunded in full`,
        text: `${first} Shopify sends the customer its own cancellation email.${cj ? ' ' + cj : ''} Order in Shopify: ${w.link}`
      };
    },
    () => w.deps.store.endDecline(w.id, w.claim, 'declined', [], w.iso()),
    ['decline-confirmed', `cancelled ${day}; refunded ${refunded}`],
    {
      state: 'declined',
      text: paid
        ? `Order ${w.name} is cancelled and ${refunded} was refunded in full. Shopify confirmed both.`
        : `Order ${w.name} is cancelled. Nothing had been paid for it, so nothing was refunded.`
    });
}

/** Somebody else cancelled the order in Shopify before PawScout sent anything
 *  (spec 7.8 step 3): it is recorded, no cancel is sent, and it is never
 *  called declined. */
async function endAlreadyCancelled(w: Work): Promise<DeclineOutcome> {
  const text = 'Shopify already shows this order as cancelled, so PawScout sent no cancel for it now. Check its refund in Shopify.';
  return endMaybeTelling(w, w.attended ? null : stoppedAlert(w, text),
    () => w.deps.store.endDecline(w.id, w.claim, 'cancelled', ['shopify-cancelled'], w.iso()),
    ['decline-stopped', 'already cancelled in Shopify'],
    { state: 'stopped', text });
}

/** STOP: the order goes back to held with the reason on it, never back into
 *  the queue. `text` is what the owner reads at the console. An unattended
 *  stop emails the owner; an attended one does not, because the owner is
 *  reading the answer. STOP_NOT_CONFIRMED always emails. */
async function stop(w: Work, reason: string, text: string, o: { detail?: string; emailText?: string } = {}): Promise<DeclineOutcome> {
  const kept = reasonsOf(w.row).filter((r) => !r.startsWith('cancel-refund-stopped') && !r.startsWith('awaiting-payment:') && r !== REFUND_PENDING && r !== reason);
  const mail = o.emailText ?? text;
  const alert = reason === STOP_NOT_CONFIRMED
    ? (since: OrderEventRow[]) => ({ subject: `Order ${w.name}: the cancel and refund could not be confirmed`, text: `${mail}${deletedNote(since)} Order in Shopify: ${w.link}` })
    : w.attended ? null : stoppedAlert(w, mail);
  return endMaybeTelling(w, alert,
    () => w.deps.store.endDecline(w.id, w.claim, 'held', [...kept, reason], w.iso()),
    ['decline-stopped', o.detail ? `${reason}: ${o.detail}` : reason],
    { state: 'stopped', text });
}

function stoppedAlert(w: Work, sentence: string): (since: OrderEventRow[]) => OwnerAlert {
  return (since) => ({ subject: `Order ${w.name}: the cancel and refund was stopped`, text: `${sentence}${deletedNote(since)} Order in Shopify: ${w.link}` });
}

type TrailLine = [OrderEventKind, string];

async function endMaybeTelling(
  w: Work, alert: ((since: OrderEventRow[]) => OwnerAlert) | null, end: () => Promise<boolean>, line: TrailLine, outcome: DeclineOutcome
): Promise<DeclineOutcome> {
  if (alert) return endTelling(w, alert, end, line, outcome);
  if (!(await end())) return BUSY;
  await w.deps.store.addOrderEvent(w.id, line[0], line[1]);
  return outcome;
}

/** An ending that emails tells first, then ends: a run killed between the two
 *  must not leave an order that looks handled and an owner who was never told
 *  (the order run's own rule). The claim is proved again before anything is
 *  written, so a caller that lost the order while it waited on the network
 *  leaves no email behind. An alert another caller already recorded for this
 *  decline is delivered by that caller or by the retry sweep, never twice. */
async function endTelling(
  w: Work, makeAlert: (since: OrderEventRow[]) => OwnerAlert, end: () => Promise<boolean>, line: TrailLine, outcome: DeclineOutcome
): Promise<DeclineOutcome> {
  if (!(await renew(w))) return BUSY;
  const since = await sinceStart(w);
  const alert = makeAlert(since);
  let recorded = false;
  if (alertState(since, alert.subject) === 'untold') {
    recorded = await recordAlertDue(w.deps.store, w.id, alert);
    if (!recorded) return wait(w, 'the alert could not be recorded');
  }
  if (!(await end())) return BUSY;
  await w.deps.store.addOrderEvent(w.id, line[0], line[1]);
  if (recorded) await deliverOrderAlert(w.deps.store, w.id, alert, w.deps.send, { dueRecorded: true });
  return outcome;
}

/** WAIT: the order stays 'declining' and a later run goes on. The trail gets
 *  the phrase once, not on every run. The sentence is chosen by the row, not
 *  by the step, so a wait after the cancel went out never says that nothing
 *  was cancelled. `text`, when given, is that sentence. */
async function wait(w: Work, phrase: string, text?: string): Promise<DeclineOutcome> {
  const since = await sinceStart(w);
  let newest: OrderEventRow | undefined;
  for (let i = since.length - 1; i >= 0 && !newest; i--) if (since[i].kind.startsWith('decline-')) newest = since[i];
  if (!(newest && newest.kind === 'decline-waiting' && newest.detail === phrase)) {
    await w.deps.store.addOrderEvent(w.id, 'decline-waiting', phrase);
  }
  return {
    state: 'waiting',
    text: text ?? (w.cancelSentAt
      ? SENT_WAIT_TEXT
      : `Not finished: ${phrase}. Nothing has been cancelled or refunded. PawScout tries again on each 15 minute run for up to an hour, and emails you the result.`)
  };
}

// ---- small things ----------------------------------------------------------

/** The caller proves it still holds the order and takes it for a full claim
 *  from now. False: another caller has it. */
async function renew(w: Work): Promise<boolean> {
  const until = new Date(w.now() + DECLINE_CLAIM_MS).toISOString();
  if (!(await w.deps.store.renewDecline(w.id, w.claim, until))) return false;
  w.claim = until;
  return true;
}

/** The trail lines of this decline: those after the newest `decline-started`
 *  line, or the whole trail when there is none. */
async function sinceStart(w: Work): Promise<OrderEventRow[]> {
  return sinceStartOf(w.deps.store, w.id);
}

async function sinceStartOf(store: TenantStore, shopifyOrderId: string): Promise<OrderEventRow[]> {
  const trail = await store.listOrderEvents(shopifyOrderId);
  for (let i = trail.length - 1; i >= 0; i--) if (trail[i].kind === 'decline-started') return trail.slice(i + 1);
  return trail;
}

const CJ_DELETED = ' deleted';

/** One sentence, with a space before it, when this decline deleted the order
 *  at CJ at the owner's press (its `decline-cj-clear` line says `<id>
 *  deleted`); else nothing. Every answer and every email of the decline
 *  carries it from then on. */
function deletedNote(since: OrderEventRow[]): string {
  for (const e of since) {
    const d = e.detail ?? '';
    if (e.kind === 'decline-cj-clear' && d.endsWith(CJ_DELETED) && d.length > CJ_DELETED.length) {
      return ` The unpaid order at CJ, ${d.slice(0, -CJ_DELETED.length)}, was deleted at your press and stays deleted.`;
    }
  }
  return '';
}

/** What the declined email says about CJ, from the `decline-cj-clear` lines
 *  of this decline: its own delete when there was one (a later run then reads
 *  that order as TRASH, which must not hide who deleted it), else the newest
 *  line; no line gives no sentence. */
function cjLine(since: OrderEventRow[]): string {
  const lines = since.filter((e) => e.kind === 'decline-cj-clear').map((e) => e.detail ?? '');
  const detail = lines.find((d) => d.endsWith(CJ_DELETED)) ?? lines[lines.length - 1] ?? '';
  if (detail === '') return '';
  if (detail === 'none') return 'CJ was asked first: it holds no order for this purchase.';
  const cut = detail.lastIndexOf(' ');
  if (cut <= 0) return '';
  const id = detail.slice(0, cut);
  const what = detail.slice(cut + 1);
  return what === 'deleted'
    ? `Its unpaid order at CJ, ${id}, was deleted first at your press.`
    : `CJ was asked first: it shows its order ${id} as ${what}.`;
}

/** A status as it may be written and shown: CJ's or Shopify's own word when it
 *  is one plain word, never free text (which could name the customer). */
function statusWord(s: string): string {
  return /^[A-Za-z_]{1,32}$/.test(s) ? s.toUpperCase() : UNKNOWN_STATUS;
}

function money(currency: string | null, amount: number): string {
  const figure = amount.toFixed(2);
  return currency && /^[A-Z]{3}$/.test(currency) ? `${currency} ${figure}` : figure;
}

function reasonsOf(row: OrderRow): string[] {
  if (!row.hold_reasons) return [];
  try {
    const a: unknown = JSON.parse(row.hold_reasons);
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}
