import type { AdminGraphql } from './shopify-admin';
import type { MoneyFacts } from './order-money';

// One read of what Shopify says an order's money is, in the shop's currency,
// plus its raw fraud recommendation. Nothing personal is asked for or kept: a
// country code is the only part of the address read. readOrderMoney takes an
// injected AdminGraphql caller, in the shape of readOrderGate.

export const ORDER_MONEY_QUERY = `query pawscoutOrderMoney($id: ID!) {
  order(id: $id) {
    sourceName
    discountCodes
    paymentGatewayNames
    risk { recommendation }
    shippingAddress { countryCodeV2 }
    currentTotalPriceSet { shopMoney { amount currencyCode } }
    currentTotalTaxSet { shopMoney { amount } }
    currentTotalDutiesSet { shopMoney { amount } }
    currentTotalAdditionalFeesSet { shopMoney { amount } }
    currentTotalDiscountsSet { shopMoney { amount } }
    totalShippingPriceSet { shopMoney { amount } }
    totalRefundedSet { shopMoney { amount } }
    transactions(first: 20) { kind status gateway test amountSet { shopMoney { amount } } fees { amount { amount currencyCode } } }
  }
}`;

export type MoneyRead = { ok: true; facts: MoneyFacts | null } | { ok: false; error: string };

type Rec = Record<string, unknown>;

const rec = (v: unknown): Rec | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null);

/** A money amount as a finite number. Throws (caught by the caller) when Shopify sent something that is not one. */
function amount(v: unknown, field: string): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${field} is not a number`);
  return n;
}

/** The shopMoney amount of a money set; a null or missing set counts as 0. */
function setAmount(order: Rec, field: string): number {
  const set = rec(order[field]);
  const shop = set ? rec(set.shopMoney) : null;
  if (!shop || shop.amount == null) return 0;
  return amount(shop.amount, field);
}

const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** Never throws. facts null: Shopify has no such order. ok false: could not tell. */
export async function readOrderMoney(admin: AdminGraphql, shopifyOrderId: string): Promise<MoneyRead> {
  try {
    const data = await admin(ORDER_MONEY_QUERY, { id: `gid://shopify/Order/${shopifyOrderId}` });
    const order = rec(data.order);
    if (!order) return { ok: true, facts: null };

    const price = rec(rec(order.currentTotalPriceSet)?.shopMoney);
    const currency = strOrNull(price?.currencyCode);
    if (!currency) throw new Error('currentTotalPriceSet has no currencyCode');

    // Pence, so 0.50 + 0.12 is exactly 0.62.
    const duties = Math.round(setAmount(order, 'currentTotalDutiesSet') * 100) + Math.round(setAmount(order, 'currentTotalAdditionalFeesSet') * 100);

    let feePence = 0;
    let feeSeen = false;
    let feeMixed = false;
    let customerPaid = false;
    const txs = Array.isArray(order.transactions) ? order.transactions : [];
    for (const raw of txs) {
      const t = rec(raw);
      if (!t) continue;
      if (t.status !== 'SUCCESS' || (t.kind !== 'SALE' && t.kind !== 'CAPTURE') || t.test === true) continue;
      const paidNow = amount(rec(rec(t.amountSet)?.shopMoney)?.amount ?? 0, 'transactions.amountSet');
      const gateway = typeof t.gateway === 'string' ? t.gateway : '';
      if (paidNow > 0 && gateway.toLowerCase() !== 'manual') customerPaid = true;
      for (const f of Array.isArray(t.fees) ? t.fees : []) {
        const a = rec(rec(f)?.amount);
        if (!a) continue;
        feeSeen = true;
        if (a.currencyCode !== currency) feeMixed = true;
        else feePence += Math.round(amount(a.amount, 'transactions.fees') * 100);
      }
    }

    const risk = rec(order.risk);
    const country = rec(order.shippingAddress)?.countryCodeV2;
    return {
      ok: true,
      facts: {
        currency,
        paid: amount(price?.amount, 'currentTotalPriceSet'),
        tax: setAmount(order, 'currentTotalTaxSet'),
        duties: duties / 100,
        shipping: setAmount(order, 'totalShippingPriceSet'),
        discounts: setAmount(order, 'currentTotalDiscountsSet'),
        refunded: setAmount(order, 'totalRefundedSet'),
        fee: feeSeen && !feeMixed ? feePence / 100 : null,
        gateways: strList(order.paymentGatewayNames),
        sourceName: strOrNull(order.sourceName),
        discountCodes: strList(order.discountCodes),
        verdict: risk && risk.recommendation != null ? String(risk.recommendation) : null,
        customerPaid,
        shipCountry: strOrNull(country),
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
