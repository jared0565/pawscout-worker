import { isNewsletterShaped } from './html-text';
import type { ParsedEmail } from './types';

export interface AuthResults {
  spf: 'pass' | 'fail' | 'none';
  dkim: 'pass' | 'fail' | 'none';
  dmarc: 'pass' | 'fail' | 'none';
}

function verdict(blob: string, key: string): 'pass' | 'fail' | 'none' {
  const m = blob.match(new RegExp(`(?<![\\w-])${key}(?![\\w-])=(\\w+)`, 'i'));
  if (!m) return 'none';
  const v = m[1].toLowerCase();
  return v === 'pass' ? 'pass' : v === 'fail' || v === 'softfail' ? 'fail' : 'none';
}

/** Read SPF/DKIM/DMARC out of the Authentication-Results header Email Routing adds. */
export function parseAuthResults(headers: Record<string, string>): AuthResults {
  const blob = headers['authentication-results'] ?? '';
  return { spf: verdict(blob, 'spf'), dkim: verdict(blob, 'dkim'), dmarc: verdict(blob, 'dmarc') };
}

/** Auto-responders, bulk/list mail, and no-reply senders: store + label, never reply/alert. */
export function isAutomated(p: ParsedEmail): boolean {
  const h = p.headers;
  if (/^auto-/i.test((h['auto-submitted'] ?? '').trim())) return true;
  if (/\b(bulk|list|junk)\b/i.test(h['precedence'] ?? '')) return true;
  if (h['list-unsubscribe'] || h['list-id']) return true;
  if (/no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon|postmaster|bounce/i.test(p.from.email)) return true;
  // A formatted-only platform newsletter carries no list headers (the 19
  // TikTok Shop mails on the 2026-11-19 export had none). Once its HTML is
  // read, the classifier could take it for a person, so its shape decides
  // (design 2026-11-19, 1a). Only formatted-only mail is judged this way.
  if (p.textFromHtml && p.html && isNewsletterShaped(p.html)) return true;
  return false;
}

/** Hard spam signal: DMARC failure means the sender domain is likely spoofed. */
export function isHardSpam(auth: AuthResults): boolean {
  return auth.dmarc === 'fail';
}

/** Most Message-IDs one thread match binds. D1 allows 100 bound parameters per
 * query (the shop takes one), and a long reply chain carried more, which failed
 * the store and lost the email (inbox audit 2026-12-05, theme T01). */
export const THREAD_MATCH_REFS_MAX = 50;

/** The Message-IDs to match a new message's thread on: its own id (so a
 * redelivered or re-ingested copy finds the thread it is already stored in),
 * In-Reply-To, the chain's root and its newest references, without blanks or
 * duplicates and at most THREAD_MATCH_REFS_MAX of them. The lookup matches any
 * of them; the order only decides which survive the cap. */
export function threadMatchRefs(messageId: string | null, inReplyTo: string | null, references: readonly string[]): string[] {
  const refs = references.filter(Boolean);
  const newest = refs.slice(-(THREAD_MATCH_REFS_MAX - 3));
  const ordered = [messageId, inReplyTo, refs[0], ...newest].filter((r): r is string => !!r);
  return [...new Set(ordered)].slice(0, THREAD_MATCH_REFS_MAX);
}

/** Re:/Fwd:/AW:/SV: prefix-stripped, lowercased subject for thread matching. */
export function normalizeSubject(subject: string): string {
  return subject.replace(/^(\s*(re|fwd?|aw|sv)\s*:\s*)+/i, '').trim().toLowerCase().slice(0, 200);
}
