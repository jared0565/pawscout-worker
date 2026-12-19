// Which button an order may have in which state (order flow part 1b, spec
// 7.16). One table, pure: the orders list reads it to say which buttons to
// draw, and POST /api/order-action reads it to refuse anything else, whatever
// the page sends.
import type { OrderRow } from './tenant-store';
import { STOP_CJ_UNPAID } from './order-decline';

export const ORDER_ACTIONS = ['release', 'hold', 'stop', 'cj-delete-cancel-refund', 'cancel-refund', 'paid', 'unpaid', 'cj-delete'] as const;
export type OrderAction = typeof ORDER_ACTIONS[number];

/** The words on each button. "Stop in PawScout only" is what was called
 *  Cancel: it changes PawScout's own record and nothing in Shopify, and the
 *  name says so, so it cannot be mistaken for Cancel and refund. */
export const ORDER_ACTION_LABELS: Record<OrderAction, string> = {
  release: 'Release',
  hold: 'Hold',
  stop: 'Stop in PawScout only',
  'cj-delete-cancel-refund': 'Delete at CJ, cancel and refund',
  'cancel-refund': 'Cancel and refund',
  paid: 'I paid this',
  unpaid: 'Not paid after all',
  'cj-delete': 'Delete at CJ'
};

export const NOT_ALLOWED_TEXT = 'That action is not available for this order now. Reload the list.';
export const BUSY_TEXT = 'PawScout is working on this order right now. Try again in a few minutes.';
export const MOVED_ON_TEXT = 'This order has moved on. Reload the list.';
export const CANCEL_SCOPE_MISSING_TEXT = 'PawScout does not have Shopify\'s permission to cancel orders yet (write_orders). Add it to the app in Shopify\'s developer dashboard, then click Update in the shop. Nothing was changed.';

/** An order held for one of these is already dealt with in Shopify, or
 *  cannot be cancelled from here (spec 7.9): it has no Cancel and refund. A
 *  partly refunded order is finished in the Shopify admin. */
const NO_CANCEL_REFUND: ReadonlySet<string> = new Set(['refunded', 'on-hold', 'already-fulfilled']);

function holdReasons(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const a: unknown = JSON.parse(json);
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}

/** The buttons an order may have, in the order they are drawn.
 *  `cjGone`: the trail shows this order's CJ order deleted or gone.
 *  `cancelProven`: a cancel and refund has ended as declined on this shop at
 *  least once. Until then the combined button, which deletes at CJ and then
 *  refunds in one press, is not offered: its second half has to be known to
 *  work here before the first half is run for it. Absent means false. */
export function allowedOrderActions(
  o: Pick<OrderRow, 'status' | 'hold_reasons' | 'cj_order_id' | 'owner_paid_at'>,
  facts: { cjGone: boolean; cancelProven?: boolean }
): OrderAction[] {
  const reasons = holdReasons(o.hold_reasons);
  // Cancel and refund: on an order PawScout still holds (nothing sent to CJ
  // that the owner has been asked to pay), last in the row.
  const cancel: OrderAction[] = reasons.some((r) => NO_CANCEL_REFUND.has(r)) ? [] : ['cancel-refund'];
  switch (o.status) {
    case 'queued':
      return ['hold', 'stop', ...cancel];
    case 'held':
    case 'error': {
      // No Release once the CJ order is known to be deleted or gone: the row
      // still carries that order's id, which cannot be cleared, so a release
      // would ask the owner to pay an order that no longer exists.
      const base: OrderAction[] = facts.cjGone ? ['stop'] : ['release', 'stop'];
      // The combined button: only where a cancel and refund was stopped by an
      // unpaid CJ order, the owner has not marked that order paid, and CJ is
      // not already known to show it gone (then there is nothing to delete).
      const combined: OrderAction[] = o.status === 'held' && cancel.length > 0 && facts.cancelProven === true
        && !facts.cjGone && !o.owner_paid_at && reasons.includes(STOP_CJ_UNPAID)
        ? ['cj-delete-cancel-refund'] : [];
      return [...base, ...combined, ...cancel];
    }
    case 'awaiting-payment':
      if (!o.cj_order_id) return [];
      return [o.owner_paid_at ? 'unpaid' : 'paid'];
    case 'cancelled':
      // A cancelled order can still have an unpaid order at CJ, recorded or
      // not. Not once the owner marked it paid (CJ does not delete a paid
      // order), and not once CJ is known to show it gone.
      return !o.owner_paid_at && !facts.cjGone ? ['cj-delete'] : [];
    default:
      return [];
  }
}
