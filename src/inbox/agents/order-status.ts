// src/inbox/agents/order-status.ts
import type { CategoryAgent, AgentContext, Grounding } from './types';
import { recentOrdersForEmail, type CustomerOrder } from '../../shopify-orders';
import { customerTrackingUrl, isRoyalMailNumber, customerCarrierName, isSupplierLink } from '../../tracking-link';
import { quotedRouteFromTrail } from '../../freight-trail';
import { bandAfterDispatch, resolveLogistics } from '../../logistics';
import type { OrderRow } from '../../tenant-store';

function pick(list: CustomerOrder[], message: string): CustomerOrder | null {
  // Try to match #-prefixed order number first (e.g., "#1001").
  // Known limitation: if customer names two different order numbers, only the first #-match is tried.
  const hashMatch = message.match(/#(\d{3,})/);
  if (hashMatch) {
    const hit = list.find((o) => o.name.replace(/\D/g, '') === hashMatch[1]);
    if (hit) return hit;
  }

  // Fall back to bare 3+ digit token (e.g., "1001").
  const bareMatch = message.match(/\b(\d{3,})\b/);
  if (bareMatch) {
    const hit = list.find((o) => o.name.replace(/\D/g, '') === bareMatch[1]);
    if (hit) return hit;
  }

  // Fallback: single order or none.
  return list.length === 1 ? list[0] : null;
}

const FRIENDLY: Record<string, string> = {
  IN_TRANSIT: 'on its way',
  OUT_FOR_DELIVERY: 'out for delivery',
  DELIVERED: 'delivered',
  FULFILLED: 'dispatched',
  UNFULFILLED: 'being prepared',
  PARTIALLY_FULFILLED: 'partly dispatched'
};

export const orderStatusAgent: CategoryAgent = {
  category: 'order-status',
  displayName: 'Order Status',
  description: 'Looks up the customer\'s order + tracking from Shopify',
  department: 'service',
  commercial: true,

  async ground(ctx: AgentContext): Promise<Grounding> {
    try {
      if (!ctx.admin) return hedge('Order lookup is not connected right now; ask the customer for their order number and say you will check.');
      const list = await recentOrdersForEmail(ctx.admin, ctx.contactEmail);
      if (list.length === 0) return hedge('No order found for this email; ask for the order number or the email used at checkout.');
      const order = pick(list, ctx.latestMessage);
      if (!order) return hedge('Multiple orders found; ask which order number they mean.');

      // A stockout-parked order must NEVER read as "being prepared": overlay the
      // fulfilment pipeline's own state from D1. Best-effort - a lookup failure
      // keeps the plain Shopify status (which is at worst vague, never false).
      let stockout = false;
      let row: OrderRow | null = null;
      let holds: string[] = [];
      try {
        row = await ctx.store.getOrderByName(order.name);
        const parsed: unknown = row?.hold_reasons ? JSON.parse(row.hold_reasons) : [];
        holds = Array.isArray(parsed) ? parsed.filter((h): h is string => typeof h === 'string') : [];
        stockout = row?.status === 'error' && holds.some((h) => h.startsWith('stockout'));
      } catch { /* keep the Shopify status */ }

      // PawScout is cancelling and refunding this order right now, or a cancel
      // and refund was stopped and waits for the owner (order flow part 1b).
      // Nothing about it is settled yet, so nothing is stated: not "being
      // prepared", and not "cancelled" or "refunded" either, even when Shopify
      // already shows the cancel. The draft waits for the owner.
      if (row?.status === 'declining' || (row?.status === 'held' && holds.some((h) => h.startsWith('cancel-refund-stopped')))) {
        return {
          confident: true,
          quotesFigure: false,
          holdReason: 'order_being_cancelled',
          facts: `Order ${order.name} is with the team, who are dealing with it now. Do NOT say it is being prepared or dispatched, do NOT give a dispatch or delivery estimate, and do NOT say it has been cancelled or refunded. Say the team is looking at the order and will be in touch by email. Never mention pricing, profit or a supplier.`,
          data: { ...order, withTeam: true }
        };
      }

      // Shopify shows the order cancelled, whoever cancelled it: it is never
      // "being prepared" (F14). A refund is stated only when Shopify shows the
      // order refunded in full; otherwise nothing is said about one and the
      // draft waits for the owner. No reason is given, also for an order
      // PawScout itself cancelled and refunded: the owner presses that button
      // for any reason (the customer asked, a duplicate, a doubt), PawScout
      // does not know which, and Shopify shows none.
      if (order.cancelledAt) {
        const at = Date.parse(order.cancelledAt);
        const on = Number.isFinite(at) ? dayMonth(at) : null;
        const refunded = order.financialStatus === 'REFUNDED';
        const declined = row?.status === 'declined';
        const facts = `Order ${order.name} was cancelled${on ? ` on ${on}` : ''}${refunded ? ' and refunded in full' : ''}.`
          + ' Do NOT say it is being prepared or dispatched and do NOT give a delivery estimate.'
          + (refunded ? '' : ' Do NOT say whether it was refunded.')
          + ' Never mention pricing, profit or a supplier.';
        return {
          confident: true,
          quotesFigure: true,
          ...(refunded ? {} : { holdReason: 'refund_not_confirmed' }),
          facts,
          data: { ...order, cancelled: { on, refunded, declined } }
        };
      }

      if (stockout) {
        return {
          confident: true,
          quotesFigure: false,
          facts: `Order ${order.name} is temporarily HELD: an item is unexpectedly out of stock and the team is arranging the quickest resolution for the customer (a restock or a prompt refund, their choice). Do NOT say the order is being prepared or dispatched, do NOT give any dispatch or delivery estimate, and do NOT promise a specific outcome or date. Reassure them the team is already on it and will be in touch with their options very soon, and apologise for the delay.`,
          data: { ...order, stockout: true }
        };
      }

      const status = FRIENDLY[order.displayFulfillmentStatus] ?? 'being processed';
      const estimate = await deliveryEstimate(ctx, row, order.displayFulfillmentStatus);
      let facts = `Order ${order.name} is ${status}.`;
      if (estimate && !estimate.overdue) {
        facts += ` It left the warehouse on ${estimate.left} and is expected to arrive between ${estimate.between}. Give the customer this window; do NOT say a delivery date cannot be given, and do NOT name the country it ships from.`;
      } else if (estimate) {
        // CJ may not have recorded a delivery yet, so the apology is conditional.
        facts += ` It left the warehouse on ${estimate.left}, and its usual delivery time has now passed (the latest expected day was ${estimate.last}). If the customer says it has not arrived, apologise for the wait and say the team will look into it. Do NOT give a new delivery date or name the country it ships from.`;
      }
      return {
        confident: true,
        quotesFigure: true,
        facts,
        data: estimate ? { ...order, estimate } : order
      };
    } catch (e) {
      console.warn(`orderStatusAgent.ground failed: ${(e as Error).message}`);
      return hedge('Could not look up the order; ask for the order number and offer to check.');
    }
  },

  promptFragment(g: Grounding): string {
    void g;
    return 'You are the order-status specialist. Report only the grounded order status. Never invent an order number, status, date, or tracking number. When the grounded facts give an expected delivery window, state it plainly; never say a delivery date cannot be given when one is grounded. A precise status/tracking line is appended after your reply, so do NOT restate the tracking number from that appendix. If no order is grounded, ask in the first sentence for the order number or the email used at checkout. After confirming status, a brief relationship touch is welcome but no pressure. Example (no order grounded): "Happy to check that for you. Could you share your order number or the email you used at checkout?"';
  },

  deterministicAppendix(g: Grounding): string | null {
    if (!g.confident) return null;
    const o = g.data as (CustomerOrder & {
      stockout?: boolean; estimate?: Estimate; withTeam?: boolean;
      cancelled?: { on: string | null; refunded: boolean; declined: boolean };
    }) | undefined;
    if (!o) return null;
    // Neither of these prints a tracking number or a status.
    if (o.withTeam) return `Order ${o.name}: our team is looking at this order and will be in touch by email.`;
    if (o.cancelled) return `Order ${o.name}: cancelled${o.cancelled.on ? ` on ${o.cancelled.on}` : ''}${o.cancelled.refunded ? ', refunded in full' : ''}.`;
    if (o.stockout) return `Order ${o.name}: temporarily held - an item is unexpectedly out of stock. Our team is arranging the quickest resolution and will contact you with your options.`;
    // A window is only printed while it is still ahead; past it, the line
    // keeps the dispatch day and gives no date that has already gone by.
    const state = o.estimate
      ? `dispatched on ${o.estimate.left}${o.estimate.overdue ? '' : `, expected between ${o.estimate.between}`}`
      : (FRIENDLY[o.displayFulfillmentStatus] ?? 'being processed');
    if (!o.tracking) return `Order ${o.name}: ${state}.`;
    const name = customerCarrierName(o.tracking.number, o.tracking.company);
    const carrier = name ? ` (${name})` : '';
    // The link Shopify holds is the one written at fulfilment, which for an
    // older order can be a 17track page that shows a Royal Mail number as
    // "Not found"; the customer gets the link that works for the number.
    // With no link held, only a Royal Mail number gets one: a 17track lookup
    // for any other number could be the same dead page.
    const held = o.tracking.url && !isSupplierLink(o.tracking.url) ? o.tracking.url : null;
    const link = held || isRoyalMailNumber(o.tracking.number) ? customerTrackingUrl(o.tracking.number, held) : null;
    const url = link ? `: ${link}` : '';
    return `Order ${o.name}: ${state}, tracking ${o.tracking.number}${carrier}${url}`;
  }
};

/** `between` reads "9 and 15 December", or "30 December and 5 January". */
type Estimate = { left: string; between: string; last: string; overdue: boolean };

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_MS = 86_400_000;
const dayMonth = (ms: number) => { const d = new Date(ms); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const betweenDays = (a: number, b: number) => {
  const x = new Date(a), y = new Date(b);
  return x.getUTCMonth() === y.getUTCMonth() ? `${x.getUTCDate()} and ${dayMonth(b)}` : `${dayMonth(a)} and ${dayMonth(b)}`;
};

/**
 * When a dispatched order should arrive, from three real figures only: the
 * day CJ says the parcel left its warehouse, the channel days the order was
 * booked on (its own freight-quoted trail line, never the route's synced
 * row, which can be another channel), and the owner's logistics settings
 * (bandAfterDispatch: transit + customs if cross-border + slack). Any figure
 * missing, CJ unreachable, or an order not yet left or already delivered:
 * null, and the reply keeps the plain status. `overdue` once the last day
 * of the window has passed.
 */
async function deliveryEstimate(ctx: AgentContext, row: OrderRow | null, shopifyStatus: string): Promise<Estimate | null> {
  // Shopify's order-level status has no delivered value (a delivered order
  // still reads FULFILLED), so CJ's own status decides below.
  if (shopifyStatus !== 'FULFILLED') return null;
  if (!ctx.cj || !row?.cj_order_id) return null;
  try {
    const events = await ctx.store.listOrderEvents(row.shopify_order_id);
    const newest = [...events].reverse().find((e) => e.kind === 'freight-quoted');
    const quote = quotedRouteFromTrail(newest?.detail);
    if (!quote) return null;
    const dispatch = await ctx.cj.getDispatch(row.cj_order_id);
    // Only a parcel CJ says is still travelling gets a window: DELIVERED,
    // CANCELLED, an unknown or an empty status gives none.
    if (!dispatch?.dispatchedAt || dispatch.status.trim().toUpperCase() !== 'SHIPPED') return null;
    const band = bandAfterDispatch(quote.transit, quote.from, quote.to, resolveLogistics(ctx.cfg?.fulfil));
    if (!band) return null;
    const left = Date.parse(`${dispatch.dispatchedAt.slice(0, 10)}T00:00:00Z`);
    if (!Number.isFinite(left)) return null;
    const last = left + band.max * DAY_MS;
    return { left: dayMonth(left), between: betweenDays(left + band.min * DAY_MS, last), last: dayMonth(last), overdue: Date.now() >= last + DAY_MS };
  } catch (e) {
    console.warn(`orderStatusAgent delivery estimate skipped: ${(e as Error).message}`);
    return null;
  }
}

function hedge(facts: string): Grounding { return { confident: false, quotesFigure: false, facts }; }
