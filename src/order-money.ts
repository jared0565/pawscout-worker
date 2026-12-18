import type { TenantConfig } from './types';

/**
 * One order's own profit, worked from what Shopify says the customer paid and
 * what CJ charges for the goods and their delivery. Pure: no I/O, no clock, no
 * store. The reads that fill these shapes live elsewhere; this module holds the
 * sum, its settings and the two fixed texts (the trail line and the console
 * row line), so the writer and its readers cannot drift.
 *
 * Every figure is worked in whole pence and divided by 100 at the end, so the
 * shown figures add up.
 */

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

const pence = (n: number) => Math.round(n * 100);
const money = (n: number) => n.toFixed(2);
/** A finite number of zero or more; anything else (NaN, Infinity, negative, undefined) cannot be right. */
const sound = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** The three constants (minimum profit, delivery margin, fixed fee) become settings later. */
export function moneySettings(cfg: TenantConfig): MoneySettings {
  return {
    minProfit: 3,
    deliveryMarginPct: 10,
    // the same expression retailPriceGbp uses for its exchange rate
    usdToShop: cfg.pricing.fxUsdToGbp * (1 + cfg.pricing.fxBufferPct / 100),
    feeRate: cfg.profit?.paymentsFeeRate ?? 0.025,
    feeFixed: 0,
  };
}

export function profitSum(facts: MoneyFacts, cost: CjCost, commission: number, s: MoneySettings): SumResult {
  if (!Number.isFinite(cost.itemsUsd) || !(cost.itemsUsd > 0)) return { ok: false, why: 'no CJ item price' };
  if (!Number.isFinite(cost.deliveryUsd) || cost.deliveryUsd < 0 || (cost.deliveryUsd === 0 && cost.basis === 'quote' && !cost.domestic)) {
    return { ok: false, why: 'no CJ delivery figure' };
  }
  if (!Number.isFinite(s.usdToShop) || !(s.usdToShop > 0)) return { ok: false, why: 'no exchange rate' };
  if (!Number.isFinite(facts.paid) || facts.paid < 0) return { ok: false, why: 'no paid amount' };
  if (![s.feeRate, s.feeFixed, s.deliveryMarginPct, s.minProfit].every(sound)) return { ok: false, why: 'a setting cannot be right' };
  if (![facts.tax, facts.duties, facts.refunded, commission].every(sound) || (facts.fee !== null && !sound(facts.fee))) {
    return { ok: false, why: 'a money figure cannot be right' };
  }

  const margin = cost.basis === 'quote' ? 1 + s.deliveryMarginPct / 100 : 1;
  const paid = pence(facts.paid);
  const tax = pence(facts.tax);
  const duties = pence(facts.duties);
  const cjItems = pence(cost.itemsUsd * s.usdToShop);
  const cjDelivery = pence(cost.deliveryUsd * s.usdToShop * margin);
  const feeEstimated = facts.fee === null;
  const fee = pence(facts.fee ?? facts.paid * s.feeRate + s.feeFixed);
  const comm = pence(commission);
  const profit = paid - tax - duties - cjItems - cjDelivery - fee - comm;
  const minimum = pence(s.minProfit);
  return {
    ok: true,
    sum: {
      paid: paid / 100, tax: tax / 100, duties: duties / 100,
      cjItems: cjItems / 100, cjDelivery: cjDelivery / 100,
      fee: fee / 100, feeEstimated, commission: comm / 100, refunded: pence(facts.refunded) / 100,
      profit: profit / 100, minimum: minimum / 100, basis: cost.basis, passes: profit >= minimum,
    },
  };
}

const basisText = (b: 'quote' | 'bill') => (b === 'quote' ? "on CJ's quote" : "on CJ's bill");

/** The trail line: fixed copy. */
export function sumLine(sum: ProfitSum): string {
  const fee = `fee ${money(sum.fee)}${sum.feeEstimated ? ' (estimated)' : ''}`;
  const refund = sum.refunded > 0 ? `; refunded ${money(sum.refunded)}` : '';
  return `profit GBP ${money(sum.profit)}: paid ${money(sum.paid)}, tax ${money(sum.tax)}, duties ${money(sum.duties)}, `
    + `CJ items ${money(sum.cjItems)}, CJ delivery ${money(sum.cjDelivery)}, ${fee}, commission ${money(sum.commission)}; `
    + `${basisText(sum.basis)}; minimum ${money(sum.minimum)}${refund}`;
}

/** The console row line: fixed copy, parts joined by the middle dot the console already uses. */
export function moneyRowText(view: MoneyView | null): string {
  if (!view) return '';
  const parts: string[] = [];
  const sum = view.sum;
  if (sum) {
    const cj = Math.round(sum.cjItems * 100) + Math.round(sum.cjDelivery * 100);
    const inner = [
      `paid ${money(sum.paid)}`,
      `tax ${money(sum.tax)}`,
      ...(sum.duties > 0 ? [`duties ${money(sum.duties)}`] : []),
      `CJ ${money(cj / 100)}`,
      `fee ${money(sum.fee)}${sum.feeEstimated ? ' estimated' : ''}`,
      ...(sum.commission > 0 ? [`commission ${money(sum.commission)}`] : []),
    ].join(', ');
    parts.push(`Profit GBP ${money(sum.profit)} (${inner}) ${basisText(sum.basis)}`);
    if (sum.refunded > 0) parts.push(`refunded ${money(sum.refunded)}`);
    if (!sum.passes) parts.push(`BELOW the minimum of GBP ${money(sum.minimum)}`);
  } else {
    parts.push(view.why ? `Profit not worked out: ${view.why}` : 'Profit not worked out yet');
  }
  const verdict = view.verdict ?? (view.readAt === null ? 'not read yet' : 'none given');
  parts.push(`Shopify fraud verdict: ${verdict}`);
  // When Shopify was read: only for a time that starts like an ISO time.
  if (typeof view.readAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(view.readAt)) {
    parts.push(`read ${view.readAt.slice(0, 16).replace('T', ' ')} UTC`);
  }
  parts.push('shown only, nothing acts on this yet');
  return parts.join(' \u00B7 ');
}
