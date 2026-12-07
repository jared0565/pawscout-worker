/**
 * The tracking link a customer is given, for the Shopify fulfilment (and so
 * Shopify's shipping email) and for the inbox's order-status replies.
 *
 * CJ hands out a 17track link, and 17track answers "Not found" for a number
 * Royal Mail issued unless the viewer has enterprise access (order #1004,
 * QP343982701GB, 2026-12-07: 17track "Not found", Royal Mail "We're expecting
 * your parcel"). So a Royal Mail number (UPU S10: two letters, nine digits,
 * the issuing country GB) whose link is missing or a 17track page goes to
 * Royal Mail's own tracking page.
 *
 * Any other working link is kept as given: a hand fulfilment can carry the
 * real carrier's page (Parcelforce also issues numbers ending in GB, and its
 * own page tracks them better than Royal Mail's). A number with no usable link
 * gets a 17track lookup (CJ's carriers are rarely in Shopify's recognised list,
 * so without a url the buyer would see a bare, unclickable number).
 *
 * Known limit: the GB rule rests on one live parcel.
 */
const ROYAL_MAIL_S10 = /^[A-Z]{2}\d{9}GB$/;
const SEVENTEEN_TRACK = /^https?:\/\/([a-z0-9-]+\.)*17track\.net(\/|$|#|\?)/i;

/** A number Royal Mail issued (UPU S10 ending GB). */
export function isRoyalMailNumber(trackNumber: string | null | undefined): boolean {
  return ROYAL_MAIL_S10.test(String(trackNumber ?? '').trim().toUpperCase());
}

export function customerTrackingUrl(trackNumber: string, supplierUrl: string | null | undefined): string {
  const usable = !!supplierUrl && /^https?:\/\//i.test(supplierUrl);
  if (isRoyalMailNumber(trackNumber) && (!usable || SEVENTEEN_TRACK.test(supplierUrl!))) {
    return `https://www.royalmail.com/track-your-item#/tracking-results/${String(trackNumber).trim().toUpperCase()}`;
  }
  if (usable) return supplierUrl!;
  return `https://t.17track.net/en#nums=${encodeURIComponent(String(trackNumber ?? '').trim())}`;
}
