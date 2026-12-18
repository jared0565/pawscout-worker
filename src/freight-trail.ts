import { parseDaysRange, type DayRange } from './logistics';

/**
 * The booking check's freight trail line, written and read in one place so
 * the writer and its readers cannot drift.
 *
 * The writer and the hold reader are used by the booking check in
 * src/fulfil-run.ts. The route reader is used by the inbox's order-status
 * agent, which needs the channel days the order was actually booked on, not
 * the route's synced row, which can be another channel (#1004 was booked on a
 * 5-9 day channel while the route row was a 4-9 day one). Kept apart from
 * src/fulfil-run.ts so the inbox does not import the fulfilment pipeline.
 */

const usd = (n: number) => `USD ${n.toFixed(2)}`;
const unitsText = (n: number) => `${n} unit${n === 1 ? '' : 's'}`;

/** The trail line for a live basket quote and the figure it was checked
 *  against: no name, address or supplier text, only route, count, the
 *  supplier's channel name and the two numbers. */
export function freightQuotedDetail(origin: string, dest: string, units: number, live: { priceUsd: number; days: string; name: string }, allowedUsd: number | null): string {
  const compared = allowedUsd == null ? `no synced ${origin}->${dest} rate to compare with` : `allowed for ${usd(allowedUsd)}`;
  return `${origin}->${dest}, ${unitsText(units)}: live ${usd(live.priceUsd)} via ${live.name} (${live.days} days); ${compared}`;
}

/** How a freight-mismatch hold's trail line starts; freightQuotedDetail
 *  follows it, so the line carries the live figure the owner was shown. */
export const FREIGHT_HOLD_PREFIX = 'freight-mismatch: ';

/** The live figure the newest freight-mismatch hold showed the owner, read
 *  back from that hold's own trail line (FREIGHT_HOLD_PREFIX, then
 *  freightQuotedDetail, whose "live USD n via" is the live figure). Releasing
 *  that hold approves this figure. Null when no such line stands, or the
 *  newest one cannot be read, and null is never taken as approval of anything. */
export function approvedFreightUsd(trail: { kind: string; detail: string | null }[]): number | null {
  for (let i = trail.length - 1; i >= 0; i--) {
    const e = trail[i];
    if (e.kind !== 'gate-held' || !e.detail?.startsWith(FREIGHT_HOLD_PREFIX)) continue;
    const m = /: live USD (\d+(?:\.\d+)?) via /.exec(e.detail);
    const n = m ? Number(m[1]) : NaN;
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** The newest freight-quoted line's route and live figure, or null when the
 *  trail has none or the newest one cannot be read. Only the newest line
 *  counts: an older quote is never taken in place of one that cannot be read.
 *  Reads the two parts freightQuotedDetail writes: the line starts "XX->YY, "
 *  and holds ": live USD n.nn via ". */
export function quotedLiveFromTrail(trail: { kind: string; detail: string | null }[]): { from: string; to: string; liveUsd: number } | null {
  for (let i = trail.length - 1; i >= 0; i--) {
    const e = trail[i];
    if (e.kind !== 'freight-quoted') continue;
    const detail = String(e.detail ?? '');
    const route = /^([A-Z]{2})->([A-Z]{2}), /.exec(detail);
    const live = /: live USD (\d+(?:\.\d+)?) via /.exec(detail);
    const n = live ? Number(live[1]) : NaN;
    return route && Number.isFinite(n) && n >= 0 ? { from: route[1], to: route[2], liveUsd: n } : null;
  }
  return null;
}

const QUOTED = /^([A-Z]{2})->([A-Z]{2}), \d+ units?: live USD \d+\.\d{2} via .* \(([^()]*) days\); (?:allowed for USD \d+\.\d{2}|no synced [A-Z]{2}->[A-Z]{2} rate to compare with)$/;

/** The route and channel days a freight-quoted line records, or null for any
 *  line freightQuotedDetail did not produce: an unknown shape gives no figure
 *  rather than a guessed one. */
export function quotedRouteFromTrail(detail: string | null | undefined): { from: string; to: string; transit: DayRange } | null {
  const m = QUOTED.exec(String(detail ?? ''));
  // The days are CJ's raw logisticAging: "5-9", "8~12", an en dash, a bare
  // "10", or with its own trailing "days". Anything else gives no figure.
  if (!m || !/^\d{1,3}(?:\s*[-~\u2013\u2014]\s*\d{1,3})?(?:\s*days?)?$/i.test(m[3].trim())) return null;
  const transit = parseDaysRange(m[3]);
  return transit ? { from: m[1], to: m[2], transit } : null;
}
