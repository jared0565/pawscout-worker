/**
 * The tracking link a customer is given, for the Shopify fulfilment (and so
 * Shopify's shipping email) and for the inbox's order-status replies.
 *
 * A number Royal Mail issued (UPU S10: two letters, nine digits, the issuing
 * country GB) goes to Royal Mail's own tracking page. CJ hands out a 17track
 * link for these, and 17track answers "Not found" for Royal Mail numbers unless
 * the viewer has enterprise access (order #1004, QP343982701GB, 2026-12-07:
 * 17track "Not found", Royal Mail "We're expecting your parcel").
 *
 * Every other number keeps the supplier's own link, else a 17track lookup by
 * number (CJ's carriers are rarely in Shopify's recognised list, so without a
 * url the buyer would see a bare, unclickable number).
 *
 * Known limit: the GB rule rests on one live parcel. Parcelforce also issues
 * numbers that end in GB; Royal Mail's page is still the closer match for them
 * than a 17track page that shows nothing.
 */
const ROYAL_MAIL_S10 = /^[A-Z]{2}\d{9}GB$/;

export function customerTrackingUrl(trackNumber: string, supplierUrl: string | null | undefined): string {
  const n = String(trackNumber ?? '').trim().toUpperCase();
  if (ROYAL_MAIL_S10.test(n)) return `https://www.royalmail.com/track-your-item#/tracking-results/${n}`;
  if (supplierUrl && /^https?:\/\//i.test(supplierUrl)) return supplierUrl;
  return `https://t.17track.net/en#nums=${encodeURIComponent(String(trackNumber ?? '').trim())}`;
}
