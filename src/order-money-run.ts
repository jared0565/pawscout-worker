import type { TenantStore, OrderRow, OrderMoneyRow, OrderEventRow } from './tenant-store';
import type { AdminGraphql } from './shopify-admin';
import type { CjClient, CjDetail } from './cj';
import type { TenantConfig } from './types';
import type { OrderLineItem } from './fulfil';
import { readOrderMoney } from './shopify-order-money';
import { moneySettings, profitSum, sumLine, type CjCost, type MoneyFacts, type MoneyView, type ProfitSum, type SumResult } from './order-money';
import { quotedLiveFromTrail } from './freight-trail';
import { CJ_CALL_GAP_MS } from './variant-freight';

/**
 * "See the money", part 1a: the observer step that runs last in the order
 * run. For a few orders a run it reads what Shopify says the order's money
 * is, what CJ quoted and billed, works out the order's own profit and records
 * it (the order_money row and one trail line when the answer changes). It acts
 * on nothing: it never writes to an order, never holds, cancels, refunds or
 * emails, and a figure that cannot be right is recorded as no answer.
 */

export const MONEY_READS_PER_RUN = 5;
export const MONEY_LOOKBACK_DAYS = 45;
export const MONEY_CLAIM_MINUTES = 10;

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** What addOrderEvent keeps of a detail; the newest line is compared cut the same way. */
const TRAIL_DETAIL_MAX = 300;

type CjBill = NonNullable<Awaited<ReturnType<CjClient['getOrderBill']>>>;
type Quote = { itemsUsd: number; deliveryUsd: number; domestic: boolean; from: string; to: string };

const pence = (n: number) => Math.round(n * 100);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const iso = (ms: number) => new Date(ms).toISOString();

/** When an order's money should be read next. It is done only past the
 *  look-back: a settled order is still read once a day, so a refund, a late
 *  fee or a commission change shows within a day. `billRead` means a bill
 *  with a usable figure, or of a deleted or cancelled CJ order, was used. An
 *  order PawScout cancelled and refunded ('declined') is settled as one
 *  cancelled in Shopify is. */
export function nextMoneyRead(i: { ageHours: number; status: OrderRow['status']; hasCjOrder: boolean; feeRecorded: boolean; billRead: boolean; billPaid: boolean }): { done: true } | { done: false; afterMinutes: number } {
  if (i.ageHours > MONEY_LOOKBACK_DAYS * 24) return { done: true };
  const feeSettled = i.feeRecorded || i.ageHours > 48;
  const ended = i.status === 'cancelled' || i.status === 'declined';
  const cjSettled = i.hasCjOrder
    ? i.billRead && (i.billPaid || i.status === 'fulfilled' || ended)
    : ended;
  if (feeSettled && cjSettled) return { done: false, afterMinutes: 1440 };
  return { done: false, afterMinutes: i.ageHours < 2 ? 15 : 360 };
}

/** The price PawScout holds for the size a line names: matched by sku, or the
 *  only size when there is just one. Null when it cannot be told, and for the
 *  placeholder size, whose price is the product's (the low end of a range). */
export function storedUnitPriceUsd(detail: CjDetail, sku: string): number | null {
  const variants = Array.isArray(detail?.variants) ? detail.variants : [];
  // The matchVariant rule in src/fulfil-run.ts: by sku, else the sole size;
  // never a size with no id or the placeholder size 'default'.
  const v = (sku && variants.find((x) => x?.sku === sku)) || (variants.length === 1 ? variants[0] : undefined);
  if (!v?.vid || v.vid === 'default') return null;
  const price = v.sellPriceUsd;
  return isNum(price) && price > 0 ? price : null;
}

const parse = (text: string | null): unknown => {
  if (text == null) return null;
  try { return JSON.parse(text) as unknown; } catch { return null; }
};
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** What each ProfitSum field must hold. Typed over every key of ProfitSum, so
 *  a field added to the type and not listed here fails the type check. */
const PROFIT_SUM_FIELDS: { [K in keyof ProfitSum]: 'number' | 'boolean' | 'basis' } = {
  paid: 'number', tax: 'number', duties: 'number', cjItems: 'number', cjDelivery: 'number',
  fee: 'number', feeEstimated: 'boolean', commission: 'number', refunded: 'number',
  profit: 'number', minimum: 'number', basis: 'basis', passes: 'boolean',
};

/** A whole ProfitSum, or null for any other shape (an older or unexpected
 *  row), so the console is never handed a sum it cannot show. */
function wholeSum(v: unknown): ProfitSum | null {
  const s = rec(v);
  if (!s) return null;
  for (const [key, want] of Object.entries(PROFIT_SUM_FIELDS)) {
    const x = s[key];
    const ok = want === 'number' ? isNum(x) : want === 'boolean' ? typeof x === 'boolean' : x === 'quote' || x === 'bill';
    if (!ok) return null;
  }
  return s as unknown as ProfitSum;
}

/** What the console is given for one order. */
export function moneyView(row: OrderMoneyRow | undefined): MoneyView | null {
  if (!row) return null;
  const sumResult = rec(parse(row.sum_json));
  const sum = sumResult?.ok === true ? wholeSum(sumResult.sum) : null;
  const why = sumResult?.ok === false && typeof sumResult.why === 'string' ? sumResult.why : null;
  const facts = rec(parse(row.facts_json));
  const verdict = facts && typeof facts.verdict === 'string' ? facts.verdict : null;
  return { sum, why, verdict, readAt: row.facts_at };
}

/** The bill an earlier run stored, when it may stand in for a read that
 *  threw: it was read for the order's current CJ order (`forOrder`), and no
 *  supplier-order-deleted or supplier-order-gone line in the trail is newer
 *  than it. Null otherwise, and for a bill or row that cannot be read. */
function usableStoredBill(row: OrderMoneyRow | null, cjOrderId: string, trail: OrderEventRow[]): CjBill | null {
  const b = rec(parse(row?.cj_bill_json ?? null));
  const billAt = row?.cj_bill_at;
  if (!b || typeof b.status !== 'string' || typeof b.forOrder !== 'string' || b.forOrder !== cjOrderId || !billAt) return null;
  if (trail.some((e) => (e.kind === 'supplier-order-deleted' || e.kind === 'supplier-order-gone') && e.at > billAt)) return null;
  const fig = (v: unknown) => (isNum(v) ? v : null);
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  return {
    status: b.status, itemsUsd: fig(b.itemsUsd), deliveryUsd: fig(b.deliveryUsd), totalUsd: fig(b.totalUsd),
    paymentDate: text(b.paymentDate), cjOrderCode: text(b.cjOrderCode), numericId: text(b.numericId),
  };
}

/** A bill of a CJ order that was deleted or cancelled. */
const billOfGoneOrder = (b: CjBill): boolean => {
  const status = b.status.trim().toUpperCase();
  return status === 'TRASH' || status === 'CANCELLED';
};

/** What CJ charges, from its bill. Null for a deleted or cancelled CJ order,
 *  and for a bill without a figure that can be used. A figure CJ did not send
 *  is null and is never read as 0. */
function billCost(b: CjBill): CjCost | null {
  if (billOfGoneOrder(b)) return null;
  const split = isNum(b.itemsUsd) && isNum(b.deliveryUsd);
  if (isNum(b.totalUsd) && b.totalUsd > 0) {
    // CJ's total is what CJ charges: its split is used only when it adds up to it.
    if (split && Math.abs(pence(b.itemsUsd!) + pence(b.deliveryUsd!) - pence(b.totalUsd)) <= 1) {
      return { itemsUsd: b.itemsUsd!, deliveryUsd: b.deliveryUsd!, basis: 'bill', domestic: false };
    }
    return { itemsUsd: b.totalUsd, deliveryUsd: 0, basis: 'bill', domestic: false };
  }
  if (b.totalUsd === null && split) return { itemsUsd: b.itemsUsd!, deliveryUsd: b.deliveryUsd!, basis: 'bill', domestic: false };
  return null;
}

/** The whole basket at the stored prices plus the newest live delivery quote,
 *  or null. Never a quote for part of a basket: one line that cannot be
 *  priced gives no quote at all. Uses stored data only and makes no CJ call. */
async function basketQuote(store: TenantStore, order: OrderRow, trail: OrderEventRow[]): Promise<Quote | null> {
  const live = quotedLiveFromTrail(trail);
  if (!live) return null;
  const lines = parse(order.line_items_json);
  if (!Array.isArray(lines) || lines.length === 0) return null;
  let itemsCents = 0;
  for (const raw of lines as unknown[]) {
    const li = rec(raw) as Partial<OrderLineItem> | null;
    if (!li || !li.cjPid || !isNum(li.quantity) || !(li.quantity > 0)) return null;
    const row = await store.getWarehouseProduct(li.cjPid);
    if (!row) return null;
    const detail = rec(parse(row.detail)) as CjDetail | null;
    if (!detail) return null;
    const price = storedUnitPriceUsd(detail, li.sku ?? '');
    if (price === null) return null;
    itemsCents += Math.round(li.quantity * price * 100);
  }
  return { itemsUsd: itemsCents / 100, deliveryUsd: live.liveUsd, domestic: live.from === live.to, from: live.from, to: live.to };
}

/** Reads and records one order's money. Answers whether it was read (true)
 *  or failed (false); undefined when another run holds the read. */
async function observeOne(
  store: TenantStore, admin: AdminGraphql, cj: Pick<CjClient, 'getOrderBill'>, cfg: TenantConfig, order: OrderRow,
  now: number, pause: (ms: number) => Promise<void>
): Promise<boolean | undefined> {
  const id = order.shopify_order_id;
  const nowIso = iso(now);
  if (!(await store.claimOrderMoneyRead(id, nowIso, iso(now + MONEY_CLAIM_MINUTES * MINUTE_MS)))) return undefined;
  const row = await store.getOrderMoney(id);

  const read = await readOrderMoney(admin, id);
  if (!read.ok) {
    // The query asks for nothing personal, and Shopify's errors name fields, not people.
    console.warn(`order money: Shopify read failed for order ${id}: ${read.error.slice(0, 300)}`);
    const failed: SumResult = { ok: false, why: 'Shopify could not be read' };
    await store.saveOrderMoney(id, { nextReadAt: iso(now + HOUR_MS), done: false, ...(row?.sum_json ? {} : { sumJson: JSON.stringify(failed) }) }, nowIso);
    return false;
  }
  if (read.facts === null) {
    const gone: SumResult = { ok: false, why: 'Shopify has no such order' };
    await store.saveOrderMoney(id, { sumJson: JSON.stringify(gone), nextReadAt: null, done: true }, nowIso);
    return true;
  }
  const facts: MoneyFacts = read.facts;

  const trail = await store.listOrderEvents(id);
  const quote = await basketQuote(store, order, trail);

  // The bill used: the one read now, when it is the CJ order asked for (by
  // its SD id or its numeric id); after a null, or an answer as another
  // order, none; after a throw, the stored one only when it still belongs to
  // this CJ order (usableStoredBill). Without a CJ order, none. The log lines
  // never carry CJ's own text: its errors can echo an address.
  let fresh: CjBill | null = null;
  let bill: CjBill | null = null;
  const cjOrderId = order.cj_order_id;
  if (cjOrderId) {
    await pause(CJ_CALL_GAP_MS);
    let got: CjBill | null | undefined;
    try {
      got = await cj.getOrderBill(cjOrderId);
    } catch {
      got = undefined;
      console.warn(`order money: CJ bill read failed for order ${id}`);
    }
    if (got === undefined) {
      bill = usableStoredBill(row, cjOrderId, trail);
    } else if (got && got.cjOrderCode !== cjOrderId && got.numericId !== cjOrderId) {
      console.warn(`order money: CJ answered as another order for order ${id}`);
    } else {
      fresh = got;
      bill = got;
    }
  }

  const cost: CjCost | null = (bill ? billCost(bill) : null)
    ?? (quote ? { itemsUsd: quote.itemsUsd, deliveryUsd: quote.deliveryUsd, basis: 'quote', domestic: quote.domestic } : null);
  const sum: SumResult = cost
    ? profitSum(facts, cost, await store.affiliateCommissionForOrder(id), moneySettings(cfg))
    : { ok: false, why: 'no CJ cost yet' };

  const line = `${sum.ok ? sumLine(sum.sum) : `not worked out: ${sum.why}`}; verdict ${facts.verdict ?? 'none given'}`;
  const newest = [...trail].reverse().find((e) => e.kind === 'money-read');
  if ((newest?.detail ?? null) !== line.slice(0, TRAIL_DETAIL_MAX)) await store.addOrderEvent(id, 'money-read', line);

  const next = nextMoneyRead({
    ageHours: (now - Date.parse(order.created_at)) / HOUR_MS,
    status: order.status,
    hasCjOrder: !!order.cj_order_id,
    feeRecorded: facts.fee !== null,
    // A bill with no usable figure never settles a row.
    billRead: bill !== null && (billCost(bill) !== null || billOfGoneOrder(bill)),
    billPaid: bill !== null && bill.paymentDate !== null,
  });
  await store.saveOrderMoney(id, {
    factsJson: JSON.stringify(facts),
    ...(quote ? { cjQuoteJson: JSON.stringify(quote) } : {}),
    ...(fresh ? { cjBillJson: JSON.stringify({ ...fresh, forOrder: cjOrderId }) } : {}),
    sumJson: JSON.stringify(sum),
    nextReadAt: next.done ? null : iso(now + next.afterMinutes * MINUTE_MS),
    done: next.done,
  }, nowIso);
  return true;
}

/** Reads and records the money of up to MONEY_READS_PER_RUN orders. Never
 *  throws. Acts on nothing. */
export async function observeOrderMoney(
  store: TenantStore, admin: AdminGraphql, cj: Pick<CjClient, 'getOrderBill'>, cfg: TenantConfig,
  opts?: { clock?: () => number; pause?: (ms: number) => Promise<void> }
): Promise<{ read: number; failed: number }> {
  const clock = opts?.clock ?? Date.now;
  const pause = opts?.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const out = { read: 0, failed: 0 };
  const now = clock();
  // These two catches can only see a store (D1) error or a bug: the Shopify
  // read never throws, and the CJ call has its own try in observeOne. So the
  // error's name and the start of its message are safe to log.
  let orders: OrderRow[];
  try {
    orders = await store.ordersNeedingMoneyRead(iso(now), iso(now - MONEY_LOOKBACK_DAYS * 24 * HOUR_MS), MONEY_READS_PER_RUN);
  } catch (e) {
    console.warn(`order money: the orders to read could not be listed: ${errorText(e)}`);
    return out;
  }
  for (const order of orders) {
    try {
      const r = await observeOne(store, admin, cj, cfg, order, now, pause);
      if (r === true) out.read++;
      else if (r === false) out.failed++;
    } catch (e) {
      console.warn(`order money read failed for order ${order.shopify_order_id}: ${errorText(e)}`);
      out.failed++;
    }
  }
  return out;
}

/** An error's name and the first 200 characters of its message, for a log
 *  line; for anything thrown that is not an Error, only its type. Never throws. */
export function errorText(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message.slice(0, 200)}` : `a thrown ${e === null ? 'null' : typeof e}`;
}
