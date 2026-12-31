// When may a reply mention the affiliate programme? (Owner decision 2026-12-31.)
//
// The audit of every December reply found the programme in 20 of 25 general
// drafts, while only 4 of those senders had asked about it. One sender wrote
// that they were not looking for an affiliate arrangement and got the same
// paragraph again. The prompt alone could not hold the line, because it asked
// for the figures and for an on-point answer at once. So the code decides here,
// once per draft, and the prompt, the quality gate and the final clean-up all
// follow the same decision. Pure; the sender's own words and the reading only.
import type { ProgrammeLevel } from './draft-quality';
import type { Grounding } from './agents/types';
import type { ThreadReading } from './thread-read';
import { PARTNERSHIP_STANCE, asksForRate, detectPartnershipAsk, detectServicePitch, detectVolumePitch, refusesProgramme } from './partnership';

/** The text asks about partnering, collaborating, promoting us or commission. A
 * customer's percentage is a discount, so it never counts as a rate. */
export function asksAboutProgramme(text: string, customer = false): boolean {
  return detectPartnershipAsk(text) || (!customer && asksForRate(text))
    || /\bcommissions?\b/i.test(text) || /\b(?:type|kind|form|sort)s?\s+of\s+(?:partnership|collaboration)\b/i.test(text);
}

const OTHER_THAN_PROGRAMME = /\b(?:other than|besides|apart from|except|outside(?: of)?|without)\b[^?]{0,40}\b(?:affiliates?|referral|commissions?)\b/i;

function questionsIn(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n{2,}/).filter((s) => s.includes('?'));
}

/**
 * 'full': they asked about it, so answer from the policy, with the figures.
 * 'link': a service offer; one sentence with the link is allowed, no figures.
 * 'none': not a word about it (already told, refused, or never asked).
 */
export function programmeLevel(opts: {
  reading: ThreadReading | null | undefined;
  /** What the sender wrote since our last reply, quote-stripped. */
  openText: string;
  /** We have already introduced the programme on this thread. */
  introduced: boolean;
  /** They refused the programme earlier on this thread (pull request 45 review). */
  refusedBefore?: boolean;
  /** The thread is filed as an affiliate approach. */
  affiliateLane?: boolean;
}): ProgrammeLevel {
  const { reading, openText, introduced } = opts;
  // A refusal ends it, now and on later messages, unless they ask about our
  // commission or the affiliate programme in their own words. The reader's
  // paraphrase does not count: it repeats the word from the refusal.
  if (opts.refusedBefore || refusesProgramme(openText)) {
    return questionsIn(openText).some((q) => !refusesProgramme(q) && !OTHER_THAN_PROGRAMME.test(q)
      && (/\b(?:commissions?|affiliates?|referral)\b/i.test(q) || asksForRate(q))) ? 'full' : 'none';
  }
  const role = reading?.senderRole;
  const customer = role === 'customer';
  // The reader lists the open questions; the text's own question sentences are
  // the second source, so one it missed still gets its answer.
  const asked = [...(reading?.openAsks ?? []), ...questionsIn(openText)].some((q) => asksAboutProgramme(q, customer));
  if (asked) return 'full';
  if (introduced) return 'none';
  if (opts.affiliateLane || role === 'creator') return 'full';
  if (role === 'marketer') return 'link';
  if (!reading) {
    if (detectServicePitch(openText)) return 'link';
    if (detectVolumePitch(openText) || detectPartnershipAsk(openText)) return 'full';
  }
  return 'none';
}

const NO_PROGRAMME = 'Do not mention the affiliate programme, a partner code or commission in this reply: they did not ask about it, or we have already told them.';

/** The policy text an agent adds to its prompt. No level on the grounding (a
 * caller that never computed one) keeps the full policy, as before. */
export function partnershipPolicyFor(g: Grounding | null | undefined): string {
  const level = (g?.data as { programme?: ProgrammeLevel } | undefined)?.programme;
  if (level === 'none') return NO_PROGRAMME;
  // 'link': the service-offer rule in the shared scaffolding says all there is to say.
  return level === 'link' ? '' : PARTNERSHIP_STANCE;
}

/** The level an agent carries from its context to its prompt. */
export function programmeData(ctx: { programme?: ProgrammeLevel } | null | undefined): { programme: ProgrammeLevel } | undefined {
  return ctx?.programme ? { programme: ctx.programme } : undefined;
}
