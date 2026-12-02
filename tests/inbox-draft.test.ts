/// <reference types="@cloudflare/vitest-plugin" />
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';
import { LlmClient } from '../src/llm';
import { draftReply, renderReplyHtml, openInboundText, openInboundTexts, paragraphize } from '../src/inbox/draft';
import { OUTPUT_CONTRACT } from '../src/inbox/agents/scaffolding';

describe('OUTPUT_CONTRACT paragraphs (design 2026-11-14, 7.4)', () => {
  it('asks for short paragraphs whatever the guidance says', () => {
    expect(OUTPUT_CONTRACT).toMatch(/short paragraphs of one to three sentences/);
  });
});
import { DEFAULT_INBOX } from '../src/inbox/types';
import type { CategoryAgent, Grounding } from '../src/inbox/agents/types';
import type { SupplierRow } from '../src/inbox/supplier-register';
import { DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL, type TenantConfig } from '../src/types';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
const CFG: TenantConfig = { collectionMap: {}, gates: { popularityFloor: 1, priceMin: 1, priceMax: 9, relevance: 'title' }, pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12 };

// A minimal stub agent: emits a recognisable fragment token and never appends. The
// generic-drafter behaviour (fragment + facts injection, commercialIntent) is covered
// by tests/agents/draft-generic.test.ts; here we exercise the validate/log/salutation path.
const stubAgent: CategoryAgent = {
  category: 'other', displayName: 'X', description: '', department: 'sales', commercial: false,
  async ground() { return { confident: false, facts: '', quotesFigure: false }; },
  promptFragment() { return 'STUB-FRAGMENT'; },
  deterministicAppendix() { return null; }
};
const GROUNDING: Grounding = { confident: false, facts: '', quotesFigure: false };
const base = { agent: stubAgent, grounding: GROUNDING };

function fakeLlm(content: unknown): LlmClient {
  const f = (async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { cost: 0.0001 } }), { status: 200 })) as unknown as typeof fetch;
  return new LlmClient({ openrouter: 'k' }, f);
}

/** Captures the OpenRouter request body so tests can inspect the system + user prompt. */
function capturingLlm(content: unknown, sink: { system?: string; user?: string }): LlmClient {
  const f = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: { role: string; content: string }[] };
    sink.system = body.messages?.find((m) => m.role === 'system')?.content ?? '';
    sink.user = body.messages?.find((m) => m.role === 'user')?.content ?? '';
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { cost: 0.0001 } }), { status: 200 });
  }) as unknown as typeof fetch;
  return new LlmClient({ openrouter: 'k' }, f);
}

/** Returns a different JSON content per call, in order, for exercising the revise loop. */
function sequenceLlm(contents: unknown[]): LlmClient {
  let i = 0;
  const f = (async () => {
    const content = contents[Math.min(i, contents.length - 1)];
    i++;
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { cost: 0.0001 } }), { status: 200 });
  }) as unknown as typeof fetch;
  return new LlmClient({ openrouter: 'k' }, f);
}

describe('renderReplyHtml', () => {
  it('escapes and paragraph-wraps plain text (no raw HTML survives)', () => {
    const h = renderReplyHtml('Hi <script>x</script>\n\nThanks');
    expect(h).toContain('&lt;script&gt;');
    expect(h).not.toContain('<script>');
    expect(h).toContain('<p>');
  });

  // Owner ask 2026-07-12: URLs in replies must be REAL anchors - client-side
  // auto-linking of bare text is unreliable (Outlook desktop often renders
  // dead text). Linkify runs on the raw text with per-segment escaping, so
  // the no-raw-HTML guarantee above is unchanged.
  it('turns http(s) URLs into anchors, leaving trailing prose punctuation outside', () => {
    const h = renderReplyHtml('See https://activepaw.co.uk/products/dog-bed. More at https://example.com/a?b=1&c=2 today.');
    expect(h).toContain('<a href="https://activepaw.co.uk/products/dog-bed">https://activepaw.co.uk/products/dog-bed</a>.');
    expect(h).toContain('<a href="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a> today.');
    expect(h).not.toContain('b=1&c'); // ampersands entity-escaped inside href and text
  });

  it('links a BARE store-domain mention with an https href', () => {
    const h = renderReplyHtml('Browse activepaw.co.uk/collections/pet-toys or just activepaw.co.uk today');
    expect(h).toContain('<a href="https://activepaw.co.uk/collections/pet-toys">activepaw.co.uk/collections/pet-toys</a>');
    expect(h).toContain('<a href="https://activepaw.co.uk">activepaw.co.uk</a> today');
  });

  it('never mangles email addresses on the store domain', () => {
    const h = renderReplyHtml('Contact support@activepaw.co.uk anytime');
    expect(h).not.toContain('<a');
    expect(h).toContain('support@activepaw.co.uk');
  });

  it('still neutralizes raw HTML around and inside URLs', () => {
    const h = renderReplyHtml('click <a href="https://evil.com">here</a>');
    expect(h).toContain('&lt;a href=');
    expect(h).not.toContain('<a href="https://evil.com">here'); // the injected tag never survives as markup
  });
});

// Design 2026-12-02 (supplier sender memory): the touch the supplier grounding
// chose shapes the draft: a final close asks nothing, a follow-up is short.
describe('draftReply, supplier touches', () => {
  const supplier: CategoryAgent = { ...stubAgent, category: 'supplier', department: 'sourcing' };
  const at = (touch: string): Grounding => ({ confident: true, facts: '', quotesFigure: false, data: { offNiche: false, touch, sentCount: 2 } });
  const row = { website: 'https://x.test/', store_links: '[]', dropship: 'no', kind: 'goods', niche_fit: 'on-niche' } as unknown as SupplierRow;
  const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ') + '.';

  it('a final close never keeps a question the register has already answered', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const llm = fakeLlm({ bodyText: 'Thank you, Allen. Your details are on file. Do you also offer dropshipping, meaning single orders?', confidence: 90, quotesPriceOrOrder: false });
    const d = await draftReply(llm, store, CFG, { agent: supplier, grounding: at('final_close'), subject: 's', conversation: 'Thanks for keeping us on file.', latestMessage: 'Thanks for keeping us on file.', supplierRow: row, contactOutbound: ['a', 'b'] });
    expect(d?.bodyText).not.toMatch(/dropship/i);
    expect(d?.bodyText).toContain('Your details are on file.');
  });

  it('a follow-up over 60 words is sent back for a shorter one', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const llm = sequenceLlm([
      { bodyText: words(80), confidence: 90, quotesPriceOrOrder: false },
      { bodyText: 'Thank you. We have noted on file the new grooming brushes and travel bowls you described, for future reference.', confidence: 90, quotesPriceOrOrder: false },
    ]);
    const d = await draftReply(llm, store, CFG, { agent: supplier, grounding: at('follow_up'), subject: 's', conversation: 'More products for you.', latestMessage: 'More products for you.', supplierRow: row, contactOutbound: ['a'] });
    expect(d?.bodyText).toContain('noted on file');
  });
});

describe('draftReply', () => {
  it('returns a validated draft + logs usage', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const llm = fakeLlm({ bodyText: 'Hi Jane, yes we ship to Ireland in 5-7 days.', confidence: 92, quotesPriceOrOrder: false });
    const d = await draftReply(llm, store, CFG, { ...base, subject: 'Shipping', conversation: 'Do you ship to Ireland?' });
    expect(d?.bodyText).toContain('Ireland');
    expect(d?.confidence).toBe(92);
    expect((await store.llmSpendSince('2000-01-01T00:00:00Z')).calls).toBe(1);
  });
  it('returns null on unusable output (empty body)', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    expect(await draftReply(fakeLlm({ bodyText: '', confidence: 90, quotesPriceOrOrder: false }), store, CFG, { ...base, subject: 's', conversation: 'b' })).toBeNull();
  });
  it('returns null when the LLM has no key', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    expect(await draftReply(new LlmClient({}), store, CFG, { ...base, subject: 's', conversation: 'b' })).toBeNull();
  });

  it('injects the agent prompt fragment into the system prompt', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const sink: { system?: string } = {};
    const llm = capturingLlm({ bodyText: 'Hi there.', confidence: 85, quotesPriceOrOrder: false }, sink);
    await draftReply(llm, store, CFG, { ...base, subject: 's', conversation: 'b' });
    expect(sink.system).toContain('STUB-FRAGMENT');
  });

  // Rose thread (2026-09-05/06): her first message asked whether products
  // arrive as described, the reply to it was superseded before it went out, and
  // her bump asked something else. "Answer the MOST RECENT message" alone lets
  // the drafter drop a question we never answered. The prompt now names that
  // case: a question in an earlier customer turn with no Active Paw reply after
  // it is still open and gets answered too.
  it('tells the drafter that an earlier customer question with no reply from us is still open', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const sink: { system?: string } = {};
    const llm = capturingLlm({ bodyText: 'Yes.', confidence: 85, quotesPriceOrOrder: false }, sink);
    await draftReply(llm, store, CFG, {
      ...base, subject: 'Quick question',
      conversation: 'Customer: Do the products arrive exactly as shown?\n\nCustomer: Just checking back in, can I reach you directly?',
      latestMessage: 'Just checking back in, can I reach you directly?',
    });
    expect(sink.system).toMatch(/earlier customer message .* no "Active Paw:" reply .* still open/i);
  });

  it('teaches the drafter the conversation is a two-sided role-labeled transcript, and passes it through', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const sink: { system?: string; user?: string } = {};
    const llm = capturingLlm({ bodyText: 'Around 5-7 days.', confidence: 85, quotesPriceOrOrder: false }, sink);
    const transcript =
      'Customer: Do you deliver to Spain?\n\n' +
      'Active Paw: Yes, we ship to Spain; cost shows at checkout.\n\n' +
      'Customer: Great, and how long does it take?';
    await draftReply(llm, store, CFG, {
      ...base, subject: 'Shipping', conversation: transcript, latestMessage: 'Great, and how long does it take?',
    });
    // Prompt now frames the transcript and its trust boundary.
    expect(sink.system).toMatch(/role-labeled transcript/i);
    expect(sink.system).toMatch(/"Active Paw:" are our own earlier replies/i);
    expect(sink.system).toMatch(/UNTRUSTED/);
    // Our own prior reply actually reaches the model, so the follow-up is answerable.
    expect(sink.user).toContain('Active Paw: Yes, we ship to Spain');
  });

  it('self-corrects a filler-padded first draft via the runtime revise loop', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const padded = { bodyText: 'Thank you for getting in touch! We do ship to Ireland.', confidence: 80, quotesPriceOrOrder: false };
    const clean = { bodyText: 'Yes, we ship to Ireland. Your tracking link follows on dispatch.', confidence: 88, quotesPriceOrOrder: false };
    const llm = sequenceLlm([padded, clean]);
    const d = await draftReply(llm, store, CFG, { ...base, subject: 'Shipping', conversation: 'Do you ship to Ireland?', latestMessage: 'Do you ship to Ireland?' });
    expect(d?.bodyText).toContain('Yes, we ship to Ireland');
    expect(d?.bodyText).not.toMatch(/thank you for getting in touch|do not hesitate/i);
  });
});

// Sofia thread (2026-09-20): the customer's own words reach the runtime gate, so
// a trade decline she never asked for is rewritten before anyone reviews it, and
// the same decline stands untouched for a customer who did ask for terms.
describe('draftReply sends a volunteered trade decline back for a rewrite', () => {
  const decline = { bodyText: 'We are focused on individual retail orders and are not offering wholesale or trade terms at the moment. You are welcome to place individual orders through https://activepaw.co.uk.', confidence: 98, quotesPriceOrOrder: false };
  const helpful = { bodyText: 'Yes, you can order as many as you need through https://activepaw.co.uk. The delivery cost depends on your destination and what is in the basket, and the exact total is shown at checkout before payment. Which product do you have in mind?', confidence: 90, quotesPriceOrOrder: false };

  it('rewrites it when the customer only mentioned a quantity', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const ask = 'I have 5 customers who need this product for an event in two weeks. Is it available?';
    const d = await draftReply(sequenceLlm([decline, helpful]), store, CFG, { ...base, subject: '', conversation: `Customer: ${ask}`, latestMessage: ask });
    expect(d?.bodyText).not.toMatch(/wholesale|trade terms/i);
    expect(d?.bodyText).toContain('shown at checkout');
  });

  it('leaves it alone when the customer asked for wholesale terms', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const ask = 'Can I buy 500 units wholesale?';
    const d = await draftReply(sequenceLlm([decline, helpful]), store, CFG, { ...base, subject: 'Bulk', conversation: `Customer: ${ask}`, latestMessage: ask });
    expect(d?.bodyText).toMatch(/not offering wholesale/i);
  });
});

// Same thread, after the first fix went live: the real model welcomed the five
// but left out where the delivery cost appears. On a buying lane the gate sends
// that back; on a service lane a quantity in the text asks nothing of the reply.
describe('draftReply asks a buying-lane reply to a buyer of several for the basket delivery sentence', () => {
  const noDelivery = { bodyText: 'Which product do you mean? The product page shows its current availability, and you are welcome to order any quantity the website allows through https://activepaw.co.uk.', confidence: 99, quotesPriceOrOrder: false };
  // The added sentence is the corrected one (measured 2026-09-21: one flat delivery
  // rate per order, the same for 1 unit as for 5), never "the number of items".
  const withDelivery = { bodyText: 'Which product do you mean? You are welcome to order any quantity through https://activepaw.co.uk. The delivery cost depends on your destination and what is in the basket, and the exact total is shown at checkout before payment.', confidence: 95, quotesPriceOrOrder: false };
  const ask = 'I have 5 customers who need this product for an event in two weeks. Is it available?';

  it('rewrites it on the lead lane', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const d = await draftReply(sequenceLlm([noDelivery, withDelivery]), store, CFG, { agent: { ...stubAgent, category: 'lead' }, grounding: GROUNDING, subject: '', conversation: `Customer: ${ask}`, latestMessage: ask });
    expect(d?.bodyText).toContain('shown at checkout');
  });

  it('rewrites it on the wholesale lane, where the Sofia thread is filed', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const d = await draftReply(sequenceLlm([noDelivery, withDelivery]), store, CFG, { agent: { ...stubAgent, category: 'wholesale-b2b' }, grounding: GROUNDING, subject: '', conversation: `Customer: ${ask}`, latestMessage: ask });
    expect(d?.bodyText).toContain('shown at checkout');
  });

  it('leaves a service-lane reply alone even when the text holds a quantity', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const status = 'I placed 2 orders last week, where are they?';
    const d = await draftReply(sequenceLlm([noDelivery, withDelivery]), store, CFG, { agent: { ...stubAgent, category: 'order-status' }, grounding: GROUNDING, subject: '', conversation: `Customer: ${status}`, latestMessage: status });
    expect(d?.bodyText).not.toContain('shown at checkout');
  });
});

describe('paragraphize (design 2026-11-14, 7.4)', () => {
  it('puts the opener on its own and splits a long block into runs of two', () => {
    expect(paragraphize('Thank you for your enquiry! Yes, we ship to Ireland. Delivery cost is shown at checkout. Orders are normally processed within 24 hours. Returns are 14 days.'))
      .toBe('Thank you for your enquiry!\n\nYes, we ship to Ireland. Delivery cost is shown at checkout.\n\nOrders are normally processed within 24 hours. Returns are 14 days.');
  });
  it('keeps three sentences together', () => {
    const b = 'Yes, we ship to Ireland. Delivery cost is shown at checkout. Returns are 14 days.';
    expect(paragraphize(b)).toBe(b);
  });
  it('lets the last run hold three', () => {
    expect(paragraphize('One here. Two here. Three here. Four here. Five here.')).toBe('One here. Two here.\n\nThree here. Four here. Five here.');
  });
  it('never splits inside e.g., Mr, a decimal, a URL or an email', () => {
    const b = 'See https://activepaw.co.uk/products/a.b?x=1 for details. Price is 4.99 e.g. for one. Email contact@activepaw.co.uk. Mr. Smith agreed.';
    expect(paragraphize(b).split('\n\n')).toEqual(['See https://activepaw.co.uk/products/a.b?x=1 for details. Price is 4.99 e.g. for one.', 'Email contact@activepaw.co.uk. Mr. Smith agreed.']);
    expect(paragraphize('It is No. 5 in the range. Dr. Lee agreed. It costs approx. 3 pounds. It ships soon.').split('\n\n'))
      .toEqual(['It is No. 5 in the range. Dr. Lee agreed.', 'It costs approx. 3 pounds. It ships soon.']);
  });
  it('leaves list lines as written', () => {
    const b = 'Here are the options:\n- Small. Fits cats.\n- Large. Fits dogs. Very sturdy. Washable.';
    expect(paragraphize(b)).toBe(b);
  });
  it('is idempotent', () => {
    const b = 'Thank you for your enquiry! Yes, we ship to Ireland. Delivery cost is shown at checkout. Orders are normally processed within 24 hours. Returns are 14 days.\n\nOne. Two. Three. Four. Five. Six.';
    expect(paragraphize(paragraphize(b))).toBe(paragraphize(b));
  });
});

describe('draftReply finishing order (design 2026-11-14, 7.5)', () => {
  it('one greeting, one thank-you, and paragraphs of at most three sentences', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const body = 'Thank you for your enquiry! Thank you for asking about our bowls. Yes, we ship to Ireland. Delivery cost is shown at checkout. Orders are normally processed within 24 hours. Returns are accepted within 14 days.';
    const d = await draftReply(fakeLlm({ bodyText: body, confidence: 90, quotesPriceOrOrder: false }), store, CFG, { ...base, subject: 's', conversation: 'Do you ship to Ireland?', latestMessage: 'Do you ship to Ireland?', customerName: 'Jane' });
    const text = d!.bodyText;
    expect(text.startsWith('Hi Jane,\n\nThank you for your enquiry!\n\n')).toBe(true);
    expect(text.match(/thank you/gi)).toHaveLength(1);
    for (const para of text.split('\n\n').slice(1)) {
      expect(para.split(/(?<=[.!?])\s+(?=[A-Z])/).length).toBeLessThanOrEqual(3);
    }
  });
});

describe('draftReply salutation', () => {
  it('opens with the customer first name from the contact record', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const llm = fakeLlm({ bodyText: 'Yes, we ship to Ireland in 5-7 days.', confidence: 92, quotesPriceOrOrder: false });
    const d = await draftReply(llm, store, CFG, { ...base, subject: 'Shipping', conversation: 'Do you ship to Ireland?', customerName: 'Jane Smith' });
    expect(d?.bodyText.startsWith('Hi Jane,\n\n')).toBe(true);
    expect(d?.bodyText).toContain('Ireland');
  });

  it('falls back to "Hi there," when there is no usable name', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const llm = fakeLlm({ bodyText: 'Yes, we can help.', confidence: 80, quotesPriceOrOrder: false });
    const d = await draftReply(llm, store, CFG, { ...base, subject: 's', conversation: 'b', customerName: null });
    expect(d?.bodyText.startsWith('Hi there,\n\n')).toBe(true);
  });

  it('rejects role-inbox / non-name display names and uses the fallback', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const llm = fakeLlm({ bodyText: 'Thanks for getting in touch.', confidence: 80, quotesPriceOrOrder: false });
    for (const junk of ['info', 'sales@shop.com', '   ', '123']) {
      const d = await draftReply(llm, store, CFG, { ...base, subject: 's', conversation: 'b', customerName: junk });
      expect(d?.bodyText.startsWith('Hi there,')).toBe(true);
    }
  });

  it('title-cases a shouty display name (JANE -> Jane)', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const llm = fakeLlm({ bodyText: 'Happy to help.', confidence: 80, quotesPriceOrOrder: false });
    const d = await draftReply(llm, store, CFG, { ...base, subject: 's', conversation: 'b', customerName: 'JANE' });
    expect(d?.bodyText.startsWith('Hi Jane,')).toBe(true);
  });

  it('strips an inline greeting the model added anyway (no double salutation)', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const llm = fakeLlm({ bodyText: 'Hi Jane, thanks for your message - yes we can help.', confidence: 88, quotesPriceOrOrder: false });
    const d = await draftReply(llm, store, CFG, { ...base, subject: 's', conversation: 'b', customerName: 'Jane' });
    expect(d?.bodyText.startsWith('Hi Jane,\n\nthanks for your message')).toBe(true);
    expect(d?.bodyText).not.toMatch(/Hi Jane,[\s\S]*Hi Jane,/); // exactly one salutation
  });

  it('strips an own-line greeting too', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const llm = fakeLlm({ bodyText: 'Hello there,\n\nYes, we are open and shipping.', confidence: 85, quotesPriceOrOrder: false });
    const d = await draftReply(llm, store, CFG, { ...base, subject: 's', conversation: 'b', customerName: 'Bob' });
    expect(d?.bodyText.startsWith('Hi Bob,\n\nYes, we are open')).toBe(true);
  });

  it('instructs the model not to add its own greeting', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    const sink: { system?: string } = {};
    const llm = capturingLlm({ bodyText: 'Yes.', confidence: 80, quotesPriceOrOrder: false }, sink);
    await draftReply(llm, store, CFG, { ...base, subject: 's', conversation: 'b', customerName: 'Jane' });
    expect(sink.system).toMatch(/Do NOT open with a greeting or salutation/i);
  });
});

// Rose thread (2026-09-05/06): two customer messages, no reply from us, and the
// drafter was handed only the bump as "what they are asking". Every customer
// message since our last reply is still unanswered, so all of them together are
// the latest ask; once we have replied, only what came after counts.
describe('openInboundText', () => {
  const inb = (t: string) => ({ direction: 'inbound', body_text: t }) as any;
  const outb = (t: string) => ({ direction: 'outbound', body_text: t }) as any;
  it('joins every inbound message when we have never replied', () => {
    expect(openInboundText([inb('Do they arrive as shown?'), inb('Just checking back in, can I reach you directly?')]))
      .toBe('Do they arrive as shown?\n\nJust checking back in, can I reach you directly?');
  });
  it('after a reply from us, only the messages since then are open', () => {
    expect(openInboundText([inb('Do they arrive as shown?'), outb('Yes.'), inb('Great, and to Spain?')])).toBe('Great, and to Spain?');
    expect(openInboundText([inb('a?'), outb('A.'), inb('b?'), inb('c?')])).toBe('b?\n\nc?');
  });
  // aramid llm-review 2026-09-06 (finding ab7ce5d8): the lane gate needs the
  // same "since our last reply" scope as the drafter, as a list per message.
  it('openInboundTexts is the per-message form of the same scope', () => {
    expect(openInboundTexts([inb('a?'), outb('A.'), inb('b?'), inb('c?')])).toEqual(['b?', 'c?']);
    expect(openInboundTexts([inb('a?'), inb('b?')])).toEqual(['a?', 'b?']);
    expect(openInboundTexts([inb('a?'), outb('A.')])).toEqual([]);
  });
  it('strips quoted chains and skips empty turns; empty when nothing is open', () => {
    expect(openInboundText([inb('New text\n\nOn Sat, 5 Sept 2026 Rose wrote:\n> old'), inb('   ')])).toBe('New text');
    expect(openInboundText([inb('a?'), outb('A.')])).toBe('');
  });
});
