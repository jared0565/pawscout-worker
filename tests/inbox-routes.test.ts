/// <reference types="@cloudflare/vitest-plugin" />
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { SignJWT } from 'jose';
import { TenantStore } from '../src/tenant-store';
import { listInboxThreads, getInboxThread, setInboxStatus, setInboxLabels, regenerateDraft, applyDraftTemplate, unblockSender, unblockSenderByEmail, listBlockedSenders, DRAFT_TEMPLATES } from '../src/inbox/routes';
import { AFFILIATE_APPLY_URL, buildSignupInvite, buildSecondTouch, maybePartnershipDraft, buildCollaborationDecline, buildServiceProveFirst } from '../src/inbox/partnership';
import type { ThreadReading } from '../src/inbox/thread-read';
import { countWords } from '../src/inbox/draft-quality';
import { DEFAULT_INBOX, parseDraftMeta } from '../src/inbox/types';
import { ACTIVE_PAW_COLLECTION_MAP, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL, type Env } from '../src/types';
import { app } from '../src/index';
import { sendReply } from '../src/inbox/send';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
const SHOP = 'a.myshopify.com';

// Seed a tenant WITH config (regenerate calls getConfig + the drafting chain).
async function seedWithConfig(inboxOver: Record<string, unknown> = {}) {
  const s = new TenantStore(env.DB, SHOP);
  await s.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
  const inbox = { ...DEFAULT_INBOX, ...inboxOver };
  await s.seedConfig({
    collectionMap: ACTIVE_PAW_COLLECTION_MAP, gates: { popularityFloor: 1, priceMin: 1, priceMax: 9, relevance: 'title' },
    pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox, target: 12
  });
  await s.saveInbox(inbox); // seedConfig does not persist the inbox column
  const tid = await seed();
  await s.setThreadStatus(tid, 'needs_reply');
  return { s, tid };
}
// LLM (and any other) fetch mock; records URLs so a test can assert no email was sent.
function llmFetch(body: unknown, urls?: string[]): typeof fetch {
  return (async (url: RequestInfo | URL, _init?: RequestInit) => {
    if (urls) urls.push(String(url));
    if (String(url).includes('openrouter') || String(url).includes('openai')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(body) } }], usage: { cost: 0.0001 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: 'em_1' }), { status: 200 });
  }) as unknown as typeof fetch;
}
const REGEN_ENV = () => ({ ...env, OPENROUTER_API_KEY: 'k', RESEND_API_KEY: 'rk' } as unknown as Env);

async function seed() {
  const s = new TenantStore(env.DB, SHOP);
  await s.upsertContact({ email: 'jane@x.com', name: 'Jane', phone: null });
  const tid = await s.createThread({ contactEmail: 'jane@x.com', subject: 'Hi', subjectNorm: 'hi', receivedAt: '2026-06-18T10:00:00Z', initialStatus: 'new' });
  await s.insertInboundMessageIfNew({ threadId: tid, messageId: '<m@x>', inReplyTo: null, references: [], from: 'jane@x.com', to: 'support@activepaw.co.uk', subject: 'Hi', bodyText: 'hello', bodyHtml: null, headersJson: '{}', receivedAt: '2026-06-18T10:00:00Z' });
  return tid;
}

/** Send the thread's pending draft through the real send path, with Resend
 *  faked as accepting (or refusing) it. Returns the From it was sent with. */
async function sendPending(s: TenantStore, tid: string, accept = true): Promise<{ ok: boolean; from: string | null }> {
  const cfg = (await s.getConfig())!;
  const draft = (await s.getPendingDraft(tid))!;
  const thread = (await s.getThreadWithMessages(tid))!.thread;
  let from: string | null = null;
  const fetchImpl = (async (_u: unknown, init: RequestInit) => {
    from = JSON.parse(init.body as string).from;
    return accept ? new Response(JSON.stringify({ id: 'em_t' }), { status: 200 }) : new Response('down', { status: 500 });
  }) as unknown as typeof fetch;
  const r = await sendReply({ ...env, RESEND_API_KEY: 'rk' } as never, s, cfg, thread, draft, undefined, fetchImpl);
  return { ok: r.ok, from };
}

describe('inbox routes', () => {
  it('lists threads with contact + label summary', async () => {
    const tid = await seed();
    const r = await listInboxThreads(env.DB, SHOP, null);
    expect(r.ok).toBe(true);
    expect(r.threads[0].id).toBe(tid);
    expect(r.threads[0].contactEmail).toBe('jane@x.com');
  });
  // 2026-07-05 stale-badge fix: EVERY list response carries the fresh Open-queue
  // size so the rail badge re-syncs on each Inbox fetch, whatever the filter.
  it('every list response carries openCount (the Open-queue size)', async () => {
    const s = new TenantStore(env.DB, SHOP);
    await seed();
    const r = await listInboxThreads(env.DB, SHOP, null);
    expect(r.openCount).toBe(1); // the seeded open thread
    const tid2 = await s.createThread({ contactEmail: 'jane@x.com', subject: 'Closed one', subjectNorm: 'closed one', receivedAt: '2026-06-18T10:00:00Z', initialStatus: 'new' });
    await s.setThreadStatus(tid2, 'closed');
    const r2 = await listInboxThreads(env.DB, SHOP, 'closed'); // non-open filter still reports the OPEN count
    expect(r2.openCount).toBe(1);
  });
  // Phase 3: the list carries the contact's display name + a real hasDraft flag.
  it('lists threads with contactName and hasDraft', async () => {
    const s = new TenantStore(env.DB, SHOP);
    const tid = await seed();
    let r = await listInboxThreads(env.DB, SHOP, null);
    expect(r.threads[0].contactName).toBe('Jane');
    expect(r.threads[0].hasDraft).toBe(false);
    await s.insertDraft({ threadId: tid, bodyText: 'Hi', bodyHtml: '<p>Hi</p>', confidence: 90, quotesPriceOrder: false, holdReasons: [], model: 'm', status: 'pending' });
    r = await listInboxThreads(env.DB, SHOP, null);
    expect(r.threads[0].hasDraft).toBe(true);
    // A sent draft is no longer "ready" - the flag must clear.
    const draft = await s.getPendingDraft(tid);
    await s.setDraftStatus(draft!.id, 'sent', { sentAt: new Date().toISOString() });
    r = await listInboxThreads(env.DB, SHOP, null);
    expect(r.threads[0].hasDraft).toBe(false);
  });
  it('returns the contact row with the thread (context-rail name)', async () => {
    const tid = await seed();
    const r = await getInboxThread(env.DB, SHOP, tid);
    expect(r.ok).toBe(true);
    expect(r.contact?.name).toBe('Jane');
    expect(r.contact?.email).toBe('jane@x.com');
  });
  it('reads a thread with its messages', async () => {
    const tid = await seed();
    const r = await getInboxThread(env.DB, SHOP, tid);
    expect(r.ok).toBe(true);
    expect(r.messages![0].body_text).toBe('hello');
  });
  // Design 2026-11-19, 1b: 56 stored formatted-only messages showed "(no body)".
  it('shows the text of a stored formatted-only message without changing the row', async () => {
    const tid = await seed();
    const store = new TenantStore(env.DB, SHOP);
    await store.insertInboundMessageIfNew({ threadId: tid, messageId: '<html-only@x>', inReplyTo: null, references: [], from: 'jane@x.com', to: 'support@activepaw.co.uk', subject: 'Stock', bodyText: '', bodyHtml: '<p>Do you have this in stock?</p>', headersJson: '{}', receivedAt: '2026-06-24T10:00:00Z' });
    const r = await getInboxThread(env.DB, SHOP, tid);
    const shown = r.messages!.find((m) => m.message_id === '<html-only@x>');
    expect(shown?.body_text).toBe('Do you have this in stock?');
    const stored = (await store.getThreadWithMessages(tid))!.messages.find((m) => m.message_id === '<html-only@x>');
    expect(stored?.body_text).toBe('');
  });
  // Design 2026-11-14 (inbox attachments), 5.5: the thread view carries its
  // files, with a signed link for the stored ones only.
  it("getInboxThread lists the thread's files with a signed url for stored ones only", async () => {
    const tid = await seed();
    const store = new TenantStore(env.DB, SHOP);
    const msgId = (await store.getThreadWithMessages(tid))!.messages[0].id;
    const kept = crypto.randomUUID();
    const refused = crypto.randomUUID();
    await store.insertAttachment({ id: kept, thread_id: tid, message_id: msgId, filename: 'cat.pdf', content_type: 'application/pdf', size_bytes: 10, status: 'stored', r2_key: `inbox/${SHOP}/${tid}/${kept}` });
    await store.insertAttachment({ id: refused, thread_id: tid, message_id: msgId, filename: 'p.xlsm', content_type: 'application/octet-stream', size_bytes: 10, status: 'skipped_type', r2_key: null });
    const r = await getInboxThread(env.DB, SHOP, tid, { secret: 's3cret', baseUrl: 'https://x' });
    const files = r.attachments!;
    expect(files.map((f) => [f.filename, f.status, f.messageId, f.sizeBytes])).toEqual([['cat.pdf', 'stored', msgId, 10], ['p.xlsm', 'skipped_type', msgId, 10]]);
    expect(files[0].url).toMatch(new RegExp(`^https://x/inbox-file/${kept}\\?shop=a\\.myshopify\\.com&exp=\\d+&sig=[0-9a-f]{64}$`));
    expect(files[1].url).toBeNull();
    // Without signing options (no secret) nothing is linked.
    expect((await getInboxThread(env.DB, SHOP, tid)).attachments!.every((f) => f.url === null)).toBe(true);
  });
  it('sets status and labels with validation', async () => {
    const tid = await seed();
    expect((await setInboxStatus(env.DB, SHOP, tid, 'closed')).ok).toBe(true);
    expect((await setInboxStatus(env.DB, SHOP, tid, 'bogus')).ok).toBe(false);
    expect((await setInboxLabels(env.DB, SHOP, tid, ['lead'])).ok).toBe(true);
    expect((await setInboxLabels(env.DB, SHOP, tid, ['nope'])).ok).toBe(false);
    const got = await new TenantStore(env.DB, SHOP).getThreadWithMessages(tid);
    expect(got?.thread.status).toBe('closed');
    expect(got?.labels).toEqual(['lead']);
  });
  it('404s an unknown thread', async () => {
    const r = await getInboxThread(env.DB, SHOP, 'no-such-id');
    expect(r.ok).toBe(false);
  });
  // Email engagement (2026-07-12): the thread payload carries this thread's
  // delivery/open/click events (send-time thread_id tag), newest first and
  // thread-scoped - the context rail's Email engagement block reads them.
  it('returns the thread email events newest-first, scoped to the thread', async () => {
    const s = new TenantStore(env.DB, SHOP);
    const tid = await seed();
    const ev = (svixId: string, threadId: string, eventType: string, occurredAt: string, link: string | null = null) =>
      s.insertEmailEvent({ svixId, resendId: 're_1', email: 'jane@x.com', eventType, kind: 'reply', campaignId: null, threadId, link, occurredAt }, occurredAt);
    await ev('sv1', tid, 'delivered', '2026-07-12T08:00:00Z');
    await ev('sv2', tid, 'opened', '2026-07-12T09:00:00Z');
    await ev('sv3', tid, 'clicked', '2026-07-12T09:05:00Z', 'https://activepaw.co.uk/products/x');
    await ev('sv4', 'other-thread', 'delivered', '2026-07-12T10:00:00Z');
    const r = await getInboxThread(env.DB, SHOP, tid);
    expect(r.ok).toBe(true);
    expect(r.events!.map((e: { eventType: string }) => e.eventType)).toEqual(['clicked', 'opened', 'delivered']);
    expect(r.events![0].link).toBe('https://activepaw.co.uk/products/x');
    expect(r.events![0].occurredAt).toBe('2026-07-12T09:05:00Z');
  });
  // 2026-07-04 stale-draft fix: dismissing a thread retires its pending draft.
  // Phase 2 removed the standalone draft-Discard button, so without this the
  // draft would stay 'pending' forever and inflate the rail badge.
  it('dismissing a thread (closed/spam/converted) also discards its pending draft', async () => {
    const s = new TenantStore(env.DB, SHOP);
    for (const dismissal of ['closed', 'spam', 'converted'] as const) {
      const tid = await seed();
      const did = await s.insertDraft({ threadId: tid, bodyText: 'Hi', bodyHtml: '<p>Hi</p>', confidence: 90, quotesPriceOrder: false, holdReasons: [], model: 'm', status: 'pending' });
      expect((await setInboxStatus(env.DB, SHOP, tid, dismissal)).ok).toBe(true);
      expect(await s.getPendingDraft(tid)).toBeNull();
      // retired as discarded (audit trail kept), never deleted
      expect((await s.getDraft(did))?.status).toBe('discarded');
    }
  });
  it('a non-dismissal status change leaves the pending draft alone', async () => {
    const s = new TenantStore(env.DB, SHOP);
    const tid = await seed();
    await s.insertDraft({ threadId: tid, bodyText: 'Hi', bodyHtml: '<p>Hi</p>', confidence: 90, quotesPriceOrder: false, holdReasons: [], model: 'm', status: 'pending' });
    expect((await setInboxStatus(env.DB, SHOP, tid, 'needs_reply')).ok).toBe(true);
    expect((await setInboxStatus(env.DB, SHOP, tid, 'awaiting_customer')).ok).toBe(true);
    expect(await s.getPendingDraft(tid)).not.toBeNull();
  });
  it('returns the pending draft with the thread', async () => {
    const s = new TenantStore(env.DB, SHOP); const tid = await seed();
    await s.insertDraft({ threadId: tid, bodyText: 'Hi', bodyHtml: '<p>Hi</p>', confidence: 90, quotesPriceOrder: false, holdReasons: [], model: 'm', status: 'pending' });
    const r = await getInboxThread(env.DB, SHOP, tid);
    expect(r.ok).toBe(true); expect(r.draft?.body_text).toBe('Hi');
  });
});

describe('regenerateDraft', () => {
  it('discards the old draft, inserts a fresh one, and keeps the thread OPEN', async () => {
    const { s, tid } = await seedWithConfig();
    const did = await s.insertDraft({ threadId: tid, bodyText: 'OLD draft', bodyHtml: '<p>OLD draft</p>', confidence: 80, quotesPriceOrder: false, holdReasons: [], model: 'm', status: 'pending' });
    const r = await regenerateDraft(env.DB, REGEN_ENV(), SHOP, did, llmFetch({ bodyText: 'FRESH draft body', confidence: 88, quotesPriceOrOrder: false }));
    expect(r.ok).toBe(true);
    expect((r as { draft?: { body_text?: string } }).draft?.body_text).toContain('FRESH draft body');
    expect((await s.getDraft(did))?.status).toBe('discarded');                          // old one retired
    expect((await s.getThreadWithMessages(tid))?.thread.status).not.toBe('closed');     // NEVER closes (the discard trap)
  });

  it('NEVER auto-sends, even with autosend on + high confidence', async () => {
    const { s, tid } = await seedWithConfig({ autosend: true, autoConfidenceThreshold: 0 });
    const did = await s.insertDraft({ threadId: tid, bodyText: 'OLD', bodyHtml: '<p>OLD</p>', confidence: 80, quotesPriceOrder: false, holdReasons: [], model: 'm', status: 'pending' });
    const urls: string[] = [];
    const r = await regenerateDraft(env.DB, REGEN_ENV(), SHOP, did, llmFetch({ bodyText: 'auto would send this', confidence: 99, quotesPriceOrOrder: false }, urls));
    expect(r.ok).toBe(true);
    expect(urls.some((u) => u.includes('resend'))).toBe(false);                          // no email left the building
    expect((await s.getThreadWithMessages(tid))?.thread.status).not.toBe('awaiting_customer'); // sendReply would set this
  });

  it('leaves the current draft intact when the LLM fails (no data loss)', async () => {
    const { s, tid } = await seedWithConfig();
    const did = await s.insertDraft({ threadId: tid, bodyText: 'KEEP ME', bodyHtml: '<p>KEEP ME</p>', confidence: 80, quotesPriceOrder: false, holdReasons: [], model: 'm', status: 'pending' });
    const r = await regenerateDraft(env.DB, REGEN_ENV(), SHOP, did, llmFetch({ bodyText: '', confidence: 0, quotesPriceOrOrder: false })); // empty body → draftReply null
    expect(r.ok).toBe(false);
    expect((await s.getDraft(did))?.status).toBe('pending');                             // original untouched
    expect((await s.getPendingDraft(tid))?.body_text).toBe('KEEP ME');
  });

  it('rejects a non-pending draft', async () => {
    const { s, tid } = await seedWithConfig();
    const did = await s.insertDraft({ threadId: tid, bodyText: 'x', bodyHtml: '<p>x</p>', confidence: 80, quotesPriceOrder: false, holdReasons: [], model: 'm', status: 'pending' });
    await s.setDraftStatus(did, 'discarded');
    const r = await regenerateDraft(env.DB, REGEN_ENV(), SHOP, did, llmFetch({ bodyText: 'x', confidence: 80, quotesPriceOrOrder: false }));
    expect(r.ok).toBe(false);
  });

  // 2026-12-31: the first live use after pull request 44. The stage is written when
  // the first reply is DRAFTED, so Regenerate on a first reply nobody had sent was
  // read as a follow-up: a sender we had never written to got "Thanks for coming
  // back to us", and "Would 3% be fair?" went unanswered.
  it('a first reply that was never sent is regenerated as a first reply, with the rate answered', async () => {
    const { s, tid } = await seedWithConfig({ affiliateMode: 'signup_page' });
    await s.insertInboundMessageIfNew({
      threadId: tid, messageId: '<rate@x>', inReplyTo: null, references: [], from: 'jane@x.com', to: 'support@activepaw.co.uk', subject: 'Re: Hi',
      bodyText: 'If I can bring 15-20 orders before Dec 30.\nWould 3% be fair?', bodyHtml: null, headersJson: '{}', receivedAt: '2026-06-19T10:00:00Z'
    });
    await s.upsertApplicant({ threadId: tid, contactEmail: 'jane@x.com', stage: 'passed_to_form' });
    let id = await s.insertDraft({ threadId: tid, bodyText: 'old long invite', bodyHtml: '<p>x</p>', confidence: null, quotesPriceOrder: false, holdReasons: [], model: 'partnership-screen', status: 'pending' });
    for (const press of ['first', 'second']) {
      const r = await regenerateDraft(env.DB, REGEN_ENV(), SHOP, id, llmFetch({ bodyText: 'unused', confidence: 80, quotesPriceOrOrder: false }));
      expect(r.ok, press).toBe(true);
      const d = (await s.getPendingDraft(tid))!;
      expect(d.body_text, press).toMatch(/On the rate you suggested/);
      expect(d.body_text, press).toMatch(/2% of the goods value/);
      expect(d.body_text, press).not.toMatch(/coming back to us|nothing has changed/i);
      expect(d.hold_reasons, press).not.toContain('repeat_touch');
      id = d.id;
    }
    expect((await s.getApplicantByThread(tid))!.stage).toBe('passed_to_form');
  });

  // 2026-07-06 Ishola fix: Regenerate must route like the sweep - partnership
  // funnel first. A commission-for-volume pitch on an 'other' thread used to
  // re-run only the category agent, reproducing the same decline template on
  // every click; now it reaches the qualifying questions.
  it('routes a volume pitch through the partnership funnel: regenerate yields the qualifying questions', async () => {
    const { s, tid } = await seedWithConfig();
    await s.insertInboundMessageIfNew({
      threadId: tid, messageId: '<pitch@x>', inReplyTo: null, references: [],
      from: 'jane@x.com', to: 'support@activepaw.co.uk', subject: 'Re: Hi',
      bodyText: 'If I could help your business generate 20 additional orders within the next week, would you be open to a performance-based partnership where my compensation is just 3% of the additional revenue generated?',
      bodyHtml: null, headersJson: '{}', receivedAt: '2026-06-19T10:00:00Z'
    });
    const did = await s.insertDraft({ threadId: tid, bodyText: 'Thank you so much for the kind offer... (old decline)', bodyHtml: '<p>old</p>', confidence: 95, quotesPriceOrder: false, holdReasons: [], model: 'm', status: 'pending' });
    const urls: string[] = [];
    const r = await regenerateDraft(env.DB, REGEN_ENV(), SHOP, did, llmFetch({ bodyText: 'unused', confidence: 80, quotesPriceOrOrder: false }, urls));
    expect(r.ok).toBe(true);
    const fresh = await s.getPendingDraft(tid);
    expect(fresh?.body_text).toMatch(/where would you promote/i);   // the gating questions
    expect(fresh?.body_text).toContain('tracked orders');            // earned-tier ladder (volume pitch)
    expect((await s.getDraft(did))?.status).toBe('discarded');       // old decline retired
    expect((await s.getApplicantByThread(tid))?.stage).toBe('screen_sent');
    expect(urls.some((u) => u.includes('resend'))).toBe(false);      // regenerate never sends
  });
});

// Template picker (2026-07-06, Paul Joseph case): the owner swaps the pending
// draft for a canonical template without leaving the Inbox. Must mirror the
// funnel's own bookkeeping so a templated thread behaves identically after.
describe('applyDraftTemplate', () => {
  it('rejects an unknown template key and an unknown thread', async () => {
    const { tid } = await seedWithConfig();
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'bogus')).ok).toBe(false);
    expect((await applyDraftTemplate(env.DB, SHOP, 'no-such-thread', 'signup_invite')).ok).toBe(false);
    expect((await applyDraftTemplate(env.DB, SHOP, null, 'signup_invite')).ok).toBe(false);
  });

  // Owner review 2026-09-04: the picker keeps only what the live self-serve
  // programme needs. The screening questions and the trial invite are what the
  // FORM now does; the partnership decline said we take no partnerships (false
  // under the open programme); the holding note was the July duplicate
  // offender and is superseded by the follow-up. The funnel keeps those bodies
  // internally for the legacy funnel modes; only the picker loses them.
  // 2026-09-04 (later): the friendly collaboration decline joins the declines,
  // for the applicant who was introduced to the programme twice and still
  // insists on a different arrangement (Paul's thread).
  // 2026-09-17 (prove-first): the service decline becomes the prove-first
  // answer (the code trial is the filter, not a refusal), and a goods
  // supplier gets a thank-you for their listing rather than a decline.
  // 2026-09-17 (later): the access decline joins, for the vendor who asks for
  // admin, sub-admin, collaborator or staff access (never granted).
  it('offers exactly the eight live templates, the two programme ones first', () => {
    expect(DRAFT_TEMPLATES.map((t) => t.key)).toEqual(['signup_invite', 'signup_followup', 'service_prove_first', 'operations_decline', 'collaboration_decline', 'access_decline', 'supplier_ack', 'keep_to_email']);
    expect(DRAFT_TEMPLATES[0].label).toMatch(/^Affiliate programme: introduction/);
    expect(DRAFT_TEMPLATES[1].label).toMatch(/^Affiliate programme: follow-up/);
    expect(DRAFT_TEMPLATES[2].label).toMatch(/^Service pitch: not at the moment/);
    expect(DRAFT_TEMPLATES[4].label).toMatch(/^Friendly decline/);
    expect(DRAFT_TEMPLATES[5].label).toMatch(/^Access request decline/);
    expect(DRAFT_TEMPLATES[6].label).toMatch(/^Supplier: thanks, link and dropshipping question/);
  });

  it('the access decline renders with the link and, once sent, stages a fresh thread passed_to_form', async () => {
    const { s, tid } = await seedWithConfig();
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'access_decline');
    expect(r.ok).toBe(true);
    const body = (r as { draft?: { body_text?: string } }).draft?.body_text ?? '';
    expect(body).toContain('Hi Jane,');
    expect(body).toMatch(/do not give store, admin, collaborator or staff access/i);
    expect(body).toContain(AFFILIATE_APPLY_URL);
    expect(await s.getApplicantByThread(tid)).toBeNull(); // nothing staged by a draft
    expect((await sendPending(s, tid)).ok).toBe(true);
    expect((await s.getApplicantByThread(tid))?.stage).toBe('passed_to_form');
  });

  it('the access decline leaves an existing applicant stage alone', async () => {
    const { s, tid } = await seedWithConfig();
    await s.upsertApplicant({ threadId: tid, contactEmail: 'jane@x.com', stage: 'escalated' });
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'access_decline')).ok).toBe(true);
    expect((await sendPending(s, tid)).ok).toBe(true);
    expect((await s.getApplicantByThread(tid))?.stage).toBe('escalated');
  });

  it('the access decline is allowed on an accepted partner\'s thread and never re-stages them', async () => {
    const { s, tid } = await seedWithConfig();
    const pid = await s.upsertAffiliatePartner({ contactEmail: 'jane@x.com' });
    await s.createAffiliateVoucher({ partnerId: pid, code: 'JANE5', pctOff: 5, commissionPct: 2, endsAt: new Date(Date.now() + 30 * 86400000).toISOString() });
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'access_decline')).ok).toBe(true);
    expect((await sendPending(s, tid)).ok).toBe(true);
    expect(await s.getApplicantByThread(tid)).toBeNull();
  });

  it('the friendly collaboration decline renders with the apply link and stamps the applicant declined', async () => {
    const { s, tid } = await seedWithConfig();
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'collaboration_decline');
    expect(r.ok).toBe(true);
    expect((r as { touch?: string }).touch).toBe('first');
    const body = (await s.getPendingDraft(tid))!.body_text;
    expect(body.startsWith('Hi Jane,')).toBe(true);
    expect(body).toMatch(/not something we will take forward this time, but we may consider it in the future/i);
    expect(body).toContain(AFFILIATE_APPLY_URL);
    expect(body).toMatch(/no reply is needed/i);
    expect(await s.getApplicantByThread(tid)).toBeNull();
    expect((await sendPending(s, tid)).ok).toBe(true);
    expect((await s.getApplicantByThread(tid))?.stage).toBe('declined');
  });

  // Design 2026-11-19, 2d: a console-sent decline from before the template key
  // existed still counts as the final answer, through the stage-then-send
  // order in send.ts (the outbound is never earlier than the stage stamp).
  it('a console-sent decline without a template key still counts: the seller is quiet after it', async () => {
    const { s, tid } = await seedWithConfig();
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'collaboration_decline')).ok).toBe(true);
    await env.DB.prepare(`UPDATE inbox_drafts SET meta_json = json_remove(meta_json, '$.template') WHERE shop = ?1 AND thread_id = ?2`).bind(SHOP, tid).run();
    expect((await sendPending(s, tid)).ok).toBe(true);
    // History is the OLD wording, so the final answer's repeat guard cannot
    // match it: only the stage-time fallback can say the decline went out.
    await env.DB.prepare(`UPDATE inbox_messages SET body_text = ?3 WHERE shop = ?1 AND thread_id = ?2 AND direction = 'outbound'`)
      .bind(SHOP, tid, `Hi Jane,\n\nWe have to be straight with you, so we do not keep you waiting: we do not skip the trial for anyone. The code trial stays open to you at any time: ${AFFILIATE_APPLY_URL}\n\nBest Regards,\nActive Paw Partnerships`).run();
    await s.insertInboundMessageIfNew({ threadId: tid, messageId: '<after-decline@x>', inReplyTo: null, references: [], from: 'jane@x.com', to: 'sales@activepaw.co.uk', subject: 'Re: Hi', bodyText: 'So is it a yes or a no?', bodyHtml: null, headersJson: '{}', receivedAt: new Date(Date.now() + 60_000).toISOString() });
    const got = (await s.getThreadWithMessages(tid))!;
    const marketer: ThreadReading = { senderRole: 'marketer', openAsks: ['yes or no'], offered: 'growth services', alreadyAnswered: [], replyNeeded: true, supplier: null, productQuery: null, senderName: null };
    const r = await maybePartnershipDraft({ ...env } as any, s, (await s.getConfig())!, got.thread, got, (async () => new Response('{}')) as unknown as typeof fetch, undefined, marketer);
    expect(r).toEqual({ noReply: true });
    expect(await s.getPendingDraft(tid)).toBeNull();
  });

  it('refuses the four superseded funnel templates', async () => {
    const { tid } = await seedWithConfig();
    for (const key of ['qualifying', 'voucher_invite', 'partnership_decline', 'holding_ack']) {
      const r = await applyDraftTemplate(env.DB, SHOP, tid, key);
      expect(r.ok, key).toBe(false);
      expect((r as { error?: string }).error, key).toBe('Unknown template');
    }
  });

  // Owner rule 2026-09-17: the prove-first answer stages the vendor exactly as
  // the signup invite does (they were pointed at the form), so their next reply
  // rides the applicant ladder rather than a decision we never took.
  it('the prove-first template stages the applicant passed_to_form and reopens a closed thread', async () => {
    const { s, tid } = await seedWithConfig();
    await s.setThreadStatus(tid, 'closed');
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'service_prove_first');
    expect(r.ok).toBe(true);
    const body = (r as { draft?: { body_text?: string } }).draft?.body_text ?? '';
    expect(body).toMatch(/not taking on proposals or outside services at the moment/i);
    expect(body).toContain(AFFILIATE_APPLY_URL);
    expect(body).not.toMatch(/in-house/);
    expect((await s.getThreadWithMessages(tid))?.thread.status).toBe('needs_reply');
    expect(await s.getApplicantByThread(tid)).toBeNull();
    expect((await sendPending(s, tid)).ok).toBe(true);
    expect((await s.getApplicantByThread(tid))?.stage).toBe('passed_to_form');
  });

  it('the supplier acknowledgement thanks them for the listing, never declines, and leaves the funnel untouched', async () => {
    const { s, tid } = await seedWithConfig();
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'supplier_ack');
    expect(r.ok).toBe(true);
    const body = (r as { draft?: { body_text?: string } }).draft?.body_text ?? '';
    expect(body).toContain('Hi Jane,');
    expect(body).toMatch(/thank you for informing us!/i);
    expect(body).toMatch(/welcome to email over your catalogue/i);
    expect(body).toMatch(/for reference/i);
    expect(body).not.toMatch(/declin|not a fit|in-house|affiliate|commission/i);
    expect(await s.getApplicantByThread(tid)).toBeNull(); // stage untouched
  });

  // Design 2026-11-14 (8.3): the picker greets with the saved reading's name
  // when the From name is poor ("Cat Cages/HOMWOOD" used to give "Hi Cat,").
  it('the template picker greets by the name the sender signs with when the From name is poor', async () => {
    const { s, tid } = await seedWithConfig();
    const email = (await s.getThreadWithMessages(tid))!.thread.contact_email;
    await env.DB.prepare(`UPDATE inbox_contacts SET name = 'Cat Cages/HOMWOOD' WHERE shop = ?1 AND email = ?2`).bind(SHOP, email).run();
    await env.DB.prepare(`UPDATE inbox_messages SET body_text = body_text || ' Best regards, Jennie' WHERE shop = ?1 AND thread_id = ?2 AND direction = 'inbound'`).bind(SHOP, tid).run();
    await s.saveThreadReading(tid, JSON.stringify({ senderRole: 'goods-supplier', openAsks: [], offered: '', alreadyAnswered: [], replyNeeded: true, supplier: {}, productQuery: null, senderName: 'Jennie' }));
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'supplier_ack');
    const body = (r as { draft?: { body_text?: string } }).draft?.body_text ?? '';
    expect(body.startsWith('Hi Jennie,')).toBe(true);
  });

  // Design 2026-11-14 (section 6, item 4): a supplier whose file we hold is
  // never asked for a catalogue by the template either.
  it('the supplier acknowledgement drops the catalogue sentence when a file from them is held', async () => {
    const { s, tid } = await seedWithConfig();
    const mid = (await s.getThreadWithMessages(tid))!.messages[0].id;
    await s.insertAttachment({ id: 'f1', thread_id: tid, message_id: mid, filename: 'catalogue.pdf', content_type: 'application/pdf', size_bytes: 10, status: 'stored', r2_key: `inbox/${SHOP}/${tid}/f1` });
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'supplier_ack');
    const body = (r as { draft?: { body_text?: string } }).draft?.body_text ?? '';
    expect(body).not.toMatch(/catalogue|price list/i);
    expect(body).toMatch(/dropshipping/i);
  });

  it('refuses the retired service decline key', async () => {
    const { tid } = await seedWithConfig();
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'service_decline');
    expect(r.ok).toBe(false);
    expect((r as { error?: string }).error).toBe('Unknown template');
  });

  it('the operations decline stays clear of the actual question asked and stamps declined', async () => {
    const { s, tid } = await seedWithConfig();
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'operations_decline');
    expect(r.ok).toBe(true);
    const body = (r as { draft?: { body_text?: string } }).draft?.body_text ?? '';
    expect(body).toContain('internal operations');
    expect(body).toContain('regardless of the reason for asking'); // never engages the discovery question itself
    expect(await s.getApplicantByThread(tid)).toBeNull();
    expect((await sendPending(s, tid)).ok).toBe(true);
    expect((await s.getApplicantByThread(tid))?.stage).toBe('declined');
  });

  // The follow-up IS the reply drafted for Abdullahi on 2026-09-04 (the shorter
  // introduction), promoted to a picker entry at the owner's request so the
  // next "I understand, thanks" reply gets it in one click.
  it('the follow-up renders the shorter introduction, creates a draft when none is pending, and stages passed_to_form', async () => {
    const { s, tid } = await seedWithConfig();
    expect(await s.getPendingDraft(tid)).toBeNull();
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'signup_followup');
    expect(r.ok).toBe(true);
    expect((r as { touch?: string }).touch).toBe('first');
    const body = (await s.getPendingDraft(tid))!.body_text;
    expect(body.startsWith('Hi Jane,')).toBe(true);
    expect(body).toContain('Nothing has changed on our side');
    expect(body).toContain(AFFILIATE_APPLY_URL);
    expect(body).toBe(buildSecondTouch('signup_invite', 'Jane'));
    expect(JSON.parse((await s.getPendingDraft(tid))!.hold_reasons ?? '[]')).toEqual([]);
    expect(await s.getApplicantByThread(tid)).toBeNull();
    expect((await sendPending(s, tid)).ok).toBe(true);
    expect((await s.getApplicantByThread(tid))?.stage).toBe('passed_to_form');
  });

  // Design 2026-11-19 (decision A): the one-line pointer is retired; a reply
  // that has already gone out is refused, never turned into a pointer.
  it('a follow-up already sent on the thread is refused', async () => {
    const { s, tid } = await seedWithConfig();
    await s.insertOutboundMessage({ threadId: tid, messageId: '<f1@activepaw>', from: 'contact@activepaw.co.uk', to: 'jane@x.com', subject: 'Re: Hi', bodyText: buildSecondTouch('signup_invite', 'Jane'), bodyHtml: '<p>x</p>', sentAt: '2026-06-19T10:00:00Z' });
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'signup_followup');
    expect(r).toEqual({ ok: false, error: 'This reply has already gone out twice on this thread. Write the next one by hand.' });
    expect(await s.getPendingDraft(tid)).toBeNull();
  });

  it('the keep-to-email template stays on email without declining, and leaves the funnel untouched', async () => {
    const { s, tid } = await seedWithConfig();
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'keep_to_email');
    expect(r.ok).toBe(true);
    const body = (r as { draft?: { body_text?: string } }).draft?.body_text ?? '';
    expect(body).toContain('keep all of our conversations here on email');
    expect(body).not.toMatch(/not taking on|in-house|internal operations/i); // neutral, not a decline
    expect(await s.getApplicantByThread(tid)).toBeNull(); // stage untouched
  });

  // Live thread ca4e307d (2026-08-12). The funnel drafted the signup invite for
  // this exact pitch, an unrelated nudge superseded it with the holding ack, and
  // the dropdown then had no way back: 'signup_page' is the LIVE affiliateMode
  // and had no template key, so the thread was hand-templated 'service_decline'
  // - a body about development, listings and collaborator access, none of which
  // this sender ever offered. One template closes that gap.
  it('the signup invite answers the pitch, the rate and the WhatsApp ask, and stages passed_to_form', async () => {
    const { s, tid } = await seedWithConfig();
    await s.insertInboundMessageIfNew({
      threadId: tid, messageId: '<olad1@x>', inReplyTo: null, references: [],
      from: 'jane@x.com', to: 'contact@activepaw.co.uk', subject: 'Re: Hi',
      bodyText: 'I am proposing a performance based collaboration where I will drive 40+ orders '
        + 'with 5k+ targeted visitors within one week. In return, I would receive a 3% commission '
        + 'after the results started coming in, with no upfront payment required. '
        + 'Drop your WhatsApp number and I will guide you through the process.',
      bodyHtml: null, headersJson: '{}', receivedAt: '2026-06-19T10:00:00Z'
    });
    // The LATEST inbound is a bare nudge carrying no pitch and no channel ask.
    // This is what makes the test worth having: the funnel reads offPlatform
    // from the latest message only, so a latest-only template would drop the
    // WhatsApp request that was never answered by any sent reply.
    await s.insertInboundMessageIfNew({
      threadId: tid, messageId: '<olad2@x>', inReplyTo: null, references: [],
      from: 'jane@x.com', to: 'contact@activepaw.co.uk', subject: 'Re: Hi',
      bodyText: 'Hello, wondering if you saw my last message? Open for a brief chat?',
      bodyHtml: null, headersJson: '{}', receivedAt: '2026-06-19T11:00:00Z'
    });
    const did = await s.insertDraft({ threadId: tid, bodyText: 'service decline', bodyHtml: '<p>x</p>', confidence: null, quotesPriceOrder: false, holdReasons: [], model: 'template', status: 'pending' });
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'signup_invite');
    expect(r.ok).toBe(true);
    const body = (r as { draft?: { body_text?: string } }).draft?.body_text ?? '';
    expect(body).toContain('Hi Jane,');
    expect(body).toContain(AFFILIATE_APPLY_URL);            // the form, not a promise to send it
    expect(body).toMatch(/only partnership we run/i);        // one programme IS open to them
    expect(body).toMatch(/2% of the goods value/);           // the rate, in figures
    expect(body).toMatch(/do not negotiate commission/i);    // answers their 3% counter-offer
    expect(body).toMatch(/WhatsApp or Telegram/);            // answers the channel ask from the EARLIER message
    // ...and none of the claims the service decline was inventing for them.
    expect(body).not.toMatch(/in-house|collaborator access/i);
    expect((await s.getDraft(did))?.status).toBe('superseded');
    expect(await s.getApplicantByThread(tid)).toBeNull();
    expect((await sendPending(s, tid)).ok).toBe(true);
    expect((await s.getApplicantByThread(tid))?.stage).toBe('passed_to_form');
  });

  // aramid 785e4f91, rest of it (2026-10-07): the stage was written when the
  // template was chosen, so a draft the owner then threw away had already
  // reversed a decline. It is written when the reply is sent, and only then.
  it('a template draft that is discarded never changes the stage', async () => {
    const { s, tid } = await seedWithConfig();
    await s.upsertApplicant({ threadId: tid, contactEmail: 'jane@x.com', stage: 'declined' });
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'signup_invite')).ok).toBe(true);
    expect((await s.getApplicantByThread(tid))?.stage).toBe('declined');
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'keep_to_email')).ok).toBe(true); // supersedes the invite
    expect((await sendPending(s, tid)).ok).toBe(true);
    expect((await s.getApplicantByThread(tid))?.stage).toBe('declined');
  });

  it('a send that fails never changes the stage', async () => {
    const { s, tid } = await seedWithConfig();
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'collaboration_decline')).ok).toBe(true);
    expect((await sendPending(s, tid, false)).ok).toBe(false);
    expect(await s.getApplicantByThread(tid)).toBeNull();
  });

  it('a template reply that will stage the sender still goes out from the partnerships address', async () => {
    const { s, tid } = await seedWithConfig();
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'signup_invite')).ok).toBe(true);
    expect((await sendPending(s, tid)).from).toContain('sales@activepaw.co.uk');
  });

  // aramid llm-review 785e4f91 (fixed 2026-09-07): the invite template staged
  // 'passed_to_form' for ANY thread, so applied to an accepted partner's thread
  // it re-entered them into the funnel as a fresh applicant. Someone who holds
  // a live code, or is queued for one, is never re-invited from the picker;
  // the neutral and decline templates still apply to their thread.
  it('refuses the signup invite and its follow-up for a contact who already holds a live code', async () => {
    const { s, tid } = await seedWithConfig();
    const pid = await s.upsertAffiliatePartner({ contactEmail: 'jane@x.com' });
    await s.createAffiliateVoucher({ partnerId: pid, code: 'JANE5', pctOff: 5, commissionPct: 2, endsAt: new Date(Date.now() + 30 * 86400000).toISOString() });
    // 2026-09-17: the prove-first answer stages passed_to_form too, so it is
    // guarded the same way (it would re-enter a live partner as an applicant).
    for (const key of ['signup_invite', 'signup_followup', 'service_prove_first']) {
      const r = await applyDraftTemplate(env.DB, SHOP, tid, key);
      expect(r.ok, key).toBe(false);
      expect((r as { error?: string }).error, key).toMatch(/already .*partner.*Partners view/i);
    }
    expect(await s.getApplicantByThread(tid)).toBeNull();   // stage untouched
    expect(await s.getPendingDraft(tid)).toBeNull();        // nothing drafted
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'keep_to_email')).ok).toBe(true);
  });

  it('refuses the signup invite for a contact who is queued for a code', async () => {
    const { s, tid } = await seedWithConfig();
    expect(await s.queueAffiliatePartner({ contactEmail: 'jane@x.com', name: 'Jane' })).toBe('queued');
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'signup_invite');
    expect(r.ok).toBe(false);
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'service_prove_first')).ok).toBe(false);
    expect(await s.getApplicantByThread(tid)).toBeNull();
  });

  // aramid llm-review 63df9d97 (fixed 2026-09-07): whole-thread reading revived
  // an off-platform ask we had already answered. The template now reads what
  // the sender wrote SINCE our last sent reply, which still covers the ca4e307d
  // shape above (ask, then a nudge, no reply between) and no longer re-answers
  // a WhatsApp request from before our reply. The volume-pitch paragraph keeps
  // reading the whole thread: the pitch is the context the invite answers.
  it('does not re-answer an off-platform ask that sits before our last sent reply', async () => {
    const { s, tid } = await seedWithConfig();
    await s.insertInboundMessageIfNew({
      threadId: tid, messageId: '<wa1@x>', inReplyTo: null, references: [],
      from: 'jane@x.com', to: 'contact@activepaw.co.uk', subject: 'Re: Hi',
      bodyText: 'Drop your WhatsApp number and I will guide you through the process.',
      bodyHtml: null, headersJson: '{}', receivedAt: '2026-06-19T10:00:00Z'
    });
    await s.insertOutboundMessage({ threadId: tid, messageId: '<ours-wa@activepaw>', from: 'contact@activepaw.co.uk', to: 'jane@x.com', subject: 'Re: Hi', bodyText: 'We keep all of our conversations here on email, so everything is in one place.', bodyHtml: '<p>x</p>', sentAt: '2026-06-19T12:00:00Z' });
    await s.insertInboundMessageIfNew({
      threadId: tid, messageId: '<wa2@x>', inReplyTo: '<ours-wa@activepaw>', references: [],
      from: 'jane@x.com', to: 'contact@activepaw.co.uk', subject: 'Re: Hi',
      bodyText: 'Understood. I run a dog page with 20k followers and would like to promote your products.',
      bodyHtml: null, headersJson: '{}', receivedAt: '2026-06-20T09:00:00Z'
    });
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'signup_invite');
    expect(r.ok).toBe(true);
    const body = (r as { draft?: { body_text?: string } }).draft?.body_text ?? '';
    expect(body).toContain(AFFILIATE_APPLY_URL);
    expect(body).not.toMatch(/WhatsApp or Telegram/);
  });

  it('every registry template renders a pending draft (no key without a body)', async () => {
    for (const t of DRAFT_TEMPLATES) {
      const { s, tid } = await seedWithConfig();
      const r = await applyDraftTemplate(env.DB, SHOP, tid, t.key);
      expect(r.ok, t.key).toBe(true);
      const d = await s.getPendingDraft(tid);
      expect((d?.body_text ?? '').length, t.key).toBeGreaterThan(50);
      expect(d?.model, t.key).toBe('template');
    }
  });
});

// HTTP-level contract test for the /api/inbox/answers routes (added 01ced64).
// These two handlers are inline in src/index.ts (no extracted pure function
// to call directly), so this drives the real Hono app through shopOf's
// session-token auth, unlike the direct-function tests above.
const ANSWERS_SHOP = 'answers.myshopify.com';
const ANSWERS_SECRET = 'test-shopify-secret';

async function answersBearerToken(shop: string): Promise<string> {
  const key = new TextEncoder().encode(ANSWERS_SECRET);
  // SHOPIFY_API_KEY is a wrangler.toml var (present at runtime) that the
  // ProvidedEnv type does not declare; cast through Env like REGEN_ENV above.
  return new SignJWT({ dest: `https://${shop}`, sub: '1' })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience((env as unknown as Env).SHOPIFY_API_KEY)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

function answersEnv(): Env {
  return { ...env, SHOPIFY_API_SECRET: ANSWERS_SECRET } as unknown as Env;
}

async function callAnswersRoute(path: string, body: unknown, token: string) {
  return app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }, answersEnv());
}

describe('POST /api/inbox/answers routes (HTTP level)', () => {
  it('list returns {ok, total, disabled, rows}; toggle flips disabled and 400s bad input', async () => {
    const s = new TenantStore(env.DB, ANSWERS_SHOP);
    await s.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
    await s.upsertAnswerMemory({
      qhash: 'h1', category: 'lead', questionText: 'Do you ship worldwide?',
      questionNorm: 'ship worldwide', answerText: 'Yes.', threadId: 't1'
    });
    const token = await answersBearerToken(ANSWERS_SHOP);

    // list
    const listRes = await callAnswersRoute('/api/inbox/answers', {}, token);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { ok: boolean; total: number; disabled: number; rows: { qhash: string }[] };
    expect(listBody.ok).toBe(true);
    expect(listBody.total).toBe(1);
    expect(listBody.disabled).toBe(0);
    expect(listBody.rows[0].qhash).toBe('h1');

    // toggle: unknown qhash
    const unknownRes = await callAnswersRoute('/api/inbox/answers/toggle', { qhash: 'nope', disabled: true }, token);
    expect(unknownRes.status).toBe(200);
    const unknownBody = await unknownRes.json() as { ok: boolean; error?: string };
    expect(unknownBody.ok).toBe(false);
    expect(unknownBody.error).toBeTruthy();

    // toggle: missing qhash -> 400
    const missingQhashRes = await callAnswersRoute('/api/inbox/answers/toggle', { disabled: true }, token);
    expect(missingQhashRes.status).toBe(400);

    // toggle: non-boolean disabled -> 400
    const badDisabledRes = await callAnswersRoute('/api/inbox/answers/toggle', { qhash: 'h1', disabled: 'yes' }, token);
    expect(badDisabledRes.status).toBe(400);

    // toggle: real flip
    const toggleRes = await callAnswersRoute('/api/inbox/answers/toggle', { qhash: 'h1', disabled: true }, token);
    expect(toggleRes.status).toBe(200);
    const toggleBody = await toggleRes.json() as { ok: boolean };
    expect(toggleBody.ok).toBe(true);

    // subsequent list shows disabled:1
    const listAfterRes = await callAnswersRoute('/api/inbox/answers', {}, token);
    const listAfterBody = await listAfterRes.json() as { rows: { qhash: string; disabled: number }[] };
    expect(listAfterBody.rows.find((r) => r.qhash === 'h1')?.disabled).toBe(1);
  });
});

describe('getInboxThread - affiliate applicant', () => {
  it('includes the applicant record when present', async () => {
    const s = new TenantStore(env.DB, 'applicant.myshopify.com');
    const tid = await s.createThread({ contactEmail: 'kasim@x.com', subject: 'P', subjectNorm: 'p', receivedAt: '2026-06-22T10:00:00Z', initialStatus: 'needs_reply' });
    await s.upsertApplicant({ threadId: tid, contactEmail: 'kasim@x.com', stage: 'screen_sent' });
    const r = await getInboxThread(env.DB, 'applicant.myshopify.com', tid);
    expect(r.ok).toBe(true);
    expect((r as { applicant?: { stage: string } }).applicant?.stage).toBe('screen_sent');
  });
});

// Sender-level block (owner rule 2026-09-04): the repeat rule blocks a contact
// at ingest; the console shows the block on the thread and can lift it. The
// thread payload carries the contact's blocked_at so the badge has a source.
// aramid b4b33fbf, rest of it (2026-10-07): a block silences every later
// message from an address, and nothing listed who was blocked, so a wrong block
// was only found by opening a spam thread. The console now lists them.
describe('blocked senders list', () => {
  it('lists blocked contacts newest first with name and reason, and leaves out everyone else', async () => {
    const s = new TenantStore(env.DB, SHOP);
    for (const e of ['old@x.com', 'new@x.com', 'fine@x.com']) await s.upsertContact({ email: e, name: e.split('@')[0], phone: null });
    await s.blockContact('old@x.com', 'repeat message: same text sent 3 times');
    await env.DB.prepare(`UPDATE inbox_contacts SET blocked_at = '2026-09-01T10:00:00.000Z' WHERE shop = ?1 AND email = 'old@x.com'`).bind(SHOP).run();
    await s.blockContact('new@x.com', 'blocked by owner');
    const r = await listBlockedSenders(env.DB, SHOP);
    expect(r.ok).toBe(true);
    expect(r.senders.map((x) => x.email)).toEqual(['new@x.com', 'old@x.com']);
    expect(r.senders[1]).toEqual({ email: 'old@x.com', name: 'old', blockedAt: '2026-09-01T10:00:00.000Z', reason: 'repeat message: same text sent 3 times' });
  });

  it('unblockSenderByEmail lifts that address only, and refuses one that is not blocked', async () => {
    const s = new TenantStore(env.DB, SHOP);
    for (const e of ['a@x.com', 'b@x.com']) { await s.upsertContact({ email: e, name: null, phone: null }); await s.blockContact(e, 'repeat'); }
    expect(await unblockSenderByEmail(env.DB, SHOP, 'A@X.com')).toEqual({ ok: true, email: 'a@x.com' });
    expect((await s.getContactByEmail('a@x.com'))!.blocked_at).toBeNull();
    expect((await s.getContactByEmail('b@x.com'))!.blocked_at).not.toBeNull();
    expect((await unblockSenderByEmail(env.DB, SHOP, 'a@x.com')).ok).toBe(false);
  });

  it('POST /api/inbox/blocked lists them and POST /api/inbox/unblock takes an email', async () => {
    const s = new TenantStore(env.DB, ANSWERS_SHOP);
    await s.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
    await s.upsertContact({ email: 'v@x.com', name: 'V', phone: null });
    await s.blockContact('v@x.com', 'repeat message');
    const token = await answersBearerToken(ANSWERS_SHOP);
    const list = await callAnswersRoute('/api/inbox/blocked', {}, token);
    expect(list.status).toBe(200);
    expect(((await list.json()) as { senders: { email: string }[] }).senders.map((x) => x.email)).toEqual(['v@x.com']);
    const res = await callAnswersRoute('/api/inbox/unblock', { email: 'v@x.com' }, token);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
    expect((await s.getContactByEmail('v@x.com'))!.blocked_at).toBeNull();
  });
});

describe('unblockSender', () => {
  it('the thread payload shows the block, and unblockSender lifts it', async () => {
    const tid = await seed();
    const s = new TenantStore(env.DB, SHOP);
    await s.blockContact('jane@x.com', 'repeat message: same text sent 2 times');
    const before = await getInboxThread(env.DB, SHOP, tid);
    expect(before.ok && before.contact?.blocked_at).toBeTruthy();
    expect(before.ok && before.contact?.blocked_reason).toMatch(/repeat/);
    const r = await unblockSender(env.DB, SHOP, tid);
    expect(r.ok).toBe(true);
    const after = await getInboxThread(env.DB, SHOP, tid);
    expect(after.ok && after.contact?.blocked_at).toBeNull();
  });
  it('404s an unknown thread', async () => {
    expect((await unblockSender(env.DB, SHOP, 'no-such-id')).ok).toBe(false);
  });
  it('POST /api/inbox/unblock is registered, session-authed, and 400s without an id', async () => {
    const s = new TenantStore(env.DB, ANSWERS_SHOP);
    await s.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
    await s.upsertContact({ email: 'v@x.com', name: 'V', phone: null });
    const tid = await s.createThread({ contactEmail: 'v@x.com', subject: 'Hi', subjectNorm: 'hi', receivedAt: '2026-09-01T10:00:00Z', initialStatus: 'spam' });
    await s.blockContact('v@x.com', 'repeat message');
    const token = await answersBearerToken(ANSWERS_SHOP);
    expect((await callAnswersRoute('/api/inbox/unblock', {}, token)).status).toBe(400);
    const res = await callAnswersRoute('/api/inbox/unblock', { id: tid }, token);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
    expect((await s.getContactByEmail('v@x.com'))!.blocked_at).toBeNull();
  });
});

// Owner rule 2026-09-04: a thread never gets the same message twice. A template
// that was already sent on the thread renders as its shorter second touch; once
// that has gone out too, the picker refuses it (design 2026-11-19: the
// one-line pointer that used to follow is retired).
describe('applyDraftTemplate never repeats a sent message', () => {
  it('renders the second touch after the full template was sent, then refuses a third', async () => {
    const { s, tid } = await seedWithConfig();
    const first = buildSignupInvite('Jane');
    await s.insertOutboundMessage({ threadId: tid, messageId: '<o1@activepaw>', from: 'contact@activepaw.co.uk', to: 'jane@x.com', subject: 'Re: Hi', bodyText: first, bodyHtml: '<p>x</p>', sentAt: '2026-06-19T10:00:00Z' });

    const r2 = await applyDraftTemplate(env.DB, SHOP, tid, 'signup_invite');
    expect(r2.ok).toBe(true);
    const second = (r2 as { draft?: { body_text: string } }).draft!.body_text;
    expect((r2 as { touch?: string }).touch).toBe('second');
    expect(second).not.toBe(first);
    expect(countWords(second)).toBeLessThan(countWords(first));
    expect(second).toContain(AFFILIATE_APPLY_URL);
    expect(JSON.parse((await s.getPendingDraft(tid))!.hold_reasons ?? '[]')).toContain('repeat_touch');

    await s.insertOutboundMessage({ threadId: tid, messageId: '<o2@activepaw>', from: 'contact@activepaw.co.uk', to: 'jane@x.com', subject: 'Re: Hi', bodyText: second, bodyHtml: '<p>x</p>', sentAt: '2026-06-20T10:00:00Z' });
    await s.supersedePendingDrafts(tid);
    const r3 = await applyDraftTemplate(env.DB, SHOP, tid, 'signup_invite');
    expect(r3).toEqual({ ok: false, error: 'This reply has already gone out twice on this thread. Write the next one by hand.' });
    expect(await s.getPendingDraft(tid)).toBeNull();
  });

  it('a template already sent twice is refused, not turned into a pointer', async () => {
    const { s, tid } = await seedWithConfig();
    await s.insertOutboundMessage({ threadId: tid, messageId: '<p1@activepaw>', from: 'sales@activepaw.co.uk', to: 'jane@x.com', subject: 'Re: Hi', bodyText: buildServiceProveFirst('Jane'), bodyHtml: '<p>x</p>', sentAt: '2026-06-19T10:00:00Z' });
    await s.insertOutboundMessage({ threadId: tid, messageId: '<p2@activepaw>', from: 'sales@activepaw.co.uk', to: 'jane@x.com', subject: 'Re: Hi', bodyText: buildSecondTouch('service_prove_first', 'Jane'), bodyHtml: '<p>x</p>', sentAt: '2026-06-20T10:00:00Z' });
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'service_prove_first');
    expect(r).toEqual({ ok: false, error: 'This reply has already gone out twice on this thread. Write the next one by hand.' });
    expect(await s.getPendingDraft(tid)).toBeNull();
  });

  it('the final answer is offered in full, and never a second time', async () => {
    const { s, tid } = await seedWithConfig();
    const r1 = await applyDraftTemplate(env.DB, SHOP, tid, 'collaboration_decline');
    expect((r1 as { touch?: string }).touch).toBe('first');
    expect((await s.getPendingDraft(tid))!.body_text).toBe(buildCollaborationDecline('Jane'));
    expect((await sendPending(s, tid)).ok).toBe(true);
    const r2 = await applyDraftTemplate(env.DB, SHOP, tid, 'collaboration_decline');
    expect(r2).toEqual({ ok: false, error: 'The final answer has already gone out on this thread. Write the next one by hand.' });
    expect(await s.getPendingDraft(tid)).toBeNull();
  });

  it('a final answer the owner edited before sending is still never offered again', async () => {
    const { s, tid } = await seedWithConfig();
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'collaboration_decline')).ok).toBe(true);
    const cfg = (await s.getConfig())!;
    const draft = (await s.getPendingDraft(tid))!;
    const thread = (await s.getThreadWithMessages(tid))!.thread;
    const ok = (async () => new Response(JSON.stringify({ id: 'em_e' }), { status: 200 })) as unknown as typeof fetch;
    const edited = 'Hi Jane,\n\nThanks for writing. This is not for us right now, but we wish you well.\n\nBest Regards,\nActive Paw Partnerships';
    expect((await sendReply({ ...env, RESEND_API_KEY: 'rk' } as never, s, cfg, thread, draft, edited, ok)).ok).toBe(true);
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'collaboration_decline');
    expect(r).toEqual({ ok: false, error: 'The final answer has already gone out on this thread. Write the next one by hand.' });
  });

  it('a picked template records its key', async () => {
    const { s, tid } = await seedWithConfig();
    expect((await applyDraftTemplate(env.DB, SHOP, tid, 'service_prove_first')).ok).toBe(true);
    const meta = parseDraftMeta((await s.getPendingDraft(tid))!.meta_json);
    expect(meta.template).toBe('service_prove_first');
    expect(meta.stageOnSend).toEqual({ stage: 'passed_to_form', mode: 'set' });
  });

  it('a template never sent on the thread renders in full, with no repeat hold', async () => {
    const { s, tid } = await seedWithConfig();
    const r = await applyDraftTemplate(env.DB, SHOP, tid, 'signup_invite');
    expect((r as { touch?: string }).touch).toBe('first');
    expect(JSON.parse((await s.getPendingDraft(tid))!.hold_reasons ?? '[]')).not.toContain('repeat_touch');
  });
});

describe('supplier console routes (2026-09-27)', () => {
  it('lists suppliers with parsed lists, and updates only status and notes', async () => {
    const { listSuppliersRoute, updateSupplierRoute } = await import('../src/inbox/routes');
    const { s } = await seedWithConfig();
    await s.upsertSupplier({ email: 'x@a.cn', threadId: 't1', facts: { company: 'A', contactName: null, website: 'https://a.cn/', storeLinks: ['https://a.en.alibaba.com/'], kind: 'goods', productLines: ['toys'], shipsFrom: 'CN', nicheFit: 'on-niche', dropship: 'unknown' }, seenAt: '2026-09-01T00:00:00Z', inboundCount: 1 });
    const r = await listSuppliersRoute(env.DB, SHOP);
    expect(r.suppliers[0].storeLinks).toEqual(['https://a.en.alibaba.com/']);
    expect(r.suppliers[0].productLines).toEqual(['toys']);
    expect((await updateSupplierRoute(env.DB, SHOP, { email: 'x@a.cn', status: 'reviewed', notes: 'ok' })).ok).toBe(true);
    expect((await updateSupplierRoute(env.DB, SHOP, { email: 'x@a.cn', status: 'deleted' })).ok).toBe(false);
    expect((await updateSupplierRoute(env.DB, SHOP, { status: 'reviewed' })).ok).toBe(false);
  });

  it('starts the back-fill and reports it', async () => {
    const { startSupplierBackfillRoute, listSuppliersRoute } = await import('../src/inbox/routes');
    await seedWithConfig();
    const r = await startSupplierBackfillRoute(env.DB, SHOP);
    expect(r.backfill.done).toBe(false);
    expect((await listSuppliersRoute(env.DB, SHOP)).backfill?.scanned).toBe(0);
  });

  // Fix round 1 (2026-09-27): a second click while a scan is already running
  // must never restart it - that would reset scanned/found to 0 and re-spend
  // LLM calls on threads the current pass already read.
  it('does not restart a running back-fill: alreadyRunning is true and the cursor is untouched', async () => {
    const { startSupplierBackfillRoute } = await import('../src/inbox/routes');
    const { SUPPLIER_BACKFILL_KEY } = await import('../src/inbox/supplier-backfill');
    const { s } = await seedWithConfig();
    await startSupplierBackfillRoute(env.DB, SHOP);
    // Simulate progress: overwrite the cursor as if a sweep step already ran.
    await s.putSearchCache(SUPPLIER_BACKFILL_KEY, JSON.stringify({ since: '2026-01-01T00:00:00Z', afterCreatedAt: null, afterId: null, scanned: 20, found: 3, done: false }), 30);
    const r = (await startSupplierBackfillRoute(env.DB, SHOP)) as { ok: true; backfill: { scanned: number; found: number; done: boolean }; alreadyRunning?: boolean };
    expect(r.alreadyRunning).toBe(true);
    expect(r.backfill.scanned).toBe(20);
    expect(r.backfill.found).toBe(3);
  });

  it('a finished back-fill can be restarted deliberately: scanned resets to 0', async () => {
    const { startSupplierBackfillRoute } = await import('../src/inbox/routes');
    const { SUPPLIER_BACKFILL_KEY } = await import('../src/inbox/supplier-backfill');
    const { s } = await seedWithConfig();
    await s.putSearchCache(SUPPLIER_BACKFILL_KEY, JSON.stringify({ since: '2026-01-01T00:00:00Z', afterCreatedAt: null, afterId: null, scanned: 200, found: 12, done: true }), 30);
    const r = (await startSupplierBackfillRoute(env.DB, SHOP)) as { ok: true; backfill: { scanned: number; done: boolean }; alreadyRunning?: boolean };
    expect(r.alreadyRunning).toBeUndefined();
    expect(r.backfill.scanned).toBe(0);
    expect(r.backfill.done).toBe(false);
  });

  it('draft-anyway rejects a missing thread id', async () => {
    const { draftAnyway } = await import('../src/inbox/routes');
    expect((await draftAnyway(env.DB, env as any, SHOP, '')).ok).toBe(false);
  });

  // Fix round 2 (2026-09-27): draft-anyway must never erase an owner's
  // 'converted' or 'spam' decision - only new/awaiting_customer/closed (never
  // a decision) move to needs_reply.
  it('draft-anyway keeps a converted thread converted', async () => {
    const { draftAnyway } = await import('../src/inbox/routes');
    const { s, tid } = await seedWithConfig();
    await s.setThreadStatus(tid, 'converted');
    const r = await draftAnyway(env.DB, REGEN_ENV(), SHOP, tid, llmFetch({ bodyText: 'anyway body', confidence: 80, quotesPriceOrOrder: false }));
    expect(r.ok).toBe(true);
    expect((await s.getThreadWithMessages(tid))?.thread.status).toBe('converted');
  });

  it('draft-anyway moves a closed thread to needs_reply', async () => {
    const { draftAnyway } = await import('../src/inbox/routes');
    const { s, tid } = await seedWithConfig();
    await s.setThreadStatus(tid, 'closed');
    const r = await draftAnyway(env.DB, REGEN_ENV(), SHOP, tid, llmFetch({ bodyText: 'anyway body', confidence: 80, quotesPriceOrOrder: false }));
    expect(r.ok).toBe(true);
    expect((await s.getThreadWithMessages(tid))?.thread.status).toBe('needs_reply');
  });
});
