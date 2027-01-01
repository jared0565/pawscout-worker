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
import { AFFILIATE_APPLY_URL } from './affiliate-link';
import { COMMISSION_COMPUTATION_SENTENCE, COMMISSION_TIERS_SENTENCE, COMMISSION_TIMING_SENTENCE, PARTNERSHIP_STANCE, asksForRate, detectPartnershipAsk, detectServicePitch, detectVolumePitch, refusesProgramme } from './partnership';

/** The text asks about partnering, collaborating, promoting us or commission. A
 * customer's percentage is a discount, so it never counts as a rate. */
export function asksAboutProgramme(text: string, customer = false): boolean {
  return detectPartnershipAsk(text) || (!customer && asksForRate(text))
    || /\bcommissions?\b/i.test(text) || /\b(?:type|kind|form|sort)s?\s+of\s+(?:partnership|collaboration)\b/i.test(text);
}

// A question about applying, the code or being paid, from someone we have already
// told about the programme ("Do I need a website to apply?").
const APPLYING = /\bappl(?:y|ying|ied|ications?)\b|\b(?:sign(?:ing)?[- ]?up|join(?:ing)?|enrol(?:l?ing)?)\b|\b(?:discount|partner|affiliate|referral|my|the) codes?\b|\bdashboard\b|\b(?:followers?|subscribers?|programmes?|programs?)\b|\b(?:get|be|are|am) (?:\w+ )?paid\b|\bpay ?outs?\b|\bthe form\b|\bpaypal\b|\bbank transfers?\b|\bpayment methods?\b/i;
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
  const asked = [...(reading?.openAsks ?? []), ...questionsIn(openText)]
    .some((q) => asksAboutProgramme(q, customer) || (introduced && !customer && APPLYING.test(q)));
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

// Owner 2027-01-01: "PayPal for now", the partner pays PayPal's fees, and they
// give us their address by replying to the approval email. The terms page says so.
const PAYMENT_METHOD =
  'For now we pay partners by PayPal, and by no other method, and any PayPal fees are the partner\'s to pay. '
  + 'A partner gives us their PayPal address once approved, by replying to their approval email; the application does not ask for it. '
  + 'Say these things only if they ask how they are paid. ';

// For someone already told about the programme (owner go 2026-12-31): the facts to
// answer from, not the introduction again. Every line is on
// the application page or the terms page; tests/inbox-answer-first.test.ts holds them to that.
// A function, not a constant: this file and partnership.ts load each other, so its
// sentences may not exist yet while this file is being set up.
const programmeFacts = (): string =>
  'PARTNERSHIP POLICY. We have already told them about our affiliate programme, so do not introduce it again and do not repeat the rate or the link unless they ask for it. '
  + 'Answer exactly what they asked, in the first sentence, from these facts only: '
  + `The application is at ${AFFILIATE_APPLY_URL} and takes about two minutes; all its fields are required: name, email, a link to a channel (a blog, YouTube, Instagram or similar, so they do not need a website of their own), something about their audience, and how they would promote us. `
  + 'After applying they click a link in an email within 48 hours; then we check the channel and answers, our team reviews some applications, and we email the outcome either way. We give no date for that. The application does not state a minimum number of followers; say it that way and never say that there is no minimum. '
  + 'Approved partners receive their own discount code and a results dashboard; nobody gets a code before that. '
  + `${COMMISSION_COMPUTATION_SENTENCE} ${COMMISSION_TIERS_SENTENCE} ${COMMISSION_TIMING_SENTENCE} `
  + 'Orders placed with their own name, email or address earn nothing. Coupon, deal and cashback sites cannot apply. '
  + PAYMENT_METHOD
  + 'If these facts do not answer a question, never guess: say plainly that we cannot confirm that in this email, and do not send them to the terms for it. '
  + `Only when they ask for the terms themselves, they are at ${AFFILIATE_APPLY_URL.replace(/apply$/, 'terms')}. `
  + 'The affiliate programme is the only partnership we run. Never agree a different rate, never offer store access, and do not book calls.';

/** The policy text an agent adds to its prompt. No level on the grounding (a
 * caller that never computed one) keeps the full policy, as before. */
export function partnershipPolicyFor(g: Grounding | null | undefined): string {
  const { programme: level, told } = (g?.data ?? {}) as { programme?: ProgrammeLevel; told?: boolean };
  if (level === 'none') return NO_PROGRAMME;
  // 'link': the service-offer rule in the shared scaffolding says all there is to say.
  if (level === 'link') return '';
  if (level !== 'full') return PARTNERSHIP_STANCE;
  return told ? programmeFacts() : `${PARTNERSHIP_STANCE} ${PAYMENT_METHOD.trim()}`;
}

/** The level an agent carries from its context to its prompt. */
export function programmeData(ctx: { programme?: ProgrammeLevel; programmeTold?: boolean } | null | undefined): { programme: ProgrammeLevel; told: boolean } | undefined {
  return ctx?.programme ? { programme: ctx.programme, told: !!ctx.programmeTold } : undefined;
}
