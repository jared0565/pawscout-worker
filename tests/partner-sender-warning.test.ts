/// <reference types="@cloudflare/vitest-plugin" />
// Audit 2027-01-01: a partner is recognised by email address alone. A contact-form
// post carries whatever address was typed, and a direct email may arrive with no
// DMARC result, so a stranger could hand over their own PayPal address in a
// partner's name and the owner saw an ordinary partner draft. The partner still
// gets a draft (some do write through the form); the owner is now told.
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';
import { ingestParsed } from '../src/inbox/ingest';
import { composeDraftForThread } from '../src/inbox/sweep';
import { THREAD_READER_MARKER } from '../src/inbox/thread-read';
import { ANSWER_CHECK_MARKER } from '../src/inbox/answer-check';
import { DEFAULT_INBOX, type ParsedEmail } from '../src/inbox/types';
import { ACTIVE_PAW_COLLECTION_MAP, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL } from '../src/types';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
const ENV = { ...env, OPENROUTER_API_KEY: 'k', RESEND_API_KEY: 'r' } as any;
const HOLD = 'sender_not_proven';
const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const PASS = { 'authentication-results': 'mx.example; dmarc=pass header.from=x.com' };

const mail = (n: number, text: string, over: Partial<ParsedEmail> = {}): ParsedEmail => ({
  messageId: `<m${n}@x>`, inReplyTo: null, references: [], from: { email: 'p@x.com', name: 'Sam' }, to: ['sales@activepaw.co.uk'],
  subject: 'Re: Your Active Paw Partner trial is ready', date: `2027-01-01T1${n}:00:00Z`, text, html: null, headers: {}, attachments: [], ...over,
});
const form = (n: number, text: string) => mail(n, `Name: Sam\nEmail: p@x.com\nMessage: ${text}`, {
  from: { email: 'no-reply@shopifyemail.com', name: 'Active Paw' }, subject: 'New customer message', headers: { ...PASS, 'reply-to': '"Sam" <p@x.com>' },
});

async function setUp(shop: string) {
  const s = new TenantStore(env.DB, shop);
  await s.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
  await s.seedConfig({ collectionMap: ACTIVE_PAW_COLLECTION_MAP, gates: { popularityFloor: 1, priceMin: 1, priceMax: 9, relevance: 'title' },
    pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12 });
  await s.saveInbox({ ...DEFAULT_INBOX, affiliateMode: 'signup_page', alertEmail: 'owner@example.com' });
  const partnerId = await s.upsertAffiliatePartner({ contactEmail: 'p@x.com', name: 'Sam' });
  await s.createAffiliateVoucher({ partnerId, code: 'SAM5', pctOff: 5, commissionPct: 2, startsAt: at(-50), endsAt: at(-20) });
  return s;
}

async function draftFor(s: TenantStore, threadId: string) {
  await s.setThreadClassification(threadId, { status: 'needs_reply', primaryCategory: 'affiliate' as any, intentScore: 10, summary: 's', classifiedAt: '2027-01-01T19:00:00Z' });
  const alerts: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (!String(url).includes('openrouter')) { alerts.push(JSON.parse(String(init.body)).text); return new Response('{"id":"e"}', { status: 200 }); }
    const sys: string = JSON.parse(String(init.body)).messages?.[0]?.content ?? '';
    const content = sys.startsWith(THREAD_READER_MARKER)
      ? { senderRole: 'creator', openAsks: [], offered: '', alreadyAnswered: [], replyNeeded: true, supplier: null, productQuery: null, senderName: null }
      : sys.startsWith(ANSWER_CHECK_MARKER) ? { unanswered: [] }
      : { customerAsks: [], bodyText: 'Thank you, we have received your PayPal address.', confidence: 90, quotesPriceOrOrder: false, commercialIntent: false };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { cost: 0 } }), { status: 200 });
  }) as unknown as typeof fetch;
  await composeDraftForThread(ENV, s, (await s.getConfig())!, (await s.getThreadWithMessages(threadId))!.thread, fetchImpl, {});
  const draft = await s.getPendingDraft(threadId);
  return { model: draft?.model, holds: JSON.parse(draft?.hold_reasons ?? '[]') as string[], alert: alerts.join('\n') };
}

describe('a partner message whose sender is not proven', () => {
  it('is marked, and the owner told, when it came through the contact form', async () => {
    const s = await setUp('psw-form.myshopify.com');
    const { threadId } = await ingestParsed(s, form(0, 'My PayPal is stranger@example.net'));
    const r = await draftFor(s, threadId);
    expect(r.model).toBe('partner-support');
    expect(r.holds).toContain(HOLD);
    expect(r.alert).toMatch(/could not confirm/i);
    expect(r.alert).toMatch(/PayPal/);
    expect(r.alert).not.toMatch(/^An approved partner replied/);
  });
  it('is marked when a direct email carries no DMARC result', async () => {
    const s = await setUp('psw-none.myshopify.com');
    const { threadId } = await ingestParsed(s, mail(0, 'My PayPal is stranger@example.net'));
    expect((await draftFor(s, threadId)).holds).toContain(HOLD);
  });
  it('stays marked when a proven email follows it before we have answered', async () => {
    const s = await setUp('psw-both.myshopify.com');
    const { threadId } = await ingestParsed(s, mail(0, 'My PayPal is stranger@example.net'));
    const second = await ingestParsed(s, mail(1, 'When will I be paid?', { headers: PASS, inReplyTo: '<m0@x>', references: ['<m0@x>'] }));
    expect(second.threadId).toBe(threadId);
    expect((await draftFor(s, threadId)).holds).toContain(HOLD);
  });
  it('is not marked when the email passed DMARC', async () => {
    const s = await setUp('psw-pass.myshopify.com');
    const { threadId } = await ingestParsed(s, mail(0, 'My PayPal is sam.pays@example.com', { headers: PASS }));
    const r = await draftFor(s, threadId);
    expect(r.model).toBe('partner-support');
    expect(r.holds).not.toContain(HOLD);
    expect(r.alert).toMatch(/An approved partner replied/);
  });
});
