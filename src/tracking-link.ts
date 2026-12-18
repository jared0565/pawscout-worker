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
 * The supplier's own channel name (for example "CJPacket Special line") and
 * its web addresses are never given to a customer (owner's standing rule; F20
 * in the order-flow spec). A real carrier name a hand fulfilment stored always
 * wins; only an empty name, or one naming the supplier, is replaced or dropped.
 * A link is the supplier's when its host (lower-cased, one trailing dot removed)
 * contains "cj", the same fail-closed reach as the name rule; the path and the
 * query are never looked at.
 *
 * Known limit: the GB rule rests on one live parcel.
 */
const ROYAL_MAIL_S10 = /^[A-Z]{2}\d{9}GB$/;
const SEVENTEEN_TRACK = /^https?:\/\/([a-z0-9-]+\.)*17track\.net(\/|$|#|\?)/i;

/** A number Royal Mail issued (UPU S10 ending GB). */
export function isRoyalMailNumber(trackNumber: string | null | undefined): boolean {
  return ROYAL_MAIL_S10.test(String(trackNumber ?? '').trim().toUpperCase());
}

/** True when the text names the supplier (contains "cj" in any case). */
export function namesSupplier(text: string | null | undefined): boolean {
  return /cj/i.test(String(text ?? ''));
}

/** True when the link's host (lower-cased, one trailing dot removed) contains "cj". Never throws. */
export function isSupplierLink(url: string | null | undefined): boolean {
  try {
    const host = new URL(String(url ?? '').trim()).hostname.toLowerCase().replace(/\.$/, '');
    return host.includes('cj');
  } catch {
    return false;
  }
}

/** The carrier name a customer may be given: a stored real carrier, else Royal Mail for its number, else none. */
export function customerCarrierName(trackNumber: string | null | undefined, storedCompany?: string | null): string {
  const stored = String(storedCompany ?? '').trim();
  if (stored && !namesSupplier(stored)) return stored;
  return isRoyalMailNumber(trackNumber) ? 'Royal Mail' : '';
}

export function customerTrackingUrl(trackNumber: string, supplierUrl: string | null | undefined): string {
  const usable = !!supplierUrl && /^https?:\/\//i.test(supplierUrl) && !isSupplierLink(supplierUrl);
  if (isRoyalMailNumber(trackNumber) && (!usable || SEVENTEEN_TRACK.test(supplierUrl!))) {
    return `https://www.royalmail.com/track-your-item#/tracking-results/${String(trackNumber).trim().toUpperCase()}`;
  }
  if (usable) return supplierUrl!;
  return `https://t.17track.net/en#nums=${encodeURIComponent(String(trackNumber ?? '').trim())}`;
}
