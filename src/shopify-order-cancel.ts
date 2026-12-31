import { AdminGraphqlError, AdminHttpError, type AdminGraphql } from './shopify-admin';

// Order flow part 1b: one read of an order's cancel state in Shopify, and one
// cancel mutation. Both take an injected AdminGraphql caller, in the shape of
// readOrderMoney, and neither ever throws. Nothing personal is asked for.
//
// The cancel refunds in full and cannot be taken back, and orderCancel carries
// no idempotency key at 2026-04, so what each answer is taken to MEAN is the
// whole job of sendOrderCancel: "Shopify said no" (refused: the cancel did not
// run) is told apart from "it may have reached Shopify" (unknown: only reading
// the order back can tell).

export const ORDER_CANCEL_STATE_QUERY = `query pawscoutOrderCancelState($id: ID!) {
  order(id: $id) {
    cancelledAt
    displayFinancialStatus
    displayFulfillmentStatus
    netPaymentSet { shopMoney { amount currencyCode } }
    totalReceivedSet { shopMoney { amount } }
    totalRefundedSet { shopMoney { amount } }
    transactions(first: 50) { kind status amountSet { shopMoney { amount } } }
  }
}`;

// restock: false is deliberate (spec 7.8 step 4): asking Shopify to put the
// stock back would add units on top of a size PawScout is holding at zero.
export const ORDER_CANCEL_MUTATION = `mutation pawscoutOrderCancel($orderId: ID!, $staffNote: String) {
  orderCancel(orderId: $orderId, reason: OTHER, restock: false, notifyCustomer: true, refundMethod: { originalPaymentMethodsRefund: true }, staffNote: $staffNote) {
    job { id done }
    orderCancelUserErrors { field message code }
  }
}`;

export interface CancelState {
  exists: boolean; cancelledAt: string | null; financialStatus: string | null; fulfillmentStatus: string | null;
  currency: string | null; netPaid: number; received: number; refunded: number;
  refundPending: number;    // what Shopify shows as refunds still on their way
  refundFailed: boolean;    // a refund that Shopify shows as failed
}
export type CancelStateRead = { ok: true; state: CancelState } | { ok: false; error: string };
export type CancelSend =
  | { result: 'accepted'; jobId: string | null }
  | { result: 'refused'; codes: string[] }     // Shopify said no: the cancel did not run
  | { result: 'unknown'; error: string };      // it may have reached Shopify: only a read can tell

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The shopMoney amount of a money set, as a finite number. Throws (caught by
 *  the caller) when it is missing or not a number: an amount PawScout cannot
 *  read is never taken for zero, because zero here means "refunded in full". */
function setAmount(order: Rec, field: string): number {
  const v = rec(rec(order[field])?.shopMoney)?.amount;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${field} is not a number`);
  return n;
}

/** The refunds that are not settled, from the order's transactions. While a
 *  refund is pending Shopify goes on reading the order PAID with the full net
 *  payment, so this is the only place it shows. A list, or a line in it, that
 *  cannot be read is no pending refund seen, never a failed read: the money
 *  sets above still say whether the order is refunded in full. Test
 *  transactions count, so a test order takes the same path as a real one. */
function openRefunds(order: Rec): { refundPending: number; refundFailed: boolean } {
  let pence = 0;
  let refundFailed = false;
  for (const raw of Array.isArray(order.transactions) ? order.transactions : []) {
    const t = rec(raw);
    if (!t || t.kind !== 'REFUND') continue;
    if (t.status === 'FAILURE' || t.status === 'ERROR') refundFailed = true;
    if (t.status !== 'PENDING') continue;
    const amount = Number(rec(rec(t.amountSet)?.shopMoney)?.amount);
    if (Number.isFinite(amount) && amount > 0) pence += Math.round(amount * 100);
  }
  return { refundPending: pence / 100, refundFailed };
}

/** Never throws. `exists` false: Shopify answered that it has no such order.
 *  ok false: could not tell (the call failed, or the answer could not be read). */
export async function readCancelState(admin: AdminGraphql, shopifyOrderId: string): Promise<CancelStateRead> {
  try {
    const data = await admin(ORDER_CANCEL_STATE_QUERY, { id: `gid://shopify/Order/${shopifyOrderId}` });
    // Only an explicit null says the order is gone. An answer with no `order`
    // in it at all says nothing, and is "could not tell".
    if (data.order === null) {
      return { ok: true, state: { exists: false, cancelledAt: null, financialStatus: null, fulfillmentStatus: null, currency: null, netPaid: 0, received: 0, refunded: 0, refundPending: 0, refundFailed: false } };
    }
    const order = rec(data.order);
    if (!order) throw new Error('the answer holds no order');
    return {
      ok: true,
      state: {
        exists: true,
        cancelledAt: strOrNull(order.cancelledAt),
        financialStatus: strOrNull(order.displayFinancialStatus),
        fulfillmentStatus: strOrNull(order.displayFulfillmentStatus),
        currency: strOrNull(rec(rec(order.netPaymentSet)?.shopMoney)?.currencyCode),
        netPaid: setAmount(order, 'netPaymentSet'),
        received: setAmount(order, 'totalReceivedSet'),
        refunded: setAmount(order, 'totalRefundedSet'),
        ...openRefunds(order)
      }
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Shopify shows the order cancelled, and what it received less what it
 *  refunded is nothing, in whole pence. */
export function refundedInFull(s: CancelState): boolean {
  return !!s.cancelledAt && Math.round(s.netPaid * 100) === 0;
}

/** A code is kept only in this form; anything else is written OTHER. Shopify's
 *  own message is never kept: it can name the customer. */
const CODE = /^[A-Za-z0-9_]{1,40}$/;
const safeCode = (v: unknown): string => (typeof v === 'string' && CODE.test(v) ? v : 'OTHER');
const orOther = (codes: string[]): string[] => (codes.length ? codes : ['OTHER']);

/** Sends the cancel to Shopify, marked `once` so the caller never re-sends it
 *  after an answer that leaves its fate unknown. Never throws. The cancel runs
 *  as a job at Shopify, so `accepted` does not mean done: the order is read
 *  back until it shows cancelled and refunded. */
export async function sendOrderCancel(admin: AdminGraphql, shopifyOrderId: string, staffNote: string): Promise<CancelSend> {
  let data: Rec;
  try {
    data = await admin(ORDER_CANCEL_MUTATION, { orderId: `gid://shopify/Order/${shopifyOrderId}`, staffNote }, { once: true });
  } catch (e) {
    if (e instanceof AdminGraphqlError) {
      // A server fault reported inside a 200 answer: Shopify may have run it.
      if (e.codes.includes('INTERNAL_SERVER_ERROR')) return { result: 'unknown', error: 'INTERNAL_SERVER_ERROR' };
      return { result: 'refused', codes: orOther(e.codes.map(safeCode)) };
    }
    if (e instanceof AdminHttpError) {
      // Below 500 Shopify turned the call away (401, 403, 404, or 429 once
      // the retries were used up). At 500 or above it may have run it.
      return e.status < 500 ? { result: 'refused', codes: [`HTTP_${e.status}`] } : { result: 'unknown', error: e.message };
    }
    // The request itself failed: it may have reached Shopify.
    return { result: 'unknown', error: e instanceof Error ? e.message : String(e) };
  }
  const payload = rec(data.orderCancel);
  if (!payload) return { result: 'unknown', error: 'no payload' };
  const errors = Array.isArray(payload.orderCancelUserErrors) ? payload.orderCancelUserErrors : [];
  if (errors.length) return { result: 'refused', codes: errors.map((u) => safeCode(rec(u)?.code)) };
  return { result: 'accepted', jobId: strOrNull(rec(payload.job)?.id) };
}
