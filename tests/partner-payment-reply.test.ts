/// <reference types="@cloudflare/vitest-plugin" />
// Owner decision 2027-01-01: an approved partner gives us their PayPal address by
// replying to their approval email. That email is sent outside the inbox, so the
// reply opens a NEW thread with no applicant record, and a code runs about 30
// days while commission clears after about 45, so it often comes once the code
// has ended. Both were treated as strangers and invited to apply.
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';
import { composeDraftForThread } from '../src/inbox/sweep';
import { THREAD_READER_MARKER, type ThreadReading } from '../src/inbox/thread-read';
import { ANSWER_CHECK_MARKER } from '../src/inbox/answer-check';
import { AFFILIATE_APPLY_URL, approvedPartner } from '../src/inbox/partnership';
import { DEFAULT_INBOX } from '../src/inbox/types';
import { ACTIVE_PAW_COLLECTION_MAP, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL } from '../src/types';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
const ENV = { ...env, OPENROUTER_API_KEY: 'k' } as any;
const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
type Partner = 'running' | 'ended' | 'revoked' | 'queued' | 'none';

const MY_PAYPAL = 'Thank you! My PayPal is sam.pays@example.com';
const reading = (over: Partial<ThreadReading> = {}): ThreadReading => ({
  senderRole: 'creator', openAsks: [], offered: '', alreadyAnswered: [], replyNeeded: true,
  supplier: null, productQuery: null, senderName: null, ...over,
});

async function run(shop: string, partner: Partner, text: string, read: ThreadReading = reading(), o: { llmDown?: boolean; weReplied?: boolean } = {}) {
  const s = new TenantStore(env.DB, shop);
  await s.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
  await s.seedConfig({ collectionMap: ACTIVE_PAW_COLLECTION_MAP, gates: { popularityFloor: 1, priceMin: 1, priceMax: 9, relevance: 'title' },
    pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: { ...DEFAULT_INBOX, affiliateMode: 'signup_page' }, target: 12 });
  if (partner === 'queued') await s.queueAffiliatePartner({ contactEmail: 'p@x.com', name: 'Sam' });
  else if (partner !== 'none') {
    const partnerId = await s.upsertAffiliatePartner({ contactEmail: 'p@x.com', name: 'Sam' });
    const vid = await s.createAffiliateVoucher({ partnerId, code: 'SAM5', pctOff: 5, commissionPct: 2, startsAt: at(-50), endsAt: at(partner === 'ended' ? -20 : 10) });
    if (partner === 'revoked') await env.DB.prepare("UPDATE affiliate_vouchers SET status = 'revoked' WHERE id = ?1").bind(vid).run();
  }
  await s.upsertContact({ email: 'p@x.com', name: 'Sam', phone: null });
  const subject = 'Re: Your Active Paw Partner trial is ready';
  const tid = await s.createThread({ contactEmail: 'p@x.com', subject, subjectNorm: 'your active paw partner trial is ready', receivedAt: '2026-12-20T10:00:00Z', initialStatus: 'new' });
  const inbound = (n: number, bodyText: string) => s.insertInboundMessageIfNew({ threadId: tid, messageId: `<m${n}@x>`, inReplyTo: null, references: [], from: 'p@x.com', to: 'sales@activepaw.co.uk', subject, bodyText, bodyHtml: null, headersJson: '{}', receivedAt: `2026-12-20T1${n}:00:00Z` });
  if (o.weReplied) {
    await inbound(0, 'Thank you for the code.');
    await s.insertOutboundMessage({ threadId: tid, messageId: '<o1@activepaw.co.uk>', from: 'sales@activepaw.co.uk', to: 'p@x.com', subject, bodyText: 'You are welcome, Sam.', bodyHtml: '', sentAt: '2026-12-20T11:00:00Z' });
  }
  await inbound(2, text);
  await s.setThreadClassification(tid, { status: 'needs_reply', primaryCategory: 'affiliate' as any, intentScore: 10, summary: 's', classifiedAt: '2026-12-20T12:05:00Z' });
  const prompts: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (!String(url).includes('openrouter')) return new Response('{}', { status: 200 });
    const messages = JSON.parse(String(init.body)).messages;
    const sys: string = messages?.[0]?.content ?? '';
    let content: unknown;
    if (sys.startsWith(THREAD_READER_MARKER)) content = read;
    else if (sys.startsWith(ANSWER_CHECK_MARKER)) content = { unanswered: [] };
    else {
      if (o.llmDown) return new Response('no', { status: 500 });
      prompts.push(JSON.stringify(messages));
      content = { customerAsks: [], bodyText: 'Thank you, we have received your PayPal address.', confidence: 90, quotesPriceOrOrder: false, commercialIntent: false };
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { cost: 0 } }), { status: 200 });
  }) as unknown as typeof fetch;
  const result = await composeDraftForThread(ENV, s, (await s.getConfig())!, (await s.getThreadWithMessages(tid))!.thread, fetchImpl, {});
  return { result, draft: await s.getPendingDraft(tid), prompt: prompts[0] ?? '', applicant: await s.getApplicantByThread(tid) };
}

describe('an approved partner who replies to the approval email', () => {
  for (const partner of ['running', 'ended'] as const) {
    it(`is answered as our partner, never invited to apply (code ${partner})`, async () => {
      const { draft, prompt, applicant } = await run(`pp-${partner}.myshopify.com`, partner, MY_PAYPAL);
      expect(draft?.model).toBe('partner-support');
      expect(draft?.body_text).not.toContain(AFFILIATE_APPLY_URL);
      expect(applicant).toBeNull();
      expect(prompt).toMatch(/PayPal fees are yours to pay/);
      expect(prompt).toMatch(/paid out monthly/);
      expect(prompt).toMatch(/do not repeat the address/i);
    });
  }
  it('is not told that an ended code is live', async () => {
    const { prompt } = await run('pp-e2.myshopify.com', 'ended', 'When do I get paid?');
    expect(prompt).toMatch(/SAM5[^.]*ended on/);
    expect(prompt).not.toMatch(/is live now/);
    expect((await run('pp-r2.myshopify.com', 'running', 'When do I get paid?')).prompt).toMatch(/is live now/);
  });
  it('is still our partner when the reader calls them a customer, if they ask about their code', async () => {
    const shopper = reading({ senderRole: 'customer' });
    expect((await run('pp-c1.myshopify.com', 'ended', 'My code stopped working. Can I have a new one?', shopper)).draft?.model).toBe('partner-support');
    expect((await run('pp-c2.myshopify.com', 'running', 'Is the dog bed machine washable?', shopper)).draft?.model).not.toBe('partner-support');
  });
  it('is told first that we have the address, even when they also ask something', async () => {
    expect((await run('pp-f.myshopify.com', 'ended', `${MY_PAYPAL}. When will you pay me?`)).prompt).toMatch(/first sentence[^.]*received their PayPal address/i);
  });
  it('is not left without a draft because the message asks nothing', async () => {
    const quiet = reading({ replyNeeded: false });
    expect((await run('pp-q1.myshopify.com', 'ended', MY_PAYPAL, quiet)).draft?.model).toBe('partner-support');
    expect((await run('pp-q2.myshopify.com', 'running', 'sam.pays@example.com', quiet, { weReplied: true })).draft?.model).toBe('partner-support');
    // A plain thank-you still gets none.
    expect((await run('pp-q3.myshopify.com', 'running', 'Thank you so much!', quiet, { weReplied: true })).draft).toBeNull();
  });
  it('gets a true short note when the model is unavailable', async () => {
    const { draft } = await run('pp-d.myshopify.com', 'ended', MY_PAYPAL, reading(), { llmDown: true });
    expect(draft?.model).toBe('partner-support');
    expect(draft?.body_text).toMatch(/we have received it/i);
    expect(draft?.body_text).not.toMatch(/all set up|ready for your audience/i);
  });
});

// Review of pull request 49: this runs for every partnership email, strangers
// included, so it must not total up the shop's whole partner ledger.
describe('looking up an approved partner', () => {
  it('reads only their own codes, newest first, a running one before an ended one', async () => {
    const s = new TenantStore(env.DB, 'pp-l.myshopify.com');
    const code = async (email: string, c: string, ends: number) => s.createAffiliateVoucher({
      partnerId: await s.upsertAffiliatePartner({ contactEmail: email, name: null }), code: c, pctOff: 5, commissionPct: 2, startsAt: at(-90), endsAt: at(ends) });
    await code('p@x.com', 'OLD', -60); await code('p@x.com', 'NOW', 10); await code('other@x.com', 'OTHER', 10); await code('gone@x.com', 'GONE', -5);
    s.listAffiliateVouchers = async () => { throw new Error('the whole ledger was read'); };
    expect(await approvedPartner(s, ' P@X.com ')).toMatchObject({ running: true, voucher: { code: 'NOW', commission_pct: 2 } });
    expect(await approvedPartner(s, 'gone@x.com')).toMatchObject({ running: false, voucher: { code: 'GONE' } });
    expect(await approvedPartner(s, 'stranger@x.com')).toBeNull();
    expect(await approvedPartner(new TenantStore(env.DB, 'another.myshopify.com'), 'p@x.com')).toBeNull();
  });
});

describe('everyone else is handled as before', () => {
  it('a stranger, a revoked partner and someone still in the queue are not treated as approved', async () => {
    for (const partner of ['none', 'revoked', 'queued'] as const) {
      expect((await run(`pp-x-${partner}.myshopify.com`, partner, 'I would love to promote you. Do you pay by PayPal?')).draft?.model, partner).not.toBe('partner-support');
    }
  });
  it('a partner whose code ended and who now pitches a service gets the service answer', async () => {
    const { draft } = await run('pp-s.myshopify.com', 'ended', 'I can redesign your store and grow your sales.', reading({ senderRole: 'marketer', offered: 'store redesign' }));
    expect(draft?.model).toBe('partnership-screen');
  });
});
