// Which button an order may have in which state (order flow part 1b, spec
// 7.16). One table, pure: the orders list reads it to say which buttons to
// draw, and POST /api/order-action reads it to refuse anything else, whatever
// the page sends.
import type { OrderRow } from './tenant-store';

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

/** The buttons an order may have, in the order they are drawn.
 *  `cjGone`: the trail shows this order's CJ order deleted or gone. */
export function allowedOrderActions(
  o: Pick<OrderRow, 'status' | 'hold_reasons' | 'cj_order_id' | 'owner_paid_at'>,
  facts: { cjGone: boolean }
): OrderAction[] {
  switch (o.status) {
    case 'queued':
      return ['hold', 'stop'];
    case 'held':
    case 'error':
      // No Release once the CJ order is known to be deleted or gone: the row
      // still carries that order's id, which cannot be cleared, so a release
      // would ask the owner to pay an order that no longer exists.
      return facts.cjGone ? ['stop'] : ['release', 'stop'];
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
