// src/inbox/draft-quality.ts
//
// RUNTIME draft-quality gate. Pure, deterministic scorers that encode the reply bar
// (owner voice = a WARM, polite wrapper AROUND a grounded answer), plus findDraftIssues
// which turns failures into actionable revision feedback. This runs INSIDE the worker
// on every draft (and Regenerate): the system self-corrects in production rather than
// relying on dev-time tuning. No I/O, no LLM.
//
// Voice policy (owner decision 2026-06-30): courtesy phrases ("thank you for getting in
// touch", "please do not hesitate") are ALLOWED - the prior pass that banned them
// over-corrected against the owner's actual voice. The gate now enforces the failure
// modes the owner actually edits out: a reply with NO substance (only courtesy +
// sign-off), an over-long reply, or a missing direct answer when one is owed.

import { AFFILIATE_APPLY_URL } from './affiliate-link';
import { repeatsPriorOutbound, repeatsPriorParagraph } from './repeat';
import type { SupplierFacts } from './supplier-register';
import type { AttachmentRow, MessageRow } from './types';

/** Customer-service courtesy phrases. ALLOWED (the owner's voice is a warm, polite
 * wrapper), so they no longer fail the bar on their own. They carry no substance, so
 * they are STRIPPED when measuring whether a reply actually answers anything. */
const FILLER_PATTERNS: RegExp[] = [
  /\bdo not hesitate\b/i,
  /\bdon't hesitate\b/i,
  /\bthank you for getting in touch\b/i,
  /\bthank you for (?:your )?(?:enquiry|inquiry|reaching out|your message|your kind (?:words|message))\b/i,
  /\bif you have any (?:other |further )?questions[^.]*\.?/i,
  /\bplease feel free to (?:reach out|get in touch|ask)\b/i,
  /\bwe (?:really )?appreciate (?:you|your)[^.]*\.?/i,
];

/** A trailing sign-off block ("Best regards, Active Paw Customer Support") - courtesy,
 * not substance, so it is stripped before measuring substance. */
const SIGNOFF_PATTERN = /\b(?:best (?:regards|wishes)|kind regards|warm regards|many thanks|wishing you)\b[\s\S]*$/i;

/** True if the reply contains a customer-service courtesy phrase. Retained for callers/
 * tests; courtesy is allowed, so this is no longer a fail condition by itself. */
export function hasFillerBookend(text: string): boolean {
  return FILLER_PATTERNS.some((re) => re.test(text));
}

/** Word count (whitespace-separated), for the conciseness bar. */
export function countWords(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

/** Words of REAL substance: the reply with courtesy phrases + the sign-off block + bare
 * greeting/brand tokens removed. A warm reply that genuinely answers something keeps
 * plenty here; a reply that is only courtesy + sign-off collapses toward zero. (The gate
 * sees the pre-salutation body, so the greeting line is already absent.) */
export function substanceWordCount(text: string): number {
  let t = ' ' + text + ' ';
  for (const re of FILLER_PATTERNS) t = t.replace(new RegExp(re.source, 'gi'), ' ');
  t = t.replace(SIGNOFF_PATTERN, ' ');
  t = t.replace(/\b(?:hi|hello|hey|thanks|thank you|cheers|regards|active\s+paw|customer\s+service|team|best)\b/gi, ' ');
  t = t.replace(/[^\p{L}\s]/gu, ' '); // drop punctuation so stray tokens never count as substance
  return countWords(t);
}

/** The reply's first sentence (up to the first sentence-ending punctuation). */
function firstSentence(text: string): string {
  const m = text.trim().match(/^[^.!?]*[.!?]?/);
  return (m ? m[0] : text).trim();
}

/** True when the reply AFFIRMS delivery up front (first sentence), not buried. The
 * customer asked "do you deliver to X" and deserves a direct yes in sentence one. */
export function affirmsDelivery(text: string): boolean {
  return /\b(?:yes|we (?:do|can|ship|deliver))\b/i.test(firstSentence(text));
}

/** True when a grounded delivery day-range ("N-M days") is stated. */
export function statesDayRange(text: string): boolean {
  return /\b\d{1,3}\s*-\s*\d{1,3}\s*days?\b/i.test(text);
}

/** True when the customer asked a yes/no "do you deliver to X" question (so the
 * reply owes a direct affirmation). Anchored on an auxiliary + "you" + a ship/
 * deliver verb so a delivery-TIME question ("how long does shipping take") and the
 * "thank you, shipping..." red herring do NOT trigger it. */
export function asksDoYouDeliver(text: string): boolean {
  return /\b(?:do|does|did|can|could|will|would)\s+you\b[^.?!]{0,40}\b(?:ship|deliver|send|post|shipping|delivery)\b/i.test(text);
}

// Business-biography fabrication (2026-07-05, the Azan draft): no grounded fact
// covers the business's age, scale or customer base, so ANY such claim in a
// draft is invented. Sentence-scoped: the sentence must be ABOUT the business
// (we/our/Active Paw/the store) AND make a longevity or scale claim - so a
// product line like "this toy lasts for years" and the compliant privacy
// decline ("how long we have been trading is not something we share") pass.
const BIZ_SUBJECT = /\b(?:we|our|active\s+paw|the (?:store|shop|business))\b/i;
const BIZ_LONGEVITY: RegExp[] = [
  /\bbeen (?:running|trading|operating|open|established|going|around)\b[^.!?]{0,40}\b(?:for|since|over|more than|nearly|almost|years? now)\b/i,
  /\b(?:established|founded|trading|operating|running|in business) (?:since|in) (?:19|20)\d{2}\b/i,
  /\b(?:for|over|more than|nearly|almost) (?:a )?(?:good |couple of |few |several |many |number of )*years\b/i,
  /\byears of (?:experience|trading|business|serving)\b/i,
];
const BIZ_SCALE: RegExp[] = [
  /\bloyal customer(?:s| base)\b/i,
  /\bcustomer base\b/i,
  /\b(?:hundreds|thousands|millions) of (?:happy |satisfied |loyal )?(?:customers|orders|pet owners)\b/i,
  /\b\d[\d,]*\+? (?:happy |satisfied |loyal )?customers\b/i,
];

/** True when a sentence about the business claims longevity or scale - facts no
 * agent is ever given, so their presence means the model invented them. */
export function claimsBusinessBiography(text: string): boolean {
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    if (!BIZ_SUBJECT.test(sentence)) continue;
    if (BIZ_LONGEVITY.some((re) => re.test(sentence)) || BIZ_SCALE.some((re) => re.test(sentence))) return true;
  }
  return false;
}

// A trade decline nobody asked for (2026-09-21, the Sofia draft): "I have 5
// customers who need this product, is it available?" was answered with "we are
// not offering wholesale or trade terms". Owner rule: a quantity is a purchase.
// TRADE_ASK is deliberately GENEROUS (any mention of a discount or a better
// price counts as asking), so this gate only fires when the customer's words
// hold no request for terms at all; TRADE_TALK is what such a reply looks like.
const TRADE_ASK =
  /\b(?:wholesale|trade (?:price|prices|pricing|terms|account|accounts|discount)|discounts?|(?:better|special|cheaper|lower|reduced) (?:price|prices|pricing|rate|rates|deal)|resell(?:er|ers|ing)?|stockists?|distribut(?:or|ors|ion|e)|price ?list|moq|minimum order)\b/i;
const TRADE_TALK =
  /\b(?:wholesale|trade (?:terms|pricing|prices|accounts?)|resellers?|bulk discounts?|individual retail (?:orders|buyers))\b/i;

/** True when the reply talks about wholesale or trade terms although the
 * customer's own words never asked for any. Unknown customer text = false. */
export function volunteersTradeDecline(replyText: string, customerText: string): boolean {
  if (!customerText.trim()) return false;
  return TRADE_TALK.test(replyText) && !TRADE_ASK.test(customerText);
}

// A buyer of several is told where the delivery cost appears (2026-09-21, the
// first real draft after the fix above): the purchase was welcomed but the
// delivery sentence was dropped, because she had not asked about delivery and
// the workflow rule says to answer only what was asked. "orders" is plural on
// purpose: "can I order it in 2 weeks" is a verb, not a quantity.
const QUANTITY_MENTION =
  /\b(?:\d{1,4}|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|several|multiple|a few|a couple of|dozens?)\b[^.?!\n]{0,40}\b(?:customers?|clients?|orders|units?|pieces?|items?|packs?|people|friends|of (?:them|these|those|it))\b/i;

/** True when the customer's words hold a quantity and the reply never says that
 * the delivery cost is shown at checkout: the sentence has to name checkout AND
 * be about delivery ("pay at checkout" alone is not it). The caller decides the
 * lane. What the sentence must NOT say is left to the prompts: the live
 * checkout charges one flat rate per order per origin (measured 2026-09-21), so
 * the cost never goes up with the quantity ordered. */
export function owesBasketDelivery(replyText: string, customerText: string): boolean {
  if (!QUANTITY_MENTION.test(customerText)) return false;
  return !(/\bcheckout\b/i.test(replyText) && /\b(?:deliver(?:y|ies|ed)?|shipping|postage)\b/i.test(replyText));
}

/** Context for the runtime gate: the conciseness ceiling and what the customer
 * actually asked, so the gate can demand a direct answer where one is owed. */
export interface DraftQualityContext {
  maxWords?: number;        // conciseness ceiling (default 110: warm wrapper + a grounded answer)
  askedDelivery?: boolean;  // customer asked "do you deliver/ship to X" -> require an up-front yes
  priorOutbound?: ReadonlyArray<string | null>; // our earlier replies on this thread (owner rule 2026-09-04: never the same message twice)
  customerText?: string;    // the customer's open message(s), so a reply can be held against what they actually asked
  buyingLane?: boolean;     // the thread sits on a lane that meets buyers (lead, wholesale, product question)
  supplierLane?: boolean;   // supplier lane: the reply must promise nothing (owner decision 2026-09-27)
  supplierOwes?: SupplierOwed; // supplier lane: the questions this reply must ask (owner decision 2026-09-28)
  offNiche?: boolean;       // supplier lane: the register files the sender off-niche (design 2026-11-14, 8.2)
  finalClose?: boolean;     // supplier lane: our last reply to the address, so it invites nothing (design 2026-12-02)
  files?: FileContext;      // what the stored file rows say arrived (design 2026-11-14, section 6)
  openText?: string;        // the open inbound text, for the missing-file and refused-file rules
  programme?: ProgrammeLevel; // whether the reply may mention the affiliate programme (owner decision 2026-12-31)
}

// --- The affiliate programme, only when it belongs (owner decision 2026-12-31) ---

/** How much a reply may say about the affiliate programme; programme.ts decides. */
export type ProgrammeLevel = 'full' | 'link' | 'none';

// The programme's own words. A storewide event also has a discount code and a
// percentage, so neither is a signal on its own.
const PROGRAMME_RE = /apps\/pawscout\/affiliate|\baffiliates?\b|\btracked orders?\b|\bpartner(?:ship)? programme\b|\bpromote (?:us|active paw)\b/i;
const COMMISSION_RE = /\b\d{1,2}(?:\.\d+)?\s*%[^.!?\n]*\b(?:goods value|commission|paid orders?|tracked orders?|per (?:sale|order))\b|\bcommission\b[^.!?\n]*\b\d{1,2}(?:\.\d+)?\s*%/i;

export function mentionsProgramme(text: string): boolean { return PROGRAMME_RE.test(text); }
/** The reply gives our commission in figures. */
export function statesCommission(text: string): boolean { return COMMISSION_RE.test(text); }
/** The text says more about the programme than the level allows. The gate, the
 * clean-up and the hold all read this one answer (gate finding 27c22c4f: our
 * figures alone, without the word "affiliate", were neither revised nor held). */
export function exceedsProgramme(text: string, level: ProgrammeLevel): boolean {
  return level !== 'full' && (statesCommission(text) || (level === 'none' && mentionsProgramme(text)));
}

// "Nothing has been decided for the new year yet" (sent 2026-12-31): a claim about
// the business that no fact supports. "We cannot share our plans" is fine.
const CLAIMS_OUR_PLANS = /\bnothing (?:has been |is |has )?(?:decided|planned|finali[sz]ed|confirmed)\b|\bwe (?:have not|haven't|have yet to) (?:yet )?(?:decided?|planned?|finali[sz]ed?|made (?:any )?(?:plans|decisions?))\b|\bwe (?:have no|do not have any|don't have any) plans for\b/i;

/** The reply introduces the programme on this thread but gives no link (owner
 * rule 2026-08-14: an introduction always carries it). */
function owesProgrammeLink(text: string, level: ProgrammeLevel | undefined, prior: ReadonlyArray<string | null> | undefined): boolean {
  return (level === 'full' || level === 'link') && mentionsProgramme(text) && !text.includes(AFFILIATE_APPLY_URL)
    && !(prior ?? []).some((b) => b?.includes(AFFILIATE_APPLY_URL));
}
/** Backstop: the link as its own closing line when the revisions left it out. */
export function ensureProgrammeLink(bodyText: string, level: ProgrammeLevel | undefined, prior: ReadonlyArray<string | null> | undefined): string {
  return owesProgrammeLink(bodyText, level, prior) ? `${bodyText.trimEnd()}\n\nYou can apply here: ${AFFILIATE_APPLY_URL}` : bodyText;
}

/** Deterministic backstop after the revisions: the sentences the level does not
 * allow come out. A reply that would be left with no answer is returned as it
 * was; the caller holds it instead. */
export function stripProgramme(bodyText: string, level: ProgrammeLevel): string {
  const banned = (s: string) => exceedsProgramme(s, level);
  if (!banned(bodyText)) return bodyText;
  const kept: string[] = [];
  for (const p of bodyText.split(/\n{2,}/)) {
    const sentences = sentenceSpans(p).map((sp) => p.slice(sp.start, sp.end));
    if (!sentences.some(banned)) { kept.push(p); continue; }
    const rest = sentences.filter((s) => !banned(s)).join(' ').trim();
    if (rest) kept.push(rest);
  }
  const out = kept.join('\n\n');
  return substanceWordCount(out) < MIN_SUBSTANCE_WORDS ? bodyText : out;
}

/** The questions a supplier reply still owes: the link to their website or
 *  online store, and whether they dropship. */
export interface SupplierOwed { link: boolean; dropship: boolean }

// Asking for THEIR link, never a mention of ours ("our website"). The owner's
// own wording on 2026-09-18 ("leave your website address or preferably alibaba
// store") must count, so "your" may be followed by the store name directly.
const SUPPLIER_LINK_ASK = /\b(?:your|their)\s+(?:own\s+)?(?:website|web\s*site|web\s+address|alibaba|online\s+(?:store|shop)|store\s+link|shop\s+link)\b/i;
const DROPSHIP_ASK = /\bdrop\s*-?\s*ship/i;

export function asksSupplierLink(text: string): boolean { return SUPPLIER_LINK_ASK.test(text); }
export function asksDropship(text: string): boolean { return DROPSHIP_ASK.test(text); }

/**
 * What a supplier reply must still ask (spec: each question is asked once).
 * The link is owed until they give a website or store link; the dropshipping
 * question is owed to a goods or packaging supplier until they answer it. An
 * earlier reply of ours that already asked counts as asked, so a follow-up
 * never repeats it. No reading means nothing is enforced (the prompt still asks).
 */
export function supplierAsksOwed(
  facts: (Pick<SupplierFacts, 'website' | 'storeLinks' | 'kind' | 'dropship'> & { nicheFit?: SupplierFacts['nicheFit'] }) | null | undefined,
  priorOutbound: ReadonlyArray<string | null> | undefined
): SupplierOwed {
  // An off-niche supplier is asked nothing (design 2026-11-14, 8.2).
  if (!facts || facts.nicheFit === 'off-niche') return { link: false, dropship: false };
  const prior = (priorOutbound ?? []).filter((b): b is string => !!b);
  return {
    link: !facts.website && facts.storeLinks.length === 0 && !prior.some(asksSupplierLink),
    dropship: (facts.kind === 'goods' || facts.kind === 'packaging') && facts.dropship === 'unknown' && !prior.some(asksDropship)
  };
}

// A sentence that ASKS something: a question mark, or an opener that asks.
// "We have your website on file" is a statement and is never removed.
const ASK_OPENER = /^(?:could|can|please|do you|would|will you|may we)\b/i;
function isAskSentence(s: string): boolean { return s.includes('?') || ASK_OPENER.test(s.trim()); }

/**
 * Design 2026-12-02 (supplier sender memory): the mirror of appendSupplierAsks.
 * A sentence asking for the link, or about dropshipping, when that is not owed
 * (they told us on some thread, or we already asked) is removed. Every other
 * sentence is kept as written, a paragraph left empty goes, and a paragraph
 * with nothing removed is returned unchanged. Pure.
 */
export function stripUnowedSupplierAsks(bodyText: string, owed: SupplierOwed): string {
  const unowed = (s: string) => isAskSentence(s) && ((!owed.link && asksSupplierLink(s)) || (!owed.dropship && asksDropship(s)));
  const paragraphs = bodyText.split(/\n{2,}/);
  const kept: string[] = [];
  for (const p of paragraphs) {
    const sentences = sentenceSpans(p).map((sp) => p.slice(sp.start, sp.end));
    if (!sentences.some(unowed)) { kept.push(p); continue; }
    const rest = sentences.filter((s) => !unowed(s)).join(' ');
    if (rest.trim()) kept.push(rest);
  }
  return kept.join('\n\n');
}

/** Deterministic backstop: the fixed question for each owed ask the draft still
 *  lacks after the revisions, as a closing paragraph. Asking commits us to nothing. */
export function appendSupplierAsks(bodyText: string, owed: SupplierOwed): string {
  const add: string[] = [];
  if (owed.link && !asksSupplierLink(bodyText)) add.push('Could you send us the link to your website or your Alibaba or other online store, for our reference?');
  if (owed.dropship && !asksDropship(bodyText)) add.push('Do you offer dropshipping, meaning sending single orders directly to our customers?');
  return add.length ? `${bodyText.trimEnd()}\n\n${add.join(' ')}` : bodyText;
}

// --- Sentences, and one thank-you at the top (design 2026-11-14, 7.3, 7.4) ----

// A boundary is ".", "!" or "?" (optionally closed by a quote or bracket)
// followed by whitespace and a capital letter or digit. A URL, an email address
// or a decimal never has whitespace after its inner dots, so it is never cut;
// the listed abbreviations are skipped explicitly.
const SENTENCE_END = /[.!?]+["')\]]*(?=\s+["'(]?[A-Z0-9])/g;
const ABBREV_ANY_CASE = /(?:^|[\s(])(?:e\.g|i\.e|approx|etc)\.$/i;
const ABBREV_TITLE = /(?:^|[\s(])(?:Mrs|Mr|Ms|Dr|St|No)\.$/;

/** Sentence spans in `text`, as [start, end) offsets into it, whitespace between
 * them excluded. Pure; the paragraph backstop and the thank-you check share it. */
export function sentenceSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let start = text.search(/\S/);
  if (start < 0) return spans;
  const re = new RegExp(SENTENCE_END.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index < start) continue;
    const head = text.slice(start, m.index + 1);
    if (text[m.index] === '.' && (ABBREV_ANY_CASE.test(head) || ABBREV_TITLE.test(head))) continue;
    const end = m.index + m[0].length;
    spans.push({ start, end });
    const next = text.slice(end).search(/\S/);
    if (next < 0) return spans;
    start = end + next;
  }
  const tail = text.slice(start).trimEnd();
  if (tail) spans.push({ start, end: start + tail.length });
  return spans;
}

const LEAD_GREETING = /^\s*(?:hi|hello|hey|dear)\b[^\n]*\n+/i;
const THANKS_START = /^(?:thank(?:s|\s+you)|many\s+thanks)\b/i;

/** Where the second opening thank-you sits: from its start to the start of the
 * sentence after it (or the end), skipping a leading greeting line. */
function secondThanks(body: string): { start: number; end: number } | null {
  const lead = LEAD_GREETING.exec(body)?.[0].length ?? 0;
  const rest = body.slice(lead);
  const spans = sentenceSpans(rest);
  if (spans.length < 2) return null;
  const first = rest.slice(spans[0].start, spans[0].end);
  const second = rest.slice(spans[1].start, spans[1].end);
  if (!THANKS_START.test(first) || !THANKS_START.test(second)) return null;
  return { start: lead + spans[1].start, end: spans[2] ? lead + spans[2].start : body.length };
}

/** The reply opens with a thank-you and the very next sentence thanks them again. */
export function repeatsThanks(body: string): boolean { return secondThanks(body) !== null; }

/** Backstop when the reviser leaves it: the second thank-you sentence is removed
 * (safer than rewriting it), whether it sits in the opener's paragraph or opens
 * the next one. */
export function collapseRepeatedThanks(body: string): string {
  const r = secondThanks(body);
  return r ? (body.slice(0, r.start) + body.slice(r.end)).trimEnd() : body;
}

// --- Honest replies about files (design 2026-11-14, section 6) ----------------
// Replies claimed catalogues we never held (FOOFEE thread 2d6559b9) and asked
// for one that had arrived (thread de23fa70). These rules decide from the
// stored file rows, never from the transcript text, so a sender who forges a
// file line in their own words cannot make a reply claim a file. They apply in
// every lane: a complaint with "photo attached" counts as much as a catalogue.

/** What the file rows say. `held`: stored files from this contact on any of
 * their threads. `refused`: files on the open inbound messages refused for type
 * or size, or that could not be saved. `openHasRecord`: the open inbound
 * messages carry any file record at all. `offNiche`: an off-niche supplier gets
 * nothing about files (owner ruling). */
export interface FileContext { held: string[]; refused: string[]; openHasRecord: boolean; offNiche?: boolean; }

/** The fixed sentences. They never echo a filename: the name is sender-controlled. */
export const FILE_MISSING_SENTENCE = 'Unfortunately the file you mentioned did not reach us. Could you send it again, or share a link to it?';
export const FILE_REFUSED_SENTENCE = 'We were not able to accept the file you sent. Could you send it as a PDF, or share a link to it?';

const FILE_NOUN = String.raw`(?:catalogues?|catalogs?|price\s?lists?|brochures?|attachments?|attached\s+files?|files?|documents?|pdfs?|spreadsheets?|specifications?|spec\s+sheets?)`;
const FILE_NOUN_RE = new RegExp(String.raw`\b${FILE_NOUN}\b`, 'i');
const RECEIPT_RE = /\b(?:received|got|thank(?:s|\s+you)\s+for\s+(?:sending|sharing|attaching))\b/gi;
// "If you have got a catalogue ..." and "Once received ..." are not receipts.
const CONDITIONAL_RE = /\b(?:if|once|whenever|should|until)\b/i;
// Group 1 is what sits between the verb and the file noun ("it as a" in
// "please send it as a PDF").
const INVITE_SRC = String.raw`\b(?:(?:welcome|free)\s+to|please)\s+(?:e-?mail|send|share)\b([^.!?\n]{0,40}?)\b${FILE_NOUN}\b`;
const INVITE_RE = new RegExp(INVITE_SRC, 'i');
const INVITE_ALL = new RegExp(INVITE_SRC, 'gi');
// The rule-D ask in a reviser's own words (live test 2026-11-14: "please send
// it as a PDF" was held as file_reinvite): the invitation points back at the
// file we refused ("it", "the product sheet", "a link to the file") and asks
// for it as a PDF or a link. "Your catalogue" points at something new.
const BACK_REFERENCE = /^\s*(?:us\s+)?(?:a\s+link\s+to\s+)?(?:it|them|that|this|the)\b/i;
const OWED_FORM = /\bas\s+(?:a\s+)?pdfs?\b|\ba\s+link\b/i;
const ATTACH_NEAR_NOUN = new RegExp(
  String.raw`\b(?:attached|enclosed)\b[^.!?\n]{0,40}?\b${FILE_NOUN}\b|\b${FILE_NOUN}\b[^.!?\n]{0,40}?\b(?:attached|enclosed)\b`, 'i');
// The bare word "attachment" is not a mention (final review 2026-11-14): a
// product part ("a comb attachment") is not a file sent to us. A phrase that
// points at an attachment is.
const ATTACH_PLAIN = /\bplease\s+find\s+(?:attached|enclosed)\b|\b(?:see|check|find|open|review)\s+(?:the\s+|our\s+|my\s+)?(?:attached|enclosed|attachments?)\b|\bin\s+the\s+attachments?\b|\bsee\s+the\s+file\b|\b(?:i|we)(?:['’]ve|\s+have)?\s+(?:attached|enclosed)\b|\battached\s+(?:is|are)\b/i;
// A confidentiality footer ("this email and any attachments are confidential",
// "if you are not the intended recipient") names no file sent to us.
const DISCLAIMER = /\bany\s+(?:attachments?|attached|files?|documents?)\b|\bintended\s+recipient\b|\b(?:this|the)\s+(?:e-?mail|message)\b[^.!?\n]{0,80}\bconfidential\b/i;
// "on file" and "file a claim" use the word without naming a document (final
// review 2026-11-14): "we keep supplier details on file" is the supplier lane's
// own sentence, and beside "received" it was held as a false file claim.
const NOT_A_DOCUMENT = /\bon\s+(?:our\s+)?files?\b|\bfile\s+(?:a|an)\s+(?:claim|return|complaint|report|dispute|request)\b/gi;
const SAYS_MISSING = /\b(?:did\s+not|didn['’]t|has\s+not|hasn['’]t|have\s+not|haven['’]t|never)\s+(?:reach(?:ed)?\s+us|arrived?|come\s+through|came\s+through)\b/i;
// The passive counts too (live test 2026-11-14): "the product sheet could not
// be accepted" already says it, and the fixed sentence after it asked twice.
const SAYS_REFUSED = /\b(?:(?:not\s+able\s+to|unable\s+to|could\s+not|couldn['’]t|cannot|can['’]t)\s+(?:accept|open|be\s+(?:accepted|opened))|(?:was|were)\s+not\s+(?:accepted|opened)|(?:wasn|weren)['’]t\s+(?:accepted|opened))\b/i;

function sentencesOf(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);
}

/** Rule A: the reply says we received, or thanks them for sending, a file. A
 * negated ("we have not received") or conditional ("if you have got") sentence
 * is not a claim, and "thank you for the information" names no file. */
export function claimsFileReceived(text: string): boolean {
  return sentencesOf(text).some((raw) => {
    // Blanked to the same length, so offsets into `s` still line up.
    const s = raw.replace(NOT_A_DOCUMENT, (m) => ' '.repeat(m.length));
    if (!FILE_NOUN_RE.test(s)) return false;
    for (const m of s.matchAll(RECEIPT_RE)) {
      const at = m.index ?? 0;
      if (CONDITIONAL_RE.test(s.slice(0, at)) || precededByNegation(s, at)) continue;
      return true;
    }
    return false;
  });
}

/** Rule B: the reply invites a catalogue, price list, specification or file.
 * With `refusedAskOwed` (a file was refused, so rule D owes "send it as a PDF,
 * or share a link"), the ask for that refused file does not count. */
export function invitesFiles(text: string, refusedAskOwed = false): boolean {
  if (!refusedAskOwed) return INVITE_RE.test(text);
  return sentencesOf(text).some((s) =>
    [...s.matchAll(INVITE_ALL)].some((m) => !(BACK_REFERENCE.test(m[1]) && OWED_FORM.test(s.slice(m.index ?? 0)))));
}

/** Rule D owes the refused-file ask: a file was refused and the supplier is in
 * our range (off-niche suppliers get no file sentences, design 8.2). */
function refusedAskOwed(files: FileContext, offNiche?: boolean): boolean {
  return files.refused.length > 0 && !files.offNiche && !offNiche;
}

/** Rule C: the sender's open text says a file is attached ("please find
 * attached", "see the attachment", "I have enclosed our price list"). "We are
 * attached to quality", "a comb attachment" and a confidentiality footer name
 * no file and do not count. */
export function mentionsAttachment(text: string): boolean {
  return sentencesOf(text).some((s) => !DISCLAIMER.test(s) && (ATTACH_PLAIN.test(s) || ATTACH_NEAR_NOUN.test(s)));
}

/** Which fixed file sentences a reply owes (rules C and D). */
export function fileAsksOwed(files: FileContext | undefined, openText: string): { missing: boolean; refused: boolean } {
  if (!files || files.offNiche) return { missing: false, refused: false };
  return {
    missing: files.held.length === 0 && !files.openHasRecord && mentionsAttachment(openText),
    refused: files.refused.length > 0,
  };
}

/** Deterministic backstop: each owed sentence the reply still lacks after the
 * revisions, once, as its own paragraph. */
export function appendFileAsks(body: string, owed: { missing: boolean; refused: boolean }): string {
  const add: string[] = [];
  if (owed.missing && !SAYS_MISSING.test(body)) add.push(FILE_MISSING_SENTENCE);
  if (owed.refused && !SAYS_REFUSED.test(body)) add.push(FILE_REFUSED_SENTENCE);
  return add.length ? `${body.trimEnd()}\n\n${add.join('\n\n')}` : body;
}

/** The holds a final draft still earns: `file_claim` (rule A, every lane) and
 * `file_reinvite` (rule B, supplier lane only). */
export function fileHoldReasons(body: string, files: FileContext | undefined, supplierLane: boolean): string[] {
  if (!files) return [];
  const out: string[] = [];
  if (files.held.length === 0 && claimsFileReceived(body)) out.push('file_claim');
  if (supplierLane && files.held.length > 0 && invitesFiles(body, refusedAskOwed(files))) out.push('file_reinvite');
  return out;
}

/** Build the file context from the rows (design section 6). The open inbound
 * messages are the ones after our last reply, the same scope as openInboundTexts. */
export function buildFileContext(
  contactRows: ReadonlyArray<Pick<AttachmentRow, 'status' | 'filename'>>,
  threadRows: ReadonlyArray<Pick<AttachmentRow, 'status' | 'filename' | 'message_id'>>,
  messages: ReadonlyArray<Pick<MessageRow, 'id' | 'direction'>>
): FileContext {
  let lastOutbound = -1;
  messages.forEach((m, i) => { if (m.direction === 'outbound') lastOutbound = i; });
  const open = new Set(messages.slice(lastOutbound + 1).filter((m) => m.direction === 'inbound').map((m) => m.id));
  const openRows = threadRows.filter((r) => open.has(r.message_id));
  return {
    held: contactRows.filter((r) => r.status === 'stored').map((r) => r.filename),
    refused: openRows.filter((r) => r.status === 'skipped_type' || r.status === 'skipped_size' || r.status === 'store_failed').map((r) => r.filename),
    openHasRecord: openRows.length > 0,
  };
}

// Supplier replies promise nothing (owner decision 2026-09-27): no order, review,
// reply, meeting, call, samples, partnership or trial. Asking for their link or
// whether they dropship is information gathering, not a promise, so neither is
// matched here. A "no" worded as not for now ("at this stage", "for now", "not
// this time") is the house tone, not a promise (owner 2026-11-20), so that
// pattern is retired; a real promise beside it still flags on its own verb.
//
// `guarded: false` marks the two patterns the controller ruled must flag
// unconditionally regardless of a nearby negation: the partnership pattern and
// the affiliate/discount-code/commission pattern. Every other pattern is
// `guarded: true` and gets the negation check
// below (fix round 2, 2026-09-27): a correct refusal ("There is no need to send
// samples.") must not be flagged as a promise.
const SUPPLIER_PROMISE_RULES: { re: RegExp; guarded: boolean }[] = [
  { re: /\bwe(?:['’]ll|['’]d| will| would| shall| can)\s+(?:be\s+)?(?:plac\w*|order\w*|buy\w*|purchas\w*|stock\w*|list\w*|review\w*|contact\w*|reach\w*|get\s+back|follow\s+up|be\s+in\s+touch|in\s+touch|consider\w*|evaluat\w*|arrang\w*|schedul\w*|happy\s+to\s+arrange|happy\s+to\s+schedule)\b/i, guarded: true },
  { re: /\blook(?:ing)?\s+forward\s+to\s+(?:working|partnering|cooperat\w*|collaborat\w*|doing\s+business)/i, guarded: true },
  { re: /\bpartnership\b/i, guarded: false },
  { re: /\b(?:happy|glad|pleased)\s+to\s+(?:arrange|schedule|set\s+up|have|join|hop\s+on|jump\s+on|catch\s+up)\b/i, guarded: true },
  { re: /\bsend\s+(?:us\s+)?(?:a\s+|some\s+|your\s+)?samples?\b/i, guarded: true },
  { re: /\b(?:let(?:['’]s|\s+us)|we(?:['’]ll| will)|happy\s+to|glad\s+to)\b[^.]*\bwhatsapp\b/i, guarded: true },
  { re: /apps\/pawscout\/affiliate|\baffiliate\b|\bdiscount\s+code\b|\bcommission\b/i, guarded: false },
  { re: /\b(?:jump|hop)\s+on\s+a\s+(?:quick\s+)?(?:call|chat)\b/i, guarded: true },
  { re: /\bset\s+up\s+a\s+(?:quick\s+)?(?:call|meeting|chat|trial)\b/i, guarded: true },
  { re: /\blet(?:['’]s|\s+us)\s+(?:set\s+up|arrange|schedule|start|try|trial|place|book)\b/i, guarded: true },
  { re: /\b(?:try|test)\w*\s+(?:a\s+|some\s+|your\s+)?(?:samples?|products?)\b|\b(?:trial|test)\s+order\b/i, guarded: true },
];

// Curly apostrophe (U+2019) built from its code point, never typed literally.
const CURLY_APOSTROPHE = String.fromCharCode(8217);
/** Word-bounded (never a substring hit inside "noted", "nothing" or "another")
 * negation vocabulary that clears a guarded pattern's match. */
const NEGATION_RE = new RegExp(
  `\\b(?:not|no need|cannot|can't|can${CURLY_APOSTROPHE}t|do not|don't|don${CURLY_APOSTROPHE}t|unable|never)\\b`, 'i'
);
/** How far back (characters) a negation is allowed to reach from a match start. */
const NEGATION_WINDOW_CHARS = 30;
/** Punctuation that ends a clause: a negation from an earlier clause must never
 * bleed across one of these into a later, unrelated clause that happens to fall
 * within the character window (e.g. "We cannot promise anything, but we will
 * review your catalogue." - the second clause is a genuine promise and is not
 * negated by the first clause's "cannot"). */
const CLAUSE_BOUNDARY_CHARS = [',', '.', ';', '!', '?', '\n'];
/** Conjunctions that open a new clause even without a comma before them. */
const CLAUSE_CONJUNCTION_RE = /\b(?:but|and|so|however|though|although)\b/gi;

function precededByNegation(text: string, matchIndex: number): boolean {
  const windowStart = Math.max(0, matchIndex - NEGATION_WINDOW_CHARS);
  let window = text.slice(windowStart, matchIndex);
  let boundary = -1;
  for (const ch of CLAUSE_BOUNDARY_CHARS) {
    const idx = window.lastIndexOf(ch);
    if (idx > boundary) boundary = idx;
  }
  if (boundary !== -1) window = window.slice(boundary + 1);
  // A conjunction also starts a new clause when no comma precedes it: "Not sure
  // but we will place an order" must still flag (final review, 2026-09-27).
  const conj = [...window.matchAll(CLAUSE_CONJUNCTION_RE)].pop();
  if (conj && conj.index !== undefined) window = window.slice(conj.index + conj[0].length);
  return NEGATION_RE.test(window);
}

/** True when a supplier reply promises, suggests or commits to anything. A
 * guarded pattern's match is ignored (not a promise) when negated within its
 * own clause; an unguarded pattern's match always flags. */
export function promisesSupplier(text: string): boolean {
  return SUPPLIER_PROMISE_RULES.some(({ re, guarded }) => {
    if (!guarded) return re.test(text);
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let m: RegExpExecArray | null;
    while ((m = g.exec(text)) !== null) {
      if (!precededByNegation(text, m.index)) return true;
      if (g.lastIndex === m.index) g.lastIndex += 1; // never loop on a zero-length match
    }
    return false;
  });
}

/** Minimum words of real substance a reply must carry (a warm courtesy wrapper is fine,
 * but it must wrap an actual answer, not replace it). Set so a genuine short answer
 * ("we ship to the US") passes while a courtesy-only reply fails. */
const MIN_SUBSTANCE_WORDS = 4;

/**
 * Inspect a candidate reply against the bar and return a list of concrete,
 * human-readable issues (empty => the draft passes). Each string is written as
 * feedback the reviser can act on directly. PURE - the caller decides whether to
 * revise. This is the deterministic half of the runtime self-correction loop.
 *
 * Voice (owner decision): courtesy is welcome; the failures we flag are no-substance,
 * over-length, and a missing direct answer when the customer asked a yes/no ship Q.
 */
export function findDraftIssues(bodyText: string, ctx: DraftQualityContext = {}): string[] {
  const issues: string[] = [];
  if (substanceWordCount(bodyText) < MIN_SUBSTANCE_WORDS) {
    issues.push("This reply is all courtesy and no substance. Lead with the specific, grounded answer to what the customer actually asked (a warm greeting and close are fine, but they must wrap a real answer, not replace it).");
  }
  const max = ctx.maxWords ?? 110;
  const words = countWords(bodyText);
  if (words > max) {
    issues.push(`Too long (${words} words). Keep it focused and under ${max} words: a warm but concise reply that answers what they asked.`);
  }
  if (ctx.askedDelivery && !affirmsDelivery(bodyText)) {
    issues.push("The customer asked whether we deliver to their location; affirm it directly in the first sentence (e.g. 'Yes, we ship to ...').");
  }
  if (ctx.priorOutbound && ctx.priorOutbound.length > 0 && repeatsPriorOutbound(bodyText, ctx.priorOutbound)) {
    issues.push("This reply repeats a message we already sent on this thread. Never send the same message twice: write a SHORTER reply that acknowledges what they just said and adds only what is new, or points back to the earlier reply in one sentence.");
  } else if (ctx.priorOutbound && ctx.priorOutbound.length > 0 && repeatsPriorParagraph(bodyText, ctx.priorOutbound)) {
    issues.push('One paragraph of this reply was already sent on this thread. Remove it: say only what is new, or point back to the earlier reply in a few words.');
  }
  if (ctx.programme === 'none' && exceedsProgramme(bodyText, 'none')) {
    issues.push('Remove every mention of the affiliate programme, its link, a partner code and commission: they did not ask about it, or we have already told them. Answer what they wrote instead; for something they offer to sell us, one friendly sentence saying it is not something we need at the moment is enough.');
  } else if (ctx.programme === 'link' && statesCommission(bodyText)) {
    issues.push('Remove the commission figures: they did not ask about commission. Keep the answer to what they offered, and at most one sentence with the affiliate link.');
  }
  if (CLAIMS_OUR_PLANS.test(bodyText)) {
    issues.push('This reply claims what we have or have not decided or planned. Nobody told you that. Say instead that we keep our plans private, or answer without mentioning plans.');
  }
  if (owesProgrammeLink(bodyText, ctx.programme, ctx.priorOutbound)) {
    issues.push(`This reply introduces the affiliate programme without the link. Add it once: ${AFFILIATE_APPLY_URL}`);
  }
  if (ctx.customerText && volunteersTradeDecline(bodyText, ctx.customerText)) {
    issues.push("The customer did not ask for wholesale or trade terms, a bulk discount or a reseller arrangement; they want to buy. Remove every mention of wholesale, trade terms, resellers and what we are 'focused on', and do not decline anything. Answer what they asked, say they are welcome to order any quantity through the website, and that the delivery cost depends on their destination and what is in the basket and is shown at checkout before payment.");
  }
  if (ctx.buyingLane && ctx.customerText && owesBasketDelivery(bodyText, ctx.customerText)) {
    issues.push("The customer wants several items or several orders. Keep the reply as it is and add ONE sentence saying that the delivery cost depends on their destination and what is in the basket, and that the exact total for the whole order is shown at checkout before payment. Never quote a delivery figure, and never say the cost goes up with the quantity ordered.");
  }
  if (repeatsThanks(bodyText)) {
    issues.push('The reply thanks them twice at the start. Keep only the first thank-you and continue with the answer.');
  }
  if (claimsBusinessBiography(bodyText)) {
    issues.push("This reply states facts about the business itself (how long it has been trading, its size, or its customer base). No such fact exists in the grounded store facts, so it is invented. Remove the claim entirely: say warmly that details about the business are something we keep private, and offer help with products or orders instead.");
  }
  if (ctx.supplierLane && ctx.supplierOwes) {
    const asks: string[] = [];
    if (ctx.supplierOwes.link && !asksSupplierLink(bodyText)) asks.push('ask for the link to their website or their Alibaba or other online store, for our reference');
    if (ctx.supplierOwes.dropship && !asksDropship(bodyText)) asks.push('ask whether they offer dropshipping, meaning sending single orders directly to our customers');
    if (asks.length) {
      issues.push(`This supplier has not told us this yet and we have not asked. Keep the reply as it is and add a short question to ${asks.join(', and ')}. Ask nothing else and promise nothing.`);
    }
    // Design 2026-12-02: the reverse, a question that is no longer owed.
    if (stripUnowedSupplierAsks(bodyText, ctx.supplierOwes) !== bodyText) {
      issues.push('This supplier has already told us their website or store link, or whether they dropship, or we have already asked, so do not ask again. Remove that question and keep the rest of the reply as it is.');
    }
  }
  if (ctx.supplierLane && ctx.finalClose && invitesFiles(bodyText)) {
    issues.push('This is our last reply to this supplier, and we will not reply again. Do not invite a catalogue, a price list or any file; say only that their details are on file.');
  }
  if (ctx.supplierLane && ctx.offNiche && invitesFiles(bodyText)) {
    issues.push('This supplier offers goods outside our range. Do not invite a catalogue or any file; say only that we have noted their details and keep them on file for future reference.');
  }
  // "Which cap styles are you sourcing?" was answered "we keep our sourcing
  // details private" (audit 2026-12-31): a seller asking what we need is owed a
  // plain "not at the moment", which gives nothing away.
  if (ctx.supplierLane && ctx.offNiche && /\bprivate\b/i.test(bodyText)) {
    issues.push('Do not answer a supplier with the privacy reply. Say in a friendly way that we have no need for what they offer at the moment, naming it in a word or two, and that we keep their details on file.');
  }
  if (ctx.files) {
    if (ctx.files.held.length === 0 && claimsFileReceived(bodyText)) {
      issues.push('This reply says a file, catalogue or document from them arrived, but none reached us. Remove every claim that a file arrived; nothing did.');
    }
    if (ctx.supplierLane && ctx.files.held.length > 0 && invitesFiles(bodyText, refusedAskOwed(ctx.files, ctx.offNiche))) {
      issues.push('This supplier has already sent us files. Do not ask for what they already sent; acknowledge the files by name, briefly.');
    }
    if (ctx.openText !== undefined) {
      const owed = fileAsksOwed(ctx.files, ctx.openText);
      if (owed.missing && !SAYS_MISSING.test(bodyText)) {
        issues.push('They mention a file, but it did not reach us. Keep the reply as it is and add one sentence: the file did not reach us; ask them to send it again or share a link. Do not name the file.');
      }
      if (owed.refused && !SAYS_REFUSED.test(bodyText)) {
        issues.push('They sent a file we could not accept. Keep the reply as it is and add one sentence: we could not accept that file; ask them to send it as a PDF or share a link. Do not name the file.');
      }
    }
  }
  if (ctx.supplierLane && promisesSupplier(bodyText)) {
    // The catalogue invitation follows the files (design 2026-11-14, section 6
    // item 3): a supplier whose file we hold is never invited to send it again.
    const filesPart = ctx.files?.held.length
      ? 'a brief acknowledgement of the files they already sent (never ask for a catalogue)'
      : 'that they are welcome to email their catalogue or product information';
    // An off-niche supplier keeps only the short acknowledgement (design 8.2).
    const keep = ctx.offNiche
      ? 'the opening thank-you, and that we have noted their details and keep them on file for future reference'
      : `thanks for what they offered, ${filesPart}, any sentence saying a file did not reach us or could not be accepted, the request for their website or online store link, the question whether they offer dropshipping (goods and packaging only), and that we keep supplier details on file for future reference`;
    issues.push(`This is a reply to a supplier and it promises or suggests something: an order, a review, a reply, a meeting, a call, samples, a partnership or the affiliate programme. Remove every promise, but keep a no worded as not this time or at the moment. Keep only: ${keep}.`);
  }
  return issues;
}

/**
 * Runtime self-correction loop. Check the draft against the bar; while it fails,
 * ask `revise` (the LLM-backed reviser, injected so this stays pure/testable) to
 * fix it, handing over the concrete issues as feedback. Returns the BEST candidate
 * seen (fewest open questions, then fewest other issues, then the fewest words over
 * the limit), so a revision that
 * makes things worse never wins, and a reviser failure (null) degrades to the
 * current draft. Bounded by `maxAttempts`. The word tie-break is from the audit of
 * 2026-12-31: a 153-word draft cut to 115 still had one issue, so the longer
 * original was kept. `deeper` is the answer check: it reads every candidate, and an
 * answer a few words too long always beats a short reply that dodges.
 */
export async function refineUntilClean<T extends { bodyText: string }>(
  initial: T,
  revise: (prev: T, issues: string[]) => Promise<T | null>,
  ctx: DraftQualityContext = {},
  maxAttempts = 2,
  deeper?: (candidate: T) => Promise<string[]>
): Promise<T> {
  const inspect = async (c: T): Promise<{ issues: string[]; rank: number[] }> => {
    const open = deeper ? await deeper(c) : [];
    const issues = findDraftIssues(c.bodyText, ctx);
    return { issues: [...open, ...issues], rank: [open.length, issues.length, Math.max(0, countWords(c.bodyText) - (ctx.maxWords ?? 110))] };
  };
  const better = (a: number[], b: number[]) => { const i = a.findIndex((n, k) => n !== b[k]); return i >= 0 && a[i] < b[i]; };
  let current = initial;
  let seen = await inspect(current);
  let best = initial;
  let bestRank = seen.rank;

  for (let i = 0; i < maxAttempts && seen.issues.length > 0; i++) {
    const revised = await revise(current, seen.issues);
    if (!revised) break; // reviser unavailable -> keep the best so far
    current = revised;
    seen = await inspect(current);
    if (better(seen.rank, bestRank)) { best = current; bestRank = seen.rank; }
  }
  return best;
}
