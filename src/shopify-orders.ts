import type { AdminGraphql } from './shopify-admin';
import { findCustomerByEmail } from './shopify-catalog';
import { customerCarrierName, isSupplierLink } from './tracking-link';

export type CustomerOrder = {
  name: string;
  displayFulfillmentStatus: string;
  financialStatus: string;
  tracking: { number: string; company: string | null; url: string | null } | null;
  createdAt: string;
  /** When the order was cancelled in Shopify, by anyone; null while it is not. */
  cancelledAt: string | null;
};

const ORDERS_BY_CUSTOMER = `query pawscoutCustomerOrders($id: ID!, $first: Int!) {
  customer(id: $id) {
    orders(first: $first, sortKey: CREATED_AT, reverse: true) {
      edges { node {
        name displayFulfillmentStatus displayFinancialStatus createdAt cancelledAt
        fulfillments(first: 1) { trackingInfo(first: 1) { number company url } }
      } }
    }
  }
}`;

export async function recentOrdersForEmail(admin: AdminGraphql, email: string, first = 5): Promise<CustomerOrder[]> {
  const cust = await findCustomerByEmail(admin, email);
  if (!cust) return [];
  const data = await admin(ORDERS_BY_CUSTOMER, { id: cust.customerId, first });
  const edges = ((data.customer as { orders?: { edges?: { node: Record<string, unknown> }[] } })?.orders?.edges) ?? [];
  return edges.map((e) => {
    const n = e.node;
    const f = ((n.fulfillments as { trackingInfo?: { number?: string; company?: string; url?: string }[] }[]) ?? [])[0];
    const t = f?.trackingInfo?.[0];
    return {
      name: String(n.name ?? ''),
      displayFulfillmentStatus: String(n.displayFulfillmentStatus ?? 'UNKNOWN'),
      financialStatus: String(n.displayFinancialStatus ?? 'UNKNOWN'),
      createdAt: String(n.createdAt ?? ''),
      cancelledAt: typeof n.cancelledAt === 'string' && n.cancelledAt !== '' ? n.cancelledAt : null,
      // The one place every inbox reader takes the carrier and link from: the
      // supplier's channel name and addresses never reach a customer.
      tracking: t && t.number
        ? {
            number: String(t.number),
            company: customerCarrierName(String(t.number), t.company ? String(t.company) : null) || null,
            url: t.url && !isSupplierLink(String(t.url)) ? String(t.url) : null
          }
        : null
    };
  });
}
