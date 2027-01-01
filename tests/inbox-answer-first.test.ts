/// <reference types="@cloudflare/vitest-plugin" />
// Owner decision 2026-12-31, after the audit of every December reply: "some
// replies are too long, some does not actually answer the query". The approved
// rule for a service pitch: answer or decline it in one friendly sentence, then
// at most one line with the affiliate link; commission figures only when the
// sender asks about commission or collaborating. The threads below are the
// audited ones with names and companies removed.
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';
import { LlmClient } from '../src/llm';
import { composeDraftForThread } from '../src/inbox/sweep';
import { THREAD_READER_MARKER, type ThreadReading } from '../src/inbox/thread-read';
import { ANSWER_CHECK_MARKER, unansweredAsks } from '../src/inbox/answer-check';
import { asksAboutProgramme, programmeLevel, partnershipPolicyFor } from '../src/inbox/programme';
import {
  countWords, findDraftIssues, refineUntilClean, mentionsProgramme, statesCommission, stripProgramme, ensureProgrammeLink,
} from '../src/inbox/draft-quality';
import { repeatsPriorParagraph } from '../src/inbox/repeat';
import { SHARED_SCAFFOLDING } from '../src/inbox/agents/scaffolding';
import { OFF_NICHE_SUPPLIER_PROMPT, SUPPLIER_PROMPT } from '../src/inbox/agents/supplier';
import { otherAgent } from '../src/inbox/agents/other';
import {
  AFFILIATE_APPLY_URL, PARTNERSHIP_STANCE, STANDARD_COMMISSION_PCT, TIER_MAX_PCT, TIER_REVIEW_ORDERS,
  buildServiceProveFirst, buildSignupInvite, buildSecondTouch, detectRateAboveStandard, asksCommission, refusesProgramme,
} from '../src/inbox/partnership';
import { renderApplyForm, renderTermsPage } from '../src/affiliate/apply';
import { draftReply } from '../src/inbox/draft';
import { DEFAULT_INBOX } from '../src/inbox/types';
import { COMMISSION_CLEARANCE_DAYS, ACTIVE_PAW_COLLECTION_MAP, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL } from '../src/types';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
const SHOP = 'a.myshopify.com';
const ENV = { ...env, OPENROUTER_API_KEY: 'k' } as any;

const PROGRAMME_PARA = `If you would like to work with us, everyone starts with our affiliate programme. You can apply here: ${AFFILIATE_APPLY_URL}.`;
const FIGURES_PARA = 'Partners earn 2% of the goods value of every paid order placed with their own discount code, rising to 5% after their first 25 tracked orders in a 30-day window.';

const reading = (over: Partial<ThreadReading>): ThreadReading => ({
  senderRole: 'marketer', openAsks: [], offered: 'growth services', alreadyAnswered: [], replyNeeded: true,
  supplier: null, productQuery: null, senderName: null, ...over,
});

describe('refineUntilClean: a shorter draft that is still over the limit wins (audit 2026-12-31)', () => {
  const words = (n: number, tag: string) => ({ bodyText: Array.from({ length: n }, (_, i) => `${tag}${i}`).join(' ') });
  it('keeps the shortest of three over-long drafts, not the first', async () => {
    const queue = [words(125, 'b'), words(115, 'c')];
    const out = await refineUntilClean(words(153, 'a'), async () => queue.shift()!, { maxWords: 110 });
    expect(countWords(out.bodyText)).toBe(115);
  });
  it('a longer revision never replaces a shorter draft with the same number of issues', async () => {
    const queue = [words(140, 'b'), words(150, 'c')];
    const out = await refineUntilClean(words(120, 'a'), async () => queue.shift()!, { maxWords: 110 });
    expect(countWords(out.bodyText)).toBe(120);
  });
});

// Review 2026-12-31: the answer outranks the word count, whichever came first.
describe('refineUntilClean: a draft that answers beats one that dodges', () => {
  const dodge = { bodyText: 'You can see our whole range on the website today.' };
  const answers = { bodyText: `We have no need for caps at the moment. ${'word '.repeat(12)}`.trim() };
  const open = async (c: { bodyText: string }) => (c.bodyText.includes('caps') ? [] : ['The reply does not answer this: "Which caps?"']);
  it('even when the answer runs a few words over the limit', async () => {
    const out = await refineUntilClean(dodge, async () => answers, { maxWords: 15 }, 1, open);
    expect(out).toBe(answers);
  });
  it('and a short dodge never replaces it', async () => {
    const seen: string[][] = [];
    const out = await refineUntilClean(answers, async (_p, issues) => { seen.push(issues); return dodge; }, { maxWords: 15 }, 1, open);
    expect(out).toBe(answers);
    expect(seen[0].length).toBe(1); // only the length was at fault
  });
});

// Review 2026-12-31: the order-status and shipping agents leave the date, the
// status and the days to a line added after the reply, so the check must see it.
describe('the answer check reads the line that is added after the reply', () => {
  const run = async (confident: boolean) => {
    const checks: string[] = [];
    const llm = { available: true, async jsonChain(o: any) {
      const usage = { model: 'm', promptTokens: 1, completionTokens: 1, costUsd: 0 };
      if (o.system.startsWith(ANSWER_CHECK_MARKER)) { checks.push(o.user); return { ok: true, value: o.validate({ unanswered: [] }), usage }; }
      return { ok: true, usage, value: o.validate({ customerAsks: ['When will it arrive?'], bodyText: 'Your order is on its way to you.', confidence: 90, quotesPriceOrOrder: false, commercialIntent: false }) };
    } } as any;
    const agent = { category: 'order-status', displayName: 'X', description: '', department: 'support', commercial: false,
      async ground() { return { confident, facts: '', quotesFigure: false }; }, promptFragment: () => 'F', deterministicAppendix: () => 'Order #1: expected between 9 and 15 December.' } as any;
    await draftReply(llm, { async logLlmUsage() {} } as any, { inbox: { ...DEFAULT_INBOX }, llm: {} } as any,
      { agent, grounding: await agent.ground(), subject: '', conversation: 'hi', latestMessage: 'When will it arrive?', customerName: 'Jo' });
    return checks;
  };
  it('includes it when it will be sent, and leaves it out when it will not', async () => {
    expect((await run(true))[0]).toContain('expected between 9 and 15 December');
    expect((await run(false))[0]).not.toContain('expected between 9 and 15 December');
  });
});

describe('programmeLevel: when a reply may mention the affiliate programme', () => {
  const level = (role: ThreadReading['senderRole'], openAsks: string[], openText: string, introduced = false) =>
    programmeLevel({ reading: reading({ senderRole: role, openAsks }), openText, introduced });

  it('a plain service offer may carry the link once, without figures', () => {
    expect(level('marketer', [], 'We design websites. Reply and I will share our packages and pricing.')).toBe('link');
    expect(level('marketer', ['Can I send the demo?'], 'I made a demo of the improvements. Would you mind if I sent it over?')).toBe('link');
  });
  it('a question about commission or collaborating gets the full answer, whoever asks', () => {
    expect(level('marketer', ['Would you pay a 2% commission on sales?'], 'Would you pay me 2% commission after the results?')).toBe('full');
    expect(level('unknown', [], 'Open to a partnership idea?')).toBe('full');
    expect(level('creator', ['Would 3% be fair for 15-20 orders?'], 'If I can bring 15-20 orders.\nWould 3% be fair?')).toBe('full');
    expect(level('customer', ['Do you have an affiliate programme?'], 'Do you have an affiliate programme?')).toBe('full');
  });
  it('a sender who has already been told gets nothing more, unless they ask about it again', () => {
    expect(level('marketer', ['Would you like three sales systems?'], 'My area is slightly different. Would you be open to that?', true)).toBe('none');
    expect(level('marketer', ['What commission do you pay?'], 'What commission do you pay?', true)).toBe('full');
  });
  it('a sender who says they do not want it never gets it', () => {
    const refusal = "I'd like to clarify that I'm not looking for an affiliate or\ncommission-based partnership. My approach is project-based. Would you direct my enquiry to the right team?";
    expect(refusesProgramme(refusal)).toBe(true);
    expect(level('marketer', ['Would you be open to project-based growth services?'], refusal)).toBe('none');
  });
  // Review 2026-12-31.
  it('a percentage is a rate only when it is one: growth promises, discounts and statistics are not', () => {
    expect(level('marketer', ['Would you like to increase your sales by 30%?'], 'Would you like to increase your sales by 30%?')).toBe('link');
    for (const q of ['Is the 10% code still valid?', 'Do you offer 10% off?', 'Did you know 80% of shoppers leave without buying?', 'Can we get you 30% more traffic?']) {
      expect(asksAboutProgramme(q), q).toBe(false);
      expect(programmeLevel({ reading: null, openText: q, introduced: false }), q).toBe('none');
    }
    for (const q of ['Would 3% be fair?', 'If I help hit 300 orders, can I get 2%?', 'Would you consider a 3% commission?', 'What if I work for 3%?']) expect(asksAboutProgramme(q), q).toBe(true);
  });
  it('a direct question about commission is answered even beside words that look like a refusal', () => {
    const veteran = "I've worked with more than 20 affiliate programmes. What commission do you pay?";
    expect(refusesProgramme(veteran)).toBe(false);
    expect(level('creator', ['What commission do you pay?'], veteran)).toBe('full');
    expect(refusesProgramme('Do you offer any other type of collaboration?')).toBe(false);
    expect(level('unknown', ['Do you offer any other type of collaboration?'], 'Do you offer any other type of collaboration?')).toBe('full');
    expect(level('unknown', [], 'I am not looking for affiliate work. What commission would you pay a consultant?')).toBe('full');
    // Still refusals.
    expect(refusesProgramme('I want more than an affiliate deal.')).toBe(true);
    expect(refusesProgramme('I had a different kind of partnership in mind.')).toBe(true);
    // The reader's paraphrase alone does not undo a refusal in their own words.
    expect(level('marketer', ['Are you open to a non-commission arrangement?'], "I'm not looking for an affiliate or commission-based partnership.")).toBe('none');
  });
  // Pull request 45 review: the refusal was forgotten on their next message.
  it('an earlier refusal still counts, until they ask about commission or the affiliate programme themselves', () => {
    const after = (q: string) => programmeLevel({ reading: reading({ senderRole: 'unknown', openAsks: [q] }), openText: q, introduced: true, refusedBefore: true });
    expect(after('Do you offer any other type of collaboration?')).toBe('none');
    expect(after('Are you open to a partnership on a fixed fee?')).toBe('none');
    expect(after('Is there anything other than the affiliate programme?')).toBe('none');
    expect(after('What commission would you pay?')).toBe('full');
    expect(after('Would 3% be fair?')).toBe('full');
    expect(after('How do I join your affiliate programme?')).toBe('full');
  });
  it('someone already told about the programme gets an answer about applying, and nothing for a new pitch', () => {
    for (const q of ['Do I need a website to apply?', 'How long does the application take?', 'When do I get my discount code?', 'How do partners get paid?', 'How many followers do I need?']) {
      expect(level('creator', [q], q, true), q).toBe('full');
      expect(level('customer', [q], q, true), q).toBe('none');
    }
    expect(level('marketer', ['Can we discuss a redesign of your store?'], 'Can we discuss a redesign of your store?', true)).toBe('none');
  });
  it('a question about the payment method is a question about the programme, once they have been told of it', () => {
    for (const q of ['Do you pay by PayPal?', 'Is it PayPal or bank transfer?', 'What payment method do you use?']) {
      expect(level('creator', [q], q, true), q).toBe('full');
      expect(level('customer', [q], q, true), q).toBe('none');   // a shopper asking how to pay for an order
    }
  });
  it('a greeting or an ordinary customer question never gets it', () => {
    expect(level('unknown', [], 'Merry Christmas! We hope to build a great partnership with you in the coming year!')).toBe('none');
    expect(level('customer', ['Is the 10% code still valid?'], 'Is the 10% code still valid?')).toBe('none');
  });
  it('without a reading it falls back to the sender\'s own words', () => {
    expect(programmeLevel({ reading: null, openText: 'Our agency offers SEO and store redesign.', introduced: false })).toBe('link');
    expect(programmeLevel({ reading: null, openText: 'I want to promote your products for commission', introduced: false })).toBe('full');
    expect(programmeLevel({ reading: null, openText: 'Do you ship to Germany?', introduced: false })).toBe('none');
  });
  it('asksAboutProgramme reads questions, not every mention', () => {
    expect(asksAboutProgramme('Can I get 2%?')).toBe(true);
    expect(asksAboutProgramme('Do the bowls arrive as shown?')).toBe(false);
  });
});

describe('the gate holds a draft to that level', () => {
  it('flags a programme mention that is not allowed, and figures nobody asked for', () => {
    const body = `We are not looking for a redesign at the moment.\n\n${PROGRAMME_PARA}`;
    expect(findDraftIssues(body, { programme: 'none' }).join(' ')).toMatch(/affiliate programme/i);
    expect(findDraftIssues(body, { programme: 'link' })).toEqual([]);
    expect(findDraftIssues(`${body}\n\n${FIGURES_PARA}`, { programme: 'link' }).join(' ')).toMatch(/commission figures/i);
    expect(findDraftIssues(`${body}\n\n${FIGURES_PARA}`, { programme: 'full' })).toEqual([]);
    expect(findDraftIssues(`${body}\n\n${FIGURES_PARA}`, {})).toEqual([]); // no level known: nothing enforced
  });
  // Replay 2026-12-31: "Yes, our affiliate programme is open to anyone" went out
  // with nowhere to apply (owner rule 2026-08-14: an introduction carries the link).
  it('an introduction without the link is flagged, and the link is added if the revisions miss it', () => {
    const bare = 'Yes, our affiliate programme is open to anyone, and it is the partnership we offer.';
    expect(findDraftIssues(bare, { programme: 'full' }).join(' ')).toContain(AFFILIATE_APPLY_URL);
    expect(ensureProgrammeLink(bare, 'full', [])).toBe(`${bare}\n\nYou can apply here: ${AFFILIATE_APPLY_URL}`);
    // Already linked, already given earlier on the thread, no mention, or no level: unchanged.
    expect(ensureProgrammeLink(PROGRAMME_PARA, 'full', [])).toBe(PROGRAMME_PARA);
    expect(ensureProgrammeLink(bare, 'full', [PROGRAMME_PARA])).toBe(bare);
    expect(findDraftIssues(bare, { programme: 'full', priorOutbound: [PROGRAMME_PARA] })).toEqual([]);
    expect(ensureProgrammeLink('Yes, we ship to Germany.', 'full', [])).toBe('Yes, we ship to Germany.');
    expect(ensureProgrammeLink(bare, undefined, [])).toBe(bare);
  });
  // Gate review 27c22c4f: our figures without the word "affiliate" passed the gate.
  it('commission figures alone are flagged when the programme was not asked about', () => {
    const bare = 'We are not looking for that at the moment. You would earn 2% of the goods value of every paid order.';
    expect(findDraftIssues(bare, { programme: 'none' }).length).toBe(1);
    expect(findDraftIssues(bare, { programme: 'full', priorOutbound: [PROGRAMME_PARA] })).toEqual([]);
  });
  it('an event discount is not a programme mention', () => {
    const event = 'Yes, the Boxing Day sale is on: 15% off with code BOXING until 31 December.';
    expect(mentionsProgramme(event)).toBe(false);
    expect(statesCommission(event)).toBe(false);
  });
  it('stripProgramme removes what the revisions left, and keeps the answer', () => {
    const body = `Thank you for sharing your work. We do not need web development at the moment.\n\n${PROGRAMME_PARA}\n\n${FIGURES_PARA}`;
    const none = stripProgramme(body, 'none');
    expect(none).toBe('Thank you for sharing your work. We do not need web development at the moment.');
    const link = stripProgramme(body, 'link');
    expect(link).toContain(AFFILIATE_APPLY_URL);
    expect(link).not.toMatch(/2%/);
    expect(stripProgramme(body, 'full')).toBe(body);
  });
  it('stripProgramme never empties a reply that is only the programme', () => {
    const only = `Thank you for getting in touch!\n\n${PROGRAMME_PARA}`;
    expect(stripProgramme(only, 'none')).toBe(only);
  });
});

describe('a paragraph already sent on the thread is a repeat', () => {
  const sent = `Hi Sam,\n\n${PROGRAMME_PARA}\n\n${FIGURES_PARA}\n\nBest Regards,\nActive Paw Partnerships`;
  it('is caught inside an otherwise new reply', () => {
    const next = `Your enquiry has reached the team here, and project work is not something we need this time.\n\n${FIGURES_PARA}`;
    expect(repeatsPriorParagraph(next, [sent])).toBe(true);
    expect(findDraftIssues(next, { priorOutbound: [sent] }).join(' ')).toMatch(/already sent/i);
  });
  it('a courtesy close may recur, and a new paragraph is not a repeat', () => {
    const close = 'If you have any other questions or need any further assistance, please do not hesitate to get in touch.';
    expect(repeatsPriorParagraph(`Yes, the bed comes in grey and in blue, and both can be washed at 30 degrees.\n\n${close}`, [`Hi Sam,\n\n${close}`])).toBe(false);
  });
});

describe('the answer check', () => {
  const store = () => new TenantStore(env.DB, SHOP);
  const cfg = { llm: DEFAULT_LLM, inbox: DEFAULT_INBOX } as any;
  const reply = (content: unknown, seen: string[] = []) => new LlmClient({ openrouter: 'k' }, (async (_u: string, init: RequestInit) => {
    seen.push(String(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }], usage: { cost: 0 } }), { status: 200 });
  }) as unknown as typeof fetch);
  it('returns the questions the reply left open', async () => {
    const seen: string[] = [];
    const out = await unansweredAsks(reply({ unanswered: [2] }, seen), store(), cfg, ['Which caps do you source?', 'Would 3% be fair?'], 'We have no need for caps at the moment.');
    expect(out).toEqual(['Would 3% be fair?']);
    expect(seen[0]).toContain(ANSWER_CHECK_MARKER);
    // Replay 2026-12-31: "may I speak with the owner?" was answered, and sent back.
    expect(seen[0]).toContain('answers a request to speak to the owner');
  });
  it('fails open: no questions means no call, and an unusable answer finds nothing', async () => {
    const seen: string[] = [];
    expect(await unansweredAsks(reply({ unanswered: [1] }, seen), store(), cfg, [], 'Hello.')).toEqual([]);
    expect(seen).toEqual([]);
    expect(await unansweredAsks(reply('not json'), store(), cfg, ['q'], 'Hello.')).toEqual([]);
    expect(await unansweredAsks(reply({ unanswered: [7, -1, 'x'] }), store(), cfg, ['q'], 'Hello.')).toEqual([]);
  });
});

describe('prompts', () => {
  it('the service-offer rule is stated once, answers first, and gives no figures', () => {
    const p = otherAgent.promptFragment({ confident: true, facts: '', quotesFigure: false, data: { programme: 'link' } });
    expect(SHARED_SCAFFOLDING).toContain('An offer to SELL US a service');
    expect(SHARED_SCAFFOLDING).toMatch(/ONE friendly sentence/);
    expect(SHARED_SCAFFOLDING).toMatch(/not something we need at the moment/);
    expect(SHARED_SCAFFOLDING).toContain(AFFILIATE_APPLY_URL);
    expect(SHARED_SCAFFOLDING).not.toMatch(/\d%/);
    expect(p).not.toMatch(/SELL US/);
    expect(p).not.toContain(PARTNERSHIP_STANCE);
  });
  it('the partnership policy reaches the prompt only when it is relevant', () => {
    const at = (programme?: string) => partnershipPolicyFor({ confident: true, facts: '', quotesFigure: false, data: programme ? { programme } : undefined });
    expect(at('full')).toContain(PARTNERSHIP_STANCE); // 2027-01-01: plus how partners are paid
    expect(at()).toBe(PARTNERSHIP_STANCE); // unknown: as before
    expect(at('link')).toBe('');
    expect(at('none')).toMatch(/do not mention the affiliate programme/i);
  });
  it('someone already told gets the application facts, not the whole introduction again', () => {
    const told = partnershipPolicyFor({ confident: true, facts: '', quotesFigure: false, data: { programme: 'full', told: true } });
    expect(told).not.toContain(PARTNERSHIP_STANCE);
    expect(told).not.toMatch(/ALWAYS state/);
    expect(told).toMatch(/already told them/i);
    expect(told).toMatch(/blog, YouTube, Instagram/);          // a channel, so no website of their own
    expect(told).toMatch(/48 hours/);
    expect(told).toMatch(new RegExp(`${COMMISSION_CLEARANCE_DAYS} days`));
    expect(told).toMatch(/coupon, deal/i);
    expect(told).toContain('https://activepaw.co.uk/apps/pawscout/affiliate/terms');
    expect(told).toMatch(/never guess/i);
    // Tried with the real model: "there is no minimum" is more than any page says,
    // and the terms page was offered for a payout method it does not give.
    expect(told).toMatch(/does not state a minimum number of followers/i);
    expect(told).toMatch(/never say that there is no minimum/i);
    expect(told).toMatch(/do not send them to the terms for/i);
    expect(partnershipPolicyFor({ confident: true, facts: '', quotesFigure: false, data: { programme: 'full' } })).toContain(PARTNERSHIP_STANCE);
    expect(partnershipPolicyFor({ confident: true, facts: '', quotesFigure: false, data: { programme: 'none', told: true } })).not.toMatch(/48 hours/);
  });
  // Owner 2027-01-01, asked how partners are paid: "PayPal for now".
  it('whoever asks how partners are paid can be told PayPal, the fees and how to give us the address', () => {
    const policy = (data: any) => partnershipPolicyFor({ confident: true, facts: '', quotesFigure: false, data });
    for (const p of [policy({ programme: 'full', told: true }), policy({ programme: 'full' })]) {
      expect(p).toMatch(/partners by PayPal/);
      expect(p).toMatch(/only if they ask how they are paid/i);
      // Answered by the owner later the same day: fees, and how the address reaches us.
      expect(p).toMatch(/PayPal fees are the partner's to pay/);
      expect(p).toMatch(/once approved, by replying to their approval email/);
      expect(p).toMatch(/application does not ask for it/);
      expect(p).not.toMatch(/not published/i);
    }
    expect(policy({ programme: 'none', told: true })).not.toMatch(/PayPal/);
  });
  // The facts are copied from published pages; if a page changes, this fails.
  it('every application fact is still what the application page and the terms say', async () => {
    const terms = renderTermsPage({} as any);
    expect(terms).toMatch(/about two minutes/);
    expect(terms).toMatch(/using your own name, email, or address earns no commission/);
    expect(terms).toMatch(/Coupon, deal, and cashback-aggregator sites are not eligible/);
    const form = await renderApplyForm({} as any, { SHOPIFY_API_SECRET: 's' } as any, 0, { preview: true });
    expect(form).toMatch(/Channel URL \(blog, YouTube, Instagram, etc\.\)/);
    expect(form).toMatch(/within 48 hours/);
    expect(form).toMatch(/All fields are required/);
    expect(form).toMatch(/Either way, we email you the outcome/);
  });
  it('the privacy reply is not for a seller who asks what we need', () => {
    expect(SHARED_SCAFFOLDING).toMatch(/SELLING us a service or goods outside our range[^.]*asks what we need/i);
    // A supplier of pet goods is never told we have no need for their range.
    expect(SUPPLIER_PROMPT).toMatch(/nothing specific to request at the moment/i);
    expect(SUPPLIER_PROMPT).toMatch(/never that we have no need for their range/i);
    expect(OFF_NICHE_SUPPLIER_PROMPT).toMatch(/no need for/i);
    expect(findDraftIssues('We keep our sourcing details private, so we cannot share which cap styles we use.', { supplierLane: true, offNiche: true }).join(' ')).toMatch(/privacy reply/i);
  });
});

// 2026-12-31, live: "Nothing has been decided for the new year yet" went to a
// seller who asked what we are planning. Nobody had told the drafter that.
describe('our plans are private, never made up', () => {
  it('the prompt covers plans, and rules out claiming what is or is not decided', () => {
    expect(SHARED_SCAFFOLDING).toMatch(/what we are planning/i);
    expect(SHARED_SCAFFOLDING).toMatch(/never say what has or has not been decided/i);
  });
  it('the gate flags a claim about what we have decided, and accepts the private answer', () => {
    for (const bad of ['Nothing has been decided for the new year yet, so we have no plans to share at the moment.', 'We have not finalised our plans for 2027.', "We haven't decided anything for January yet.", 'We have no plans for the new year yet.']) {
      expect(findDraftIssues(bad).join(' '), bad).toMatch(/plans/i);
    }
    for (const ok of ['We keep our plans private, but thank you for asking.', 'We are not able to share our plans.', 'We are not looking for a redesign at the moment.', 'We have not received your file yet.']) {
      expect(findDraftIssues(ok).join(' '), ok).not.toMatch(/plans/i);
    }
  });
});

describe('the two long templates are short, and answer what was asked', () => {
  const core = (b: string) => b.replace(/^Hi [^\n]*\n+/, '').replace(/\n+Best Regards,[\s\S]*$/, '');
  it('the service answer is short, leaves the door open and gives no figures unless asked', () => {
    const plain = buildServiceProveFirst('Jo');
    expect(countWords(core(plain))).toBeLessThanOrEqual(70);
    expect(plain).toMatch(/at the moment/i);
    expect(plain).toContain(AFFILIATE_APPLY_URL);
    expect(plain).not.toMatch(/\d%/);
    const asked = buildServiceProveFirst('Jo', { commission: true, access: true, offPlatform: true });
    expect(asked).toContain(`${STANDARD_COMMISSION_PCT}% of the goods value`);
    expect(asked).toContain(`${TIER_REVIEW_ORDERS} tracked orders`);
    expect(asked).toMatch(/do not give store, admin, collaborator or staff access/i);
    expect(asked).toMatch(/not able to (?:use|move to) WhatsApp/i);
  });
  it('the signup invite is at most 75 words and answers a higher rate before anything else', () => {
    const plain = buildSignupInvite('Jo');
    expect(countWords(core(plain))).toBeLessThanOrEqual(75);
    expect(plain).toContain(`${TIER_MAX_PCT}%`);
    const asked = buildSignupInvite('Jo', { rateAbove: true });
    expect(asked.indexOf('rate you suggested')).toBeGreaterThan(0);
    expect(asked.indexOf('rate you suggested')).toBeLessThan(asked.indexOf('affiliate programme'));
  });
  it('each second touch is still shorter than its first', () => {
    expect(countWords(buildSecondTouch('service_prove_first', 'Jo'))).toBeLessThan(countWords(buildServiceProveFirst('Jo')));
    expect(countWords(buildSecondTouch('signup_invite', 'Jo'))).toBeLessThan(countWords(buildSignupInvite('Jo')));
  });
});

describe('detectRateAboveStandard: "Would 3% be fair?"', () => {
  it('is a counter-offer', () => {
    expect(detectRateAboveStandard('If I can bring 15-20 orders before Dec 30.\nWould 3% be fair?')).toBe(true);
    expect(detectRateAboveStandard('Is 4% okay for you?')).toBe(true);
    expect(detectRateAboveStandard('Would 5% work for you?')).toBe(true);
  });
  // Pull request 44 review: the template and the prompt must agree on what a rate is.
  it('"can I get 3%?" is a rate for the template too, and a wanted discount is not', () => {
    const ask = 'We offer growth services. If I help hit 300 orders, can I get 3%?';
    expect(detectRateAboveStandard(ask)).toBe(true);
    expect(asksCommission(ask)).toBe(true);
    expect(asksCommission('If I help hit 300 orders, can I get 2%?')).toBe(true);
    for (const t of ['Can I get 10% off?', 'Do you have a 20% discount code?', 'We have 30% growth on average.', 'Can we get you 30% more traffic?']) {
      expect(asksCommission(t), t).toBe(false);
      expect(detectRateAboveStandard(t), t).toBe(false);
    }
  });
  it('our own rate is not, and neither is a growth promise', () => {
    expect(detectRateAboveStandard('Would 2% be fair?')).toBe(false);
    expect(detectRateAboveStandard('A 30% fair trade blend')).toBe(false);
  });
});

// --- The whole path, with a mocked model that misbehaves as December's did ---

async function seed(inbound: string[], outboundAfterFirst?: string, category = 'other') {
  const s = new TenantStore(env.DB, SHOP);
  await s.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
  await s.seedConfig({ collectionMap: ACTIVE_PAW_COLLECTION_MAP, gates: { popularityFloor: 1, priceMin: 1, priceMax: 9, relevance: 'title' },
    pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: { ...DEFAULT_INBOX }, target: 12 });
  await s.upsertContact({ email: 'p@x.com', name: 'Sam', phone: null });
  const tid = await s.createThread({ contactEmail: 'p@x.com', subject: 'Hello', subjectNorm: 'hello', receivedAt: '2026-12-20T10:00:00Z', initialStatus: 'new' });
  for (let i = 0; i < inbound.length; i++) {
    await s.insertInboundMessageIfNew({ threadId: tid, messageId: `<m${i}@x>`, inReplyTo: null, references: [], from: 'p@x.com', to: 'contact@activepaw.co.uk', subject: 'Hello', bodyText: inbound[i], bodyHtml: null, headersJson: '{}', receivedAt: `2026-12-2${i}T10:00:00Z` });
    if (i === 0 && outboundAfterFirst) await s.insertOutboundMessage({ threadId: tid, messageId: '<o1@activepaw.co.uk>', from: 'contact@activepaw.co.uk', to: 'p@x.com', subject: 'Re: Hello', bodyText: outboundAfterFirst, bodyHtml: '', sentAt: '2026-12-20T12:00:00Z' });
  }
  await s.setThreadClassification(tid, { status: 'needs_reply', primaryCategory: category as any, intentScore: 10, summary: 's', classifiedAt: '2026-12-20T10:05:00Z' });
  return { s, tid };
}
function model(read: ThreadReading, drafts: string[], unanswered: number[][] = [[]]) {
  const systems: string[] = []; let d = 0; let c = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (!String(url).includes('openrouter')) return new Response('{}', { status: 200 });
    const sys: string = JSON.parse(String(init.body)).messages?.[0]?.content ?? '';
    let content: unknown;
    if (sys.startsWith(THREAD_READER_MARKER)) content = read;
    else if (sys.startsWith(ANSWER_CHECK_MARKER)) content = { unanswered: unanswered[Math.min(c++, unanswered.length - 1)] };
    else { systems.push(sys); content = { customerAsks: [], bodyText: drafts[Math.min(d++, drafts.length - 1)], confidence: 90, quotesPriceOrOrder: false, commercialIntent: false }; }
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { cost: 0 } }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, systems };
}
const compose = async (s: TenantStore, tid: string, f: typeof fetch, opts = {}) =>
  composeDraftForThread(ENV, s, (await s.getConfig())!, (await s.getThreadWithMessages(tid))!.thread, f, opts);

describe('composeDraftForThread on the audited threads', () => {
  const ANSWER = 'Thank you for explaining. Project-based growth work is not something we need this time, but we will keep your details on file.';

  it('a sender who refused the affiliate route is not sent it again, whatever the model writes', async () => {
    const { s, tid } = await seed(['May I speak with the owner?', "I'm not looking for an affiliate or commission-based partnership. Would you be open to project-based work?"],
      `Hi Sam,\n\n${PROGRAMME_PARA}\n\n${FIGURES_PARA}\n\nBest Regards,\nActive Paw Partnerships`);
    const m = model(reading({ openAsks: ['Would you be open to project-based work?'] }), [`${ANSWER}\n\n${PROGRAMME_PARA}\n\n${FIGURES_PARA}`]);
    await compose(s, tid, m.fetchImpl);
    const body = (await s.getPendingDraft(tid))!.body_text;
    expect(body).toContain('not something we need this time');
    expect(body).not.toMatch(/affiliate|2%/i);
    expect(m.systems[0]).not.toContain(PARTNERSHIP_STANCE);
  });

  it('a sender who refused earlier and asks for another arrangement is not pitched again', async () => {
    const ask = 'Do you offer any other type of collaboration?';
    const { s, tid } = await seed(["I'm not looking for an affiliate or commission-based partnership.", ask], 'That is not something we need at the moment, but thank you for explaining.');
    const m = model(reading({ senderRole: 'unknown', offered: '', openAsks: [ask] }), [`We have no other arrangement to offer at the moment, but thank you for asking about it.\n\n${PROGRAMME_PARA}`]);
    await compose(s, tid, m.fetchImpl);
    const body = (await s.getPendingDraft(tid))!.body_text;
    expect(body).toContain('no other arrangement');
    expect(body).not.toMatch(/affiliate/i);
  });

  it('an invited applicant who asks about applying is answered from the application facts', async () => {
    const ask = 'Do I need a website to apply?';
    const { s, tid } = await seed(['Is this Active Paw?', `Thanks. ${ask}`], PROGRAMME_PARA);
    await s.upsertApplicant({ threadId: tid, contactEmail: 'p@x.com', stage: 'passed_to_form' });
    const answer = 'No, you do not need a website of your own. The affiliate application asks for a link to a channel, such as a blog, YouTube or Instagram.';
    const m = model(reading({ senderRole: 'creator', offered: '', openAsks: [ask] }), [answer], [[1], []]);
    await compose(s, tid, m.fetchImpl);
    const d = (await s.getPendingDraft(tid))!;
    expect(d.body_text).toContain('you do not need a website of your own');
    expect(d.hold_reasons).not.toMatch(/question_unanswered|programme_not_asked/);
    expect(m.systems[0]).toMatch(/48 hours/);
  });

  it('a service offer keeps the link and loses the figures', async () => {
    const { s, tid } = await seed(['A fresh website for the new year? Reply and I will share a few ideas and our pricing.']);
    const m = model(reading({}), [`Thank you for getting in touch! We are not looking for a redesign at the moment.\n\n${PROGRAMME_PARA}\n\n${FIGURES_PARA}`]);
    await compose(s, tid, m.fetchImpl);
    const body = (await s.getPendingDraft(tid))!.body_text;
    expect(body).toContain('not looking for a redesign');
    expect(body).toContain(AFFILIATE_APPLY_URL);
    expect(body).not.toMatch(/2%/);
  });

  it('a reply that dodges the question is sent back with the question, and the answer wins', async () => {
    const ask = 'Which cap styles are you sourcing?';
    const { s, tid } = await seed(['We make caps. Which cap styles are you sourcing?']);
    const m = model(reading({ senderRole: 'unknown', openAsks: [ask], offered: '' }),
      ['Thank you for getting in touch! You can see our whole range of dog and cat products on the website.', 'Thank you for getting in touch! We have no need for caps at the moment.'], [[1], []]);
    await compose(s, tid, m.fetchImpl);
    const d = (await s.getPendingDraft(tid))!;
    expect(d.body_text).toContain('no need for caps');
    expect(m.systems[1]).toContain('REVISION REQUIRED');
    expect(m.systems[1].split('REVISION REQUIRED')[1]).toContain(ask);
    expect(d.hold_reasons).not.toContain('question_unanswered');
  });

  it('a question still open after the revisions holds the draft for the owner', async () => {
    const { s, tid } = await seed(['Do the beds come in blue?']);
    const m = model(reading({ senderRole: 'customer', openAsks: ['Do the beds come in blue?'], offered: '' }), ['Our beds are soft, washable and made for dogs and cats of every size.'], [[1]]);
    await compose(s, tid, m.fetchImpl);
    expect((await s.getPendingDraft(tid))!.hold_reasons).toContain('question_unanswered');
  });

  it('a reply that is only our commission figures is held, asked about or not', async () => {
    const bare = 'You would earn 2% of the goods value of every paid order placed with your own code.';
    for (const [over, text] of [[{ senderRole: 'unknown', offered: '' }, 'Tell me more about your shop please.'], [{}, 'We design websites and would love to help.']] as const) {
      const { s, tid } = await seed([text]);
      await compose(s, tid, model(reading(over as Partial<ThreadReading>), [bare]).fetchImpl);
      expect((await s.getPendingDraft(tid))!.hold_reasons, text).toContain('programme_not_asked');
    }
  });

  // Pull request 44 review: the answer sat in a sentence the clean-up removes.
  it('an answer lost in the clean-up still holds the draft', async () => {
    const ask = 'Which platform is your store on?';
    const { s, tid } = await seed(['Is this Active Paw?', `Thank you. ${ask}`], PROGRAMME_PARA);
    const m = model(reading({ senderRole: 'unknown', offered: '', openAsks: [ask] }), ['Thank you for coming back to us today. Our affiliate programme runs on Shopify, as the whole store does.']);
    const f = (async (u: string, i: RequestInit) => {
      const msgs = String(u).includes('openrouter') ? JSON.parse(String(i.body)).messages : [];
      if (!msgs[0]?.content?.startsWith(ANSWER_CHECK_MARKER)) return m.fetchImpl(u, i);
      const unanswered = JSON.parse(msgs[1].content).reply.includes('Shopify') ? [] : [1];
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ unanswered }) } }], usage: { cost: 0 } }), { status: 200 });
    }) as unknown as typeof fetch;
    await compose(s, tid, f);
    const d = (await s.getPendingDraft(tid))!;
    expect(d.body_text).not.toMatch(/affiliate|Shopify/);
    expect(d.hold_reasons).toContain('question_unanswered');
  });

  it('tells the model the length limit before the first draft: shorter for a seller than for a customer', async () => {
    const a = await seed(['We design websites.']);
    const m1 = model(reading({}), ['We are not looking for a website at the moment, thank you.']);
    await compose(a.s, a.tid, m1.fetchImpl);
    expect(m1.systems[0]).toMatch(/at most 60 words/);
    const m2 = model(reading({ senderRole: 'customer', offered: '' }), ['Yes, we are open and taking orders on the website today.']);
    await compose(a.s, a.tid, m2.fetchImpl, { force: true });
    expect(m2.systems.at(-1)).toMatch(/at most 110 words/);
    // The limit follows what the reply may say, not the role the reader guessed (review 2026-12-31).
    const m3 = model(reading({ senderRole: 'unknown', openAsks: ['Are you open to a partnership?'], offered: '' }), ['Yes, our affiliate programme is open to anyone.']);
    await compose(a.s, a.tid, m3.fetchImpl, { force: true });
    expect(m3.systems[0]).toMatch(/at most 80 words/);
  });
});

describe('a greeting that asks and offers nothing gets no draft', () => {
  const greeting = reading({ senderRole: 'unknown', offered: '', replyNeeded: false });
  const text = 'Merry Christmas! We hope to build a great partnership with you in the coming year!';
  it('the reader is told that a first message of holiday wishes needs no reply, and a bare hello does', async () => {
    const { s, tid } = await seed([text]);
    let sys = '';
    const inner = model(greeting, ['x']).fetchImpl;
    await compose(s, tid, (async (u: string, i: RequestInit) => {
      const c = String(i?.body ?? ''); if (c.includes(THREAD_READER_MARKER)) sys = JSON.parse(c).messages[0].content;
      return inner(u, i);
    }) as unknown as typeof fetch);
    expect(sys).toMatch(/only seasonal or holiday wishes/i);
    expect(sys).toMatch(/a bare hello[^.;]*true/i);
  });
  it('waits instead of pitching, and Draft anyway still drafts', async () => {
    const { s, tid } = await seed([text]);
    expect(await compose(s, tid, model(greeting, ['x']).fetchImpl)).toEqual({ noReply: true });
    expect(await s.getPendingDraft(tid)).toBeNull();
    expect((await s.getThreadWithMessages(tid))!.thread.status).toBe('awaiting_customer');
    const r = await compose(s, tid, model(greeting, ['Thank you for the kind wishes, and a happy new year to you too.']).fetchImpl, { force: true });
    expect(r && 'draftId' in r).toBe(true);
  });
  it('never silences a customer, a customer lane, or anyone with an open question', async () => {
    for (const [over, cat] of [[{ senderRole: 'customer' }, 'other'], [{}, 'complaint'], [{ openAsks: ['Are you open?'] }, 'other']] as const) {
      const { s, tid } = await seed([text + JSON.stringify(over) + cat], undefined, cat);
      const r = await compose(s, tid, model({ ...greeting, ...over } as ThreadReading, ['Thank you for the kind wishes, and a happy new year to you too.']).fetchImpl);
      expect(r && 'draftId' in r, `${JSON.stringify(over)} ${cat}`).toBe(true);
    }
  });
});
