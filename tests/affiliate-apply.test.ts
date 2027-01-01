/// <reference types="@cloudflare/vitest-plugin" />
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';
import {
  DEFAULT_GATES, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL, DEFAULT_INBOX,
  DEFAULT_SELF_SERVE, type TenantConfig, type Env
} from '../src/types';
import { signTimestamp, MIN_SUBMIT_MS, APPLY_FIELD_LIMITS, TIMESTAMP_MAX_AGE_MS, normalizeChannelUrl, channelHostAllowed, channelKey } from '../src/affiliate/gates';
import { handleAffiliateApply, renderApplyForm, renderTermsPage, mxExists, verifyTurnstile, applyFieldError, CHANNEL_FORMAT_ERROR, GENERIC_APPLY_MESSAGE, RESEND_COOLDOWN_MS, type ApplyFields } from '../src/affiliate/apply';
import { app } from '../src/index';
import { signAppProxy } from '../src/proxy/verify';
import { hmacHex } from '../src/retention';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const SHOP = 'a.myshopify.com';
const SECRET = 'test-shopify-secret';
const store = () => new TenantStore(env.DB, SHOP);

const ENABLED_CFG: TenantConfig = {
  collectionMap: {}, gates: DEFAULT_GATES, pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM,
  addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12,
  selfServe: { enabled: true, autoIssueCapPerDay: 5, screenSpendCapGbpPerDay: 2, scoreThreshold: 8, starterUsageLimit: 15 }
};
const DISABLED_CFG: TenantConfig = { ...ENABLED_CFG, selfServe: { ...ENABLED_CFG.selfServe!, enabled: false } };

function baseEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: env.DB, SHOPIFY_API_KEY: 'k', SHOPIFY_API_SECRET: SECRET, SHOPIFY_APP_URL: 'https://pawscout.example.com',
    SHOPIFY_SCOPES: 's', PAWSCOUT_MASTER_KEY: 'x', TURNSTILE_SECRET: 'turnstile-secret', RESEND_API_KEY: 'resend-key',
    ...overrides
  } as unknown as Env;
}

/** URL-routing fake fetch: Turnstile siteverify, Cloudflare DoH, and Resend
 *  are the only three outbound calls the happy path makes. */
function fakeFetch(opts: { turnstileOk?: boolean; mxOk?: boolean; dohFail?: boolean; resendOk?: boolean; calls?: string[] } = {}): typeof fetch {
  const { turnstileOk = true, mxOk = true, dohFail = false, resendOk = true, calls } = opts;
  return (async (url: RequestInfo | URL) => {
    const u = String(url);
    calls?.push(u);
    if (u.includes('challenges.cloudflare.com/turnstile')) {
      return new Response(JSON.stringify({ success: turnstileOk }), { status: 200 });
    }
    if (u.includes('cloudflare-dns.com/dns-query')) {
      if (dohFail) return new Response('', { status: 500 });
      return new Response(JSON.stringify({ Status: 0, Answer: mxOk ? [{ type: 15, data: 'mx.example.com' }] : [] }), { status: 200 });
    }
    if (u.includes('api.resend.com')) {
      return resendOk
        ? new Response(JSON.stringify({ id: 'em_1' }), { status: 200 })
        : new Response(JSON.stringify({ message: 'send failed' }), { status: 500 });
    }
    throw new Error(`unexpected fetch in test: ${u}`);
  }) as unknown as typeof fetch;
}

const NOW = 2_000_000_000_000;

async function validFields(overrides: Partial<ApplyFields> = {}, nowMs = NOW): Promise<ApplyFields> {
  const ts = await signTimestamp(nowMs - MIN_SUBMIT_MS - 1000, SECRET);
  return {
    name: 'Jane Doe', email: 'jane@example.com', channel_url: 'https://mypetblog.com/reviews',
    audience: 'A pet-focused blog with about 5000 monthly readers interested in dog care.',
    plan: 'I will write a review post and share it across my newsletter and social channels.',
    terms: 'on', apaff_hp: '', ts, 'cf-turnstile-response': 'tok',
    ...overrides
  };
}

describe('mxExists', () => {
  it('reports MX presence on a normal DoH response', async () => {
    expect(await mxExists('example.com', fakeFetch({ mxOk: true }))).toEqual({ exists: true, failOpen: false });
  });
  it('reports no MX (not fail-open) when DoH answers cleanly with none', async () => {
    expect(await mxExists('example.com', fakeFetch({ mxOk: false }))).toEqual({ exists: false, failOpen: false });
  });
  it('fails OPEN on a DoH outage', async () => {
    expect(await mxExists('example.com', fakeFetch({ dohFail: true }))).toEqual({ exists: true, failOpen: true });
  });
  it('fails OPEN on a network throw', async () => {
    const throwing = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
    expect(await mxExists('example.com', throwing)).toEqual({ exists: true, failOpen: true });
  });
});

describe('verifyTurnstile', () => {
  it('accepts a successful verification', async () => {
    expect(await verifyTurnstile('tok', 's', '1.2.3.4', fakeFetch({ turnstileOk: true }))).toBe(true);
  });
  it('rejects a failed verification', async () => {
    expect(await verifyTurnstile('tok', 's', '1.2.3.4', fakeFetch({ turnstileOk: false }))).toBe(false);
  });
  it('rejects an empty token without calling out', async () => {
    const calls: string[] = [];
    expect(await verifyTurnstile('', 's', '1.2.3.4', fakeFetch({ calls }))).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe('handleAffiliateApply: dark by default', () => {
  it('refuses when selfServe.enabled is false', async () => {
    const fields = await validFields();
    const r = await handleAffiliateApply({ store: store(), cfg: DISABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r).toEqual({ status: 200, body: { ok: false, error: 'Applications are not currently open.' } });
    expect(await store().applicationByEmail('jane@example.com')).toBeNull();
  });

  it('refuses when cfg.selfServe is entirely absent (the real, unwired production path)', async () => {
    const cfg: TenantConfig = { ...ENABLED_CFG, selfServe: undefined };
    const fields = await validFields();
    const r = await handleAffiliateApply({ store: store(), cfg, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r.body.ok).toBe(false);
  });
});

describe('handleAffiliateApply: Turnstile', () => {
  it('HARD-FAILS (never silently skips) when TURNSTILE_SECRET is unset and selfServe.enabled is true', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fields = await validFields();
    const calls: string[] = [];
    const r = await handleAffiliateApply({
      store: store(), cfg: ENABLED_CFG, env: baseEnv({ TURNSTILE_SECRET: undefined }), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch({ calls })
    });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0][0])).toContain('TURNSTILE_SECRET');
    expect(calls).toHaveLength(0); // never even attempted a Turnstile call
    expect(await store().applicationByEmail('jane@example.com')).toBeNull();
    errSpy.mockRestore();
  });

  it('rejects an invalid Turnstile token as a normal (non-uniform) error', async () => {
    const fields = await validFields();
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch({ turnstileOk: false }) });
    expect(r.body.ok).toBe(false);
    expect(await store().applicationByEmail('jane@example.com')).toBeNull();
  });
});

describe('handleAffiliateApply: honeypot + timestamp (silent reject)', () => {
  it('a filled honeypot returns the SAME body as a real success, with nothing recorded', async () => {
    const fields = await validFields({ apaff_hp: 'http://spam.example' });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r).toEqual({ status: 200, body: { ok: true, message: GENERIC_APPLY_MESSAGE } });
    expect(await store().applicationByEmail('jane@example.com')).toBeNull();
  });

  it('a too-fast submit (under the 3s minimum) is silently rejected the same way', async () => {
    const ts = await signTimestamp(NOW - 500, SECRET); // 0.5s ago, under MIN_SUBMIT_MS
    const fields = await validFields({ ts });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r).toEqual({ status: 200, body: { ok: true, message: GENERIC_APPLY_MESSAGE } });
    expect(await store().applicationByEmail('jane@example.com')).toBeNull();
  });

  it('a tampered/missing timestamp token is silently rejected', async () => {
    const fields = await validFields({ ts: 'garbage' });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r.body).toEqual({ ok: true, message: GENERIC_APPLY_MESSAGE });
    expect(await store().applicationByEmail('jane@example.com')).toBeNull();
  });

  // Theme agent audit, 2026-11-20: if autofill or a password manager ever
  // fills the hidden field, a real applicant is dropped behind the success
  // dialog. Each silent reject is logged with its reason (no personal data),
  // so a dropped human shows up in Workers Logs instead of nowhere.
  const SILENT: Array<[string, () => Promise<Partial<ApplyFields>>, RegExp]> = [
    ['hidden field filled', async () => ({ apaff_hp: 'x' }), /hidden field/],
    ['too fast', async () => ({ ts: await signTimestamp(NOW - 500, SECRET) }), /too fast/],
    ['bad timestamp', async () => ({ ts: 'garbage' }), /timestamp/]
  ];
  for (const [label, overrides, says] of SILENT) {
    it('logs a silent reject (' + label + ') with its reason and nothing personal', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fields = await validFields(await overrides());
      await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
      const lines = warn.mock.calls.map((c) => String(c[0]));
      const hit = lines.find((l) => l.includes('silent reject'));
      expect(hit, lines.join('\n')).toBeTruthy();
      expect(hit).toMatch(says);
      expect(hit).not.toContain('jane');
      expect(hit).not.toContain('1.1.1.1');
    });
  }

  it('the old honeypot name is no longer the hidden field', async () => {
    const r = await handleAffiliateApply({
      store: store(), cfg: ENABLED_CFG, env: baseEnv(), ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch(),
      fields: { ...(await validFields()), website: 'https://janes-homepage.example' } as ApplyFields
    });
    expect(r.body.ok).toBe(true);
    expect((await store().applicationByEmail('jane@example.com'))?.stage).toBe('submitted');
  });
});

// Theme agent audit, 2026-11-20: creators type their link the way they see
// it ("instagram.com/name"), and the form now takes that as text.
describe('handleAffiliateApply: the channel link as creators type it', () => {
  const run = async (channel_url: string) =>
    handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields: await validFields({ channel_url }), ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });

  it('a link without https:// is accepted and stored with it', async () => {
    expect((await run('instagram.com/janedoe')).body.ok).toBe(true);
    expect((await store().applicationByEmail('jane@example.com'))?.channel_url).toBe('https://instagram.com/janedoe');
  });

  it('a handle, a bare word or another scheme is refused with an example of what works', async () => {
    for (const raw of ['@janedoe', 'janedoe', 'javascript:alert(1)', 'https://@janedoe']) {
      const r = await run(raw);
      expect(r.body, raw).toMatchObject({ ok: false, field: 'channel_url' });
      expect(r.body.error, raw).toContain('channel URL');
      expect(r.body.error, raw).toContain('instagram.com/yourname');
    }
  });
});

describe('handleAffiliateApply: field validation', () => {
  it('rejects a missing required field with a distinguishable error', async () => {
    const fields = await validFields({ name: '' });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('name');
  });
});

describe('handleAffiliateApply: email gates', () => {
  it('rejects invalid email syntax', async () => {
    const fields = await validFields({ email: 'not-an-email' });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r.body.ok).toBe(false);
  });

  it('rejects a disposable email domain', async () => {
    const fields = await validFields({ email: 'bob@mailinator.com' });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r.body.ok).toBe(false);
    expect(await store().applicationByEmail('bob@mailinator.com')).toBeNull();
  });

  it('rejects when DoH cleanly reports no MX records', async () => {
    const fields = await validFields({ email: 'nomx@example.com' });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch({ mxOk: false }) });
    expect(r.body.ok).toBe(false);
    expect(await store().applicationByEmail('nomx@example.com')).toBeNull();
  });

  it('fails OPEN on a DoH outage: admits the application and flags doh_failopen', async () => {
    const fields = await validFields({ email: 'carol@example.com' });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '9.9.9.9', nowMs: NOW, fetchImpl: fakeFetch({ dohFail: true }) });
    expect(r.body).toEqual({ ok: true, message: GENERIC_APPLY_MESSAGE });
    const row = await store().applicationByEmail('carol@example.com');
    expect(row).not.toBeNull();
    expect(JSON.parse(row!.flags_json ?? '{}')).toEqual({ doh_failopen: true });
  });
});

describe('handleAffiliateApply: channel URL gates', () => {
  it('rejects an unparseable / non-http(s) channel URL', async () => {
    const fields = await validFields({ channel_url: 'not a url' });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r.body.ok).toBe(false);
  });

  it('rejects a coupon/deal/cashback host', async () => {
    const fields = await validFields({ channel_url: 'https://www.retailmenot.com/some-page', email: 'coupon-applicant@example.com' });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r.body.ok).toBe(false);
    expect(await store().applicationByEmail('coupon-applicant@example.com')).toBeNull();
  });

  it('rejects a channel already registered to another application', async () => {
    const s = store();
    await s.insertApplication({ email: 'first@example.com', channelUrl: 'https://takenblog.com/x', stage: 'submitted' });
    const fields = await validFields({ channel_url: 'https://takenblog.com/y', email: 'second@example.com' });
    const r = await handleAffiliateApply({ store: s, cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r.body.ok).toBe(false);
    expect(await s.applicationByEmail('second@example.com')).toBeNull();
  });
});

// Production, 2026-11-20: the dedupe matched on the host alone, and one
// facebook.com application was on file, so every later Facebook creator was
// told "This channel is already linked to another application."
describe('handleAffiliateApply: one channel is one account, not one platform', () => {
  const apply = async (s: TenantStore, email: string, channel_url: string, ip: string) =>
    handleAffiliateApply({ store: s, cfg: ENABLED_CFG, env: baseEnv(), fields: await validFields({ email, channel_url }), ip, nowMs: NOW, fetchImpl: fakeFetch() });

  it('a second creator on the same platform is admitted', async () => {
    const s = store();
    expect((await apply(s, 'alice@example.com', 'https://www.facebook.com/alicedogs', '1.1.1.1')).body.ok).toBe(true);
    const bob = await apply(s, 'bob@example.com', 'https://facebook.com/bobcats', '2.2.2.2');
    expect(bob.body).toEqual({ ok: true, message: GENERIC_APPLY_MESSAGE });
    expect((await s.applicationByEmail('bob@example.com'))?.stage).toBe('submitted');
  });

  it('the same account under another email, in another form of the link, is still already linked', async () => {
    const s = store();
    expect((await apply(s, 'alice@example.com', 'https://instagram.com/alice', '1.1.1.1')).body.ok).toBe(true);
    const again = await apply(s, 'alice.other@example.com', 'https://www.instagram.com/Alice/?hl=en', '2.2.2.2');
    expect(again.body).toMatchObject({ ok: false, field: 'channel_url' });
    expect(again.body.error).toContain('already linked');
  });

  it('finds the account however the stored link was spelled (the lookup is never narrower than the key)', async () => {
    const s = store();
    await s.insertApplication({ email: 'first@example.com', channelUrl: 'https://twitter.com/%41lice', stage: 'submitted' });
    const r = await apply(s, 'second@example.com', 'https://x.com/alice', '1.1.1.1');
    expect(r.body).toMatchObject({ ok: false, field: 'channel_url' });
  });

  it('stores the parsed form of the link', async () => {
    const s = store();
    expect((await apply(s, 'jane@example.com', 'https://WWW.Example.com/Reviews', '1.1.1.1')).body.ok).toBe(true);
    expect((await s.applicationByEmail('jane@example.com'))?.channel_url).toBe('https://www.example.com/Reviews');
  });

  it('an account whose name contains another one is a different channel', async () => {
    const s = store();
    expect((await apply(s, 'al@example.com', 'https://instagram.com/al', '1.1.1.1')).body.ok).toBe(true);
    expect((await apply(s, 'alice@example.com', 'https://instagram.com/alice', '2.2.2.2')).body.ok).toBe(true);
  });

  it('a site whose host merely contains a registered one is a different channel', async () => {
    const s = store();
    await s.insertApplication({ email: 'first@example.com', channelUrl: 'https://notexample.com/x', stage: 'submitted' });
    expect((await apply(s, 'second@example.com', 'https://example.com/x', '1.1.1.1')).body.ok).toBe(true);
  });

  it('a platform link with no account in it asks for the applicant\'s own channel', async () => {
    const r = await apply(store(), 'jane@example.com', 'https://www.instagram.com/', '1.1.1.1');
    expect(r.body).toMatchObject({ ok: false, field: 'channel_url' });
    expect(r.body.error).toMatch(/your own/);
  });
});

describe('handleAffiliateApply: former-partner gate', () => {
  it('routes a former partner to owner_queue and returns the generic uniform body (no email sent)', async () => {
    const s = store();
    await s.upsertAffiliatePartner({ contactEmail: 'exformer@example.com' }); // no live voucher -> partnerPoolState === 'former'
    expect(await s.partnerPoolState('exformer@example.com')).toBe('former');

    const calls: string[] = [];
    const fields = await validFields({ email: 'exformer@example.com' });
    const r = await handleAffiliateApply({ store: s, cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch({ calls }) });

    expect(r).toEqual({ status: 200, body: { ok: true, message: GENERIC_APPLY_MESSAGE } });
    const row = await s.applicationByEmail('exformer@example.com');
    expect(row).not.toBeNull();
    expect(row!.stage).toBe('owner_queue');
    expect(calls.some((u) => u.includes('api.resend.com'))).toBe(false); // never auto-approve later - no magic link issued
  });
});

describe('handleAffiliateApply: dedupe uniformity (no enumeration)', () => {
  // channelUrlRegistered() matches a submitter's OWN prior application/partner
  // row too (it is a loose global dedupe, not scoped to "someone else's"), so
  // every fixture here deliberately carries the SAME channel_url the
  // resubmission's fields also send - this is what a real "I didn't get the
  // email, let me try again" retry looks like. Without this, the channel gate
  // would shadow the dedupe branches and this test would pass for the wrong
  // reason (a prior, buggy version of apply.ts ran the channel-registered
  // check before the email-keyed dedupe decision and rejected every one of
  // these as "channel already linked" instead of reaching the uniform body).
  const SHARED_CHANNEL = 'https://mypetblog.com/reviews';

  it('live partner, mid-application, and new applicant ALL return the exact same body', async () => {
    const s = store();

    // Live partner: a partner row with a currently-live voucher AND the same
    // channel_url the resubmission below will send.
    const partnerId = await s.upsertAffiliatePartner({ contactEmail: 'livepartner@example.com', channelUrl: SHARED_CHANNEL });
    await s.createAffiliateVoucher({ partnerId, code: 'LIVE10', pctOff: 10, commissionPct: 2, endsAt: '2099-01-01T00:00:00.000Z' });
    expect(await s.partnerPoolState('livepartner@example.com')).toBe('live');

    // Mid-application: an existing 'submitted' application with that same channel_url.
    await s.insertApplication({ email: 'midapp@example.com', channelUrl: SHARED_CHANNEL, stage: 'submitted' });

    const liveCalls: string[] = [];
    const midCalls: string[] = [];
    const newCalls: string[] = [];

    const liveRes = await handleAffiliateApply({
      store: s, cfg: ENABLED_CFG, env: baseEnv(), ip: '1.1.1.1', nowMs: NOW,
      fields: await validFields({ email: 'livepartner@example.com', channel_url: SHARED_CHANNEL }), fetchImpl: fakeFetch({ calls: liveCalls })
    });
    const midRes = await handleAffiliateApply({
      store: s, cfg: ENABLED_CFG, env: baseEnv(), ip: '2.2.2.2', nowMs: NOW,
      fields: await validFields({ email: 'midapp@example.com', channel_url: SHARED_CHANNEL }), fetchImpl: fakeFetch({ calls: midCalls })
    });
    // Brand-new applicant with their OWN, genuinely unclaimed channel - NOT
    // SHARED_CHANNEL, which is deliberately already claimed by the live
    // partner and the mid-application fixtures above (two different people
    // can't both own the same channel; that collision is a real, distinct
    // rejection this test does not exercise).
    const newRes = await handleAffiliateApply({
      store: s, cfg: ENABLED_CFG, env: baseEnv(), ip: '3.3.3.3', nowMs: NOW,
      fields: await validFields({ email: 'brandnew@example.com', channel_url: 'https://a-totally-different-blog.example' }),
      fetchImpl: fakeFetch({ calls: newCalls })
    });

    expect(liveRes).toEqual({ status: 200, body: { ok: true, message: GENERIC_APPLY_MESSAGE } });
    expect(midRes).toEqual(liveRes);
    expect(newRes).toEqual(liveRes);

    // Each branch still sent exactly one differentiated email under the hood.
    expect(liveCalls.filter((u) => u.includes('api.resend.com'))).toHaveLength(1);
    expect(midCalls.filter((u) => u.includes('api.resend.com'))).toHaveLength(1);
    expect(newCalls.filter((u) => u.includes('api.resend.com'))).toHaveLength(1);

    // The mid-application case did NOT create a second application row.
    const allForMid = await s.applicationByEmail('midapp@example.com');
    expect(allForMid?.stage).toBe('submitted');
  });

  it('an end-to-end resubmission (same email, same channel) reaches the resend path, not "channel already linked"', async () => {
    // The discriminating regression test: drive the FIRST submission through
    // the real handler (so the application's channel_url is populated
    // exactly the way production does it), then resubmit with the identical
    // email + channel a safe distance past the resend cooldown.
    const s = store();
    const t0 = Date.now();
    const first = await handleAffiliateApply({
      store: s, cfg: ENABLED_CFG, env: baseEnv(), ip: '10.10.10.10', nowMs: t0,
      fields: await validFields({ email: 'retry@example.com', channel_url: SHARED_CHANNEL }, t0), fetchImpl: fakeFetch()
    });
    expect(first.body).toEqual({ ok: true, message: GENERIC_APPLY_MESSAGE });
    const afterFirst = await s.applicationByEmail('retry@example.com');
    expect(afterFirst?.stage).toBe('submitted');
    expect(afterFirst?.channel_url).toBe(SHARED_CHANNEL);

    const t1 = t0 + RESEND_COOLDOWN_MS + 1000;
    const calls: string[] = [];
    const second = await handleAffiliateApply({
      store: s, cfg: ENABLED_CFG, env: baseEnv(), ip: '10.10.10.10', nowMs: t1,
      fields: await validFields({ email: 'retry@example.com', channel_url: SHARED_CHANNEL }, t1), fetchImpl: fakeFetch({ calls })
    });
    // Must be the uniform GENERIC_OK (mid-application resend), never the
    // distinguishable "This channel is already linked" error.
    expect(second.body).toEqual({ ok: true, message: GENERIC_APPLY_MESSAGE });
    expect(second.body.error).toBeUndefined();
    expect(calls.filter((u) => u.includes('api.resend.com'))).toHaveLength(1); // the resend actually fired
    // Still exactly one application row for this email - no duplicate created.
    const stillOne = await s.applicationByEmail('retry@example.com');
    expect(stillOne?.id).toBe(afterFirst!.id);
  });

  it('a resubmission after a TERMINAL stage (declined) reaches the uniform body, not the channel-registered oracle', async () => {
    // Regression for the latent enumeration oracle flagged in the security
    // review of cd596b2: when the existing row is in a TERMINAL stage
    // (approved/declined/deflected), apply.ts's step 7 deliberately falls
    // through and treats the submission as a brand-new application (someone's
    // circumstances may have changed), then step 8 runs
    // channelUrlRegistered(host). That check does a global LIKE match across
    // affiliate_partners.channel_url AND affiliate_applications.channel_url
    // with no owner/stage filter, so - without excludeEmail - it matches the
    // submitter's OWN prior terminal row and returns the distinguishable
    // `{ok:false, error:'This channel is already linked to another
    // application.'}` body instead of the uniform GENERIC_OK. That is itself
    // a body-level enumeration oracle: an attacker whose earlier application
    // was declined could tell their email+channel combination is already
    // known to the system. Task 3 only ever writes 'submitted'/'owner_queue'
    // stages, so this was latent (unreachable) at the time of that commit,
    // but becomes live the moment any later stage (judging/review) writes a
    // terminal stage - this test seeds one directly to prove the gate itself
    // is closed regardless of what writes the terminal row.
    const s = store();
    await s.insertApplication({ email: 'declined@example.com', channelUrl: SHARED_CHANNEL, stage: 'declined' });

    const calls: string[] = [];
    const r = await handleAffiliateApply({
      store: s, cfg: ENABLED_CFG, env: baseEnv(), ip: '11.11.11.11', nowMs: NOW,
      fields: await validFields({ email: 'declined@example.com', channel_url: SHARED_CHANNEL }, NOW),
      fetchImpl: fakeFetch({ calls })
    });

    expect(r.body).toEqual({ ok: true, message: GENERIC_APPLY_MESSAGE });
    expect(r.body.error).toBeUndefined();
    // A genuinely new application row was created (terminal -> treated as a
    // fresh applicant), not silently rejected as "already linked" to itself.
    const row = await s.applicationByEmail('declined@example.com');
    expect(row?.stage).toBe('submitted');
    expect(calls.filter((u) => u.includes('api.resend.com'))).toHaveLength(1);
  });

  it('a resubmission within the resend cooldown does not send a second email', async () => {
    const s = store();
    await s.insertApplication({ email: 'cooldown@example.com', channelUrl: SHARED_CHANNEL, stage: 'submitted' }); // stamps updated_at with the real wall clock
    const now = Date.now(); // must be close to the row's real updated_at for the cooldown window to apply
    const calls: string[] = [];
    const r = await handleAffiliateApply({
      store: s, cfg: ENABLED_CFG, env: baseEnv(), ip: '4.4.4.4', nowMs: now,
      fields: await validFields({ email: 'cooldown@example.com', channel_url: SHARED_CHANNEL }, now), fetchImpl: fakeFetch({ calls })
    });
    expect(r.body).toEqual({ ok: true, message: GENERIC_APPLY_MESSAGE });
    expect(calls.filter((u) => u.includes('api.resend.com'))).toHaveLength(0);
  });
});

describe('handleAffiliateApply: rate limits (uniform response)', () => {
  // insertApplication always stamps created_at with the REAL wall clock (no
  // override param), so these tests use the real Date.now() as "now" too -
  // the fixed-future NOW constant used elsewhere is fine for gate tests that
  // never compare against a stored created_at/updated_at, but the 24h
  // countApplicationsToday window needs the seeded rows to actually fall
  // inside it.
  it('an IP over its daily cap gets the generic body with no new application created', async () => {
    const s = store();
    const now = Date.now();
    const ip = '77.77.77.77';
    // Minor fix (2026-07-13 final review): ip_hash is now a KEYED HMAC
    // (hmacHex(ip, SHOPIFY_API_SECRET)), not a bare SHA-256 - a raw hash of
    // an IP is brute-forceable offline back to the plaintext address across
    // the whole IPv4 space. baseEnv()'s SHOPIFY_API_SECRET is SECRET.
    const ipHash = await hmacHex(ip, SECRET);
    for (let i = 0; i < 5; i++) {
      await s.insertApplication({ email: `bulk${i}@example.com`, stage: 'submitted', ipHash });
    }
    const calls: string[] = [];
    const fields = await validFields({ email: 'onemore@example.com' }, now);
    const r = await handleAffiliateApply({ store: s, cfg: ENABLED_CFG, env: baseEnv(), fields, ip, nowMs: now, fetchImpl: fakeFetch({ calls }) });
    expect(r).toEqual({ status: 200, body: { ok: true, message: GENERIC_APPLY_MESSAGE } });
    expect(await s.applicationByEmail('onemore@example.com')).toBeNull();
    expect(calls.filter((u) => u.includes('api.resend.com'))).toHaveLength(0);
  });

  it('a non-mainstream email domain over its daily cap is blocked; a mainstream domain at the same count is not', async () => {
    const s = store();
    const now = Date.now();
    for (let i = 0; i < 8; i++) {
      await s.insertApplication({ email: `bulk${i}@nichehost.com`, stage: 'submitted', ipHash: `unrelated-ip-${i}` });
    }
    const blockedFields = await validFields({ email: 'newperson@nichehost.com' }, now);
    const blocked = await handleAffiliateApply({ store: s, cfg: ENABLED_CFG, env: baseEnv(), fields: blockedFields, ip: '5.5.5.5', nowMs: now, fetchImpl: fakeFetch() });
    expect(blocked.body).toEqual({ ok: true, message: GENERIC_APPLY_MESSAGE });
    expect(await s.applicationByEmail('newperson@nichehost.com')).toBeNull();

    for (let i = 0; i < 8; i++) {
      await s.insertApplication({ email: `bulk${i}@gmail.com`, stage: 'submitted', ipHash: `unrelated-gmail-ip-${i}` });
    }
    const gmailFields = await validFields({ email: 'newperson@gmail.com' }, now);
    const admitted = await handleAffiliateApply({ store: s, cfg: ENABLED_CFG, env: baseEnv(), fields: gmailFields, ip: '6.6.6.6', nowMs: now, fetchImpl: fakeFetch() });
    expect(admitted.body).toEqual({ ok: true, message: GENERIC_APPLY_MESSAGE });
    expect(await s.applicationByEmail('newperson@gmail.com')).not.toBeNull();
  });
});

describe('handleAffiliateApply: happy path', () => {
  it('inserts a submitted application, issues a verify token, and sends exactly one email', async () => {
    const s = store();
    const calls: string[] = [];
    const fields = await validFields({ email: 'dana@example.com', name: 'Dana' });
    const r = await handleAffiliateApply({ store: s, cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '8.8.8.8', nowMs: NOW, fetchImpl: fakeFetch({ calls }) });

    expect(r).toEqual({ status: 200, body: { ok: true, message: GENERIC_APPLY_MESSAGE } });

    const row = await s.applicationByEmail('dana@example.com');
    expect(row).not.toBeNull();
    expect(row!.stage).toBe('submitted');
    expect(row!.name).toBe('Dana');
    expect(row!.channel_url).toBe('https://mypetblog.com/reviews');

    const resendCalls = calls.filter((u) => u.includes('api.resend.com'));
    expect(resendCalls).toHaveLength(1);
    const turnstileCalls = calls.filter((u) => u.includes('challenges.cloudflare.com'));
    expect(turnstileCalls).toHaveLength(1);
    const dohCalls = calls.filter((u) => u.includes('cloudflare-dns.com'));
    expect(dohCalls).toHaveLength(1);
  });

  // Minor fix (2026-07-13 final review): ip_hash is a keyed HMAC now, not a
  // bare (brute-forceable) SHA-256 of the raw IP.
  it('stores ip_hash as HMAC(ip, SHOPIFY_API_SECRET), not a bare SHA-256', async () => {
    const s = store();
    const ip = '9.9.9.9';
    const fields = await validFields({ email: 'iphash@example.com' });
    await handleAffiliateApply({ store: s, cfg: ENABLED_CFG, env: baseEnv(), fields, ip, nowMs: NOW, fetchImpl: fakeFetch() });

    const row = await s.applicationByEmail('iphash@example.com');
    expect(row?.ip_hash).toBe(await hmacHex(ip, SECRET));
    const bareSha256Buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
    const bareSha256 = [...new Uint8Array(bareSha256Buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(row?.ip_hash).not.toBe(bareSha256);
  });
});

describe('renderApplyForm', () => {
  it('renders the dark-state page when selfServe.enabled is false', async () => {
    const html = await renderApplyForm(DISABLED_CFG, baseEnv(), NOW);
    expect(html).toContain('not currently open');
    // No Turnstile WIDGET or script on the dark page. Assert on the element
    // attribute + script host, not the class name - the shared stylesheet
    // (pages.ts LIQUID_STYLE) legitimately mentions `.cf-turnstile` in a CSS
    // selector on every page, so a bare class-name substring proves nothing.
    expect(html).not.toContain('data-sitekey');
    expect(html).not.toContain('challenges.cloudflare.com');
  });

  it('renders the form with the Turnstile widget, the honeypot field, and a signed timestamp', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    expect(html).toContain('class="cf-turnstile"');
    expect(html).toContain('name="apaff_hp"');
    expect(html).toContain('name="ts"');
    expect(html).toContain('name="terms"');
    const match = html.match(/name="ts" value="([^"]+)"/);
    expect(match).toBeTruthy();
    const [tsMs] = match![1].split('.');
    expect(Number(tsMs)).toBe(NOW);
  });

  // Fix 5 (2026-07-13 final review): a plain <form method="post"> with no JS
  // navigated the applicant's browser straight to the POST route's raw JSON
  // body ({"ok":true,...}). The form now carries an id, a result container,
  // an inline interceptor script, and a <noscript> fallback - WITHOUT
  // changing the POST route's own JSON contract (the App Proxy needs 200
  // {ok}; tests/affiliate-apply.test.ts's HTTP-level POST tests already cover
  // that unchanged contract).
  it('carries a submit-interceptor script, a result container, and a <noscript> fallback (no raw-JSON navigation)', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    expect(html).toContain('id="applyForm"');
    expect(html).toContain('id="applyResult"');
    expect(html).toContain('<noscript>');
    // The interceptor: prevents the default navigation, POSTs via fetch, and
    // reads body.ok / body.error (success has its own dialog) - never lets the browser
    // navigate to the raw JSON response.
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
    expect(scripts.length).toBeGreaterThan(0);
    const body = scripts.join('\n');
    expect(body).toContain('preventDefault');
    expect(body).toContain("addEventListener('submit'");
    expect(body).toContain('body.ok');
    expect(body).toContain('body.error');
    // No backticks/${} in the emitted script (this repo's console/browser-JS
    // convention - see src/console/page.ts) - plain string concatenation only.
    expect(body).not.toContain('`');
    expect(body).not.toMatch(/\$\{/);
    // Syntactically valid JS (same guard tests/console.test.ts applies to
    // src/console/page.ts's own inline script).
    for (const s of scripts) {
      expect(() => new Function('return (async function(){' + s + '\n})')).not.toThrow();
    }
  });

  it('the dark-state page carries no interceptor script (no form to intercept)', async () => {
    const html = await renderApplyForm(DISABLED_CFG, baseEnv(), NOW);
    expect(html).not.toContain('id="applyForm"');
    expect(html).not.toContain('<script>');
  });

  it('links the terms checkbox to /apps/pawscout/affiliate/terms', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    expect(html).toContain('href="/apps/pawscout/affiliate/terms"');
  });

  // Liquid-fragment contract (2026-07-13 redesign): these pages are served as
  // Content-Type: application/liquid, so Shopify renders them INSIDE the live
  // theme layout. Two invariants follow: (1) they must be BODY FRAGMENTS (a
  // nested <!doctype>/<html> inside the theme layout would be broken markup),
  // and (2) they must contain NO Liquid tags - Shopify would EXECUTE `{{ }}`/
  // `{% %}` in the storefront context, so their absence is a security
  // invariant, not a style choice (see src/affiliate/pages.ts).
  it('renders Liquid-safe body fragments in every state (no doctype, no Liquid tags)', async () => {
    const fragments = [
      await renderApplyForm(ENABLED_CFG, baseEnv(), NOW),
      await renderApplyForm(DISABLED_CFG, baseEnv(), NOW),
      await renderApplyForm(DISABLED_CFG, baseEnv(), NOW, { preview: true }),
      renderTermsPage(ENABLED_CFG),
    ];
    for (const html of fragments) {
      expect(html).not.toContain('<!doctype');
      expect(html).not.toContain('<html');
      expect(html).not.toContain('{{');
      expect(html).not.toContain('{%');
    }
  });

  // ?preview=1: the owner can see the real form while the funnel is dark.
  // Banner assertions target the element markup / copy, never the bare class
  // name (which the shared stylesheet mentions on every page - see above).
  it('preview renders the real form when disabled, with a preview banner; POST stays gated elsewhere', async () => {
    const html = await renderApplyForm(DISABLED_CFG, baseEnv(), NOW, { preview: true });
    expect(html).toContain('id="applyForm"');
    expect(html).toContain('data-sitekey');
    expect(html).toContain('<p class="apaff-preview">');
    expect(html).toContain('not open to the public yet');
  });

  it('preview banner is absent when the funnel is genuinely enabled', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW, { preview: true });
    expect(html).toContain('id="applyForm"');
    expect(html).not.toContain('<p class="apaff-preview">');
    expect(html).not.toContain('not open to the public yet');
  });
});

describe('renderTermsPage', () => {
  it('states the real commission/tier/trial figures from src/inbox/partnership.ts, not invented numbers', () => {
    const html = renderTermsPage(ENABLED_CFG);
    expect(html).toContain('2%');   // STANDARD_COMMISSION_PCT
    expect(html).toContain('5%');   // TRIAL_PCT_OFF_DEFAULT and TIER_MAX_PCT
    expect(html).toContain('25 tracked orders in a 30-day window');
    expect(html).toContain('15 times'); // ENABLED_CFG.selfServe.starterUsageLimit
  });

  it('says how partners are paid: PayPal, who pays its fees, and how to give us the address', () => {
    const html = renderTermsPage(ENABLED_CFG);
    expect(html).toMatch(/pay commission by PayPal/);
    expect(html).toMatch(/any PayPal fees are yours to pay/);
    expect(html).toMatch(/Once you are approved, reply to your approval email with your PayPal address/);
  });

  it('reads starterUsageLimit from the passed-in config, not a hardcoded default', () => {
    const custom: TenantConfig = { ...ENABLED_CFG, selfServe: { ...ENABLED_CFG.selfServe!, starterUsageLimit: 42 } };
    const html = renderTermsPage(custom);
    expect(html).toContain('42 times');
  });

  it('falls back to DEFAULT_SELF_SERVE when cfg.selfServe is unset', () => {
    const noSelfServe: TenantConfig = { ...ENABLED_CFG, selfServe: undefined };
    const html = renderTermsPage(noSelfServe);
    expect(html).toContain(`${DEFAULT_SELF_SERVE.starterUsageLimit} times`);
  });

  it('carries no <script> (static informational page)', () => {
    expect(renderTermsPage(ENABLED_CFG)).not.toContain('<script>');
  });
});

// --- HTTP level: app.request + a signed App Proxy signature ---------------
// The real, currently-dark path: proxyCtx() sources cfg via store.getConfig(),
// which DOES now persist selfServe (Task 6 wired the DB column + saveSelfServe),
// but this test seeds the tenant via seedConfig() only, never calling
// saveSelfServe - so selfServe merges to DEFAULT_SELF_SERVE (enabled: false),
// same dark-by-default outcome as before Task 6. These two tests cover
// exactly that untouched-config path. The selfServe.enabled=true scenarios
// above are exercised directly against the exported core
// (handleAffiliateApply/renderApplyForm), per the same dependency-injection
// pattern already used by sendEmail/mxExists/etc.

const PROXY_SECRET = 'shpss_proxy_secret';

async function seedActiveTenant(shop: string): Promise<void> {
  const s = new TenantStore(env.DB, shop);
  await s.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
  await s.seedConfig({
    collectionMap: {}, gates: DEFAULT_GATES, pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM,
    addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12
  });
}

function proxyEnv(): Env {
  return { ...env, SHOPIFY_API_SECRET: PROXY_SECRET } as unknown as Env;
}

async function signedProxyUrl(path: string, extra: Record<string, string> = {}): Promise<string> {
  const params = { shop: SHOP, path_prefix: '/apps/pawscout', timestamp: String(Math.floor(Date.now() / 1000)), ...extra };
  const signature = await signAppProxy(params, PROXY_SECRET);
  const u = new URL(`https://pawscout.example.com${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('signature', signature);
  return u.toString();
}

describe('HTTP level: /proxy/affiliate/apply', () => {
  it('GET rejects a bad/missing proxy signature (no enumeration of the underlying route)', async () => {
    await seedActiveTenant(SHOP);
    const res = await app.request(`https://pawscout.example.com/proxy/affiliate/apply?shop=${SHOP}`, {}, proxyEnv());
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
  });

  it('GET returns the dark-state 200 page as application/liquid (selfServe.enabled defaults false; no saveSelfServe call in this test)', async () => {
    await seedActiveTenant(SHOP);
    const url = await signedProxyUrl('/proxy/affiliate/apply');
    const res = await app.request(url, {}, proxyEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/liquid');
    const html = await res.text();
    expect(html).toContain('not currently open');
  });

  it('POST returns the same dark-state refusal as JSON', async () => {
    await seedActiveTenant(SHOP);
    const url = await signedProxyUrl('/proxy/affiliate/apply');
    const res = await app.request(url, { method: 'POST', body: new URLSearchParams({ name: 'X' }) }, proxyEnv());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body).toEqual({ ok: false, error: 'Applications are not currently open.' });
  });

  // Route-level preview wiring (review finding, 2026-07-13): the three
  // renderApplyForm({preview}) unit tests above bypass src/index.ts entirely,
  // so without these two tests (a) the GET route could silently drop/rename
  // the ?preview=1 read and the owner's review URL would show the dark page
  // with everything still green, and (b) a future edit could wire preview
  // into the POST gate - a public bypass of the dark funnel - that the plain
  // dark POST test above cannot catch.
  it('GET ?preview=1 renders the real form through the route while the funnel is dark', async () => {
    await seedActiveTenant(SHOP);
    const url = await signedProxyUrl('/proxy/affiliate/apply', { preview: '1' });
    const res = await app.request(url, {}, proxyEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/liquid');
    const html = await res.text();
    expect(html).toContain('id="applyForm"');
    expect(html).toContain('<p class="apaff-preview">');
  });

  it('POST with ?preview=1 still returns the dark-state refusal (preview can never unlock submits)', async () => {
    await seedActiveTenant(SHOP);
    const url = await signedProxyUrl('/proxy/affiliate/apply', { preview: '1' });
    const res = await app.request(url, { method: 'POST', body: new URLSearchParams({ name: 'X' }) }, proxyEnv());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body).toEqual({ ok: false, error: 'Applications are not currently open.' });
  });
});

describe('HTTP level: /proxy/affiliate/terms', () => {
  it('GET rejects a bad/missing proxy signature', async () => {
    await seedActiveTenant(SHOP);
    const res = await app.request(`https://pawscout.example.com/proxy/affiliate/terms?shop=${SHOP}`, {}, proxyEnv());
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
  });

  it('GET returns 200 with the real terms content as application/liquid, independent of selfServe.enabled', async () => {
    await seedActiveTenant(SHOP); // seedConfig only - selfServe merges to DEFAULT_SELF_SERVE (enabled: false)
    const url = await signedProxyUrl('/proxy/affiliate/terms');
    const res = await app.request(url, {}, proxyEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/liquid');
    const html = await res.text();
    expect(html).toContain('Partner Program Terms');
    expect(html).not.toContain('not currently open'); // terms are not gated dark like the form
  });
});

// --- HTTP level: fault isolation --------------------------------------------
// Every /proxy/* response MUST be HTTP 200 (Shopify's App Proxy replaces any
// non-2xx response with a generic error page - see /proxy/search and
// /proxy/product's try/catch in src/index.ts). handleAffiliateApply makes
// several raw D1 calls that can throw; the POST route must never let one of
// those escape as an uncaught exception (which Hono's default error handler
// turns into a 500). Reaching a D1 call requires selfServe.enabled=true,
// which the real getConfig() path can't produce yet (see the block comment
// above) - so this test forces it via a getConfig spy that calls through to
// the real implementation and merges in selfServe.enabled=true, then makes
// the FIRST D1 call inside handleAffiliateApply (partnerPoolState) throw.
describe('HTTP level: /proxy/affiliate/apply - fault isolation', () => {
  it('POST returns the uniform GENERIC_OK body, never a 500, when a D1 call inside handleAffiliateApply throws', async () => {
    await seedActiveTenant(SHOP);

    const origGetConfig = TenantStore.prototype.getConfig;
    vi.spyOn(TenantStore.prototype, 'getConfig').mockImplementation(async function (this: TenantStore) {
      const cfg = await origGetConfig.call(this);
      return cfg ? { ...cfg, selfServe: { ...DEFAULT_SELF_SERVE, enabled: true } } : cfg;
    });
    const poolSpy = vi.spyOn(TenantStore.prototype, 'partnerPoolState').mockRejectedValue(new Error('D1 boom'));
    vi.stubGlobal('fetch', fakeFetch({ turnstileOk: true }));

    const nowMs = Date.now();
    const ts = await signTimestamp(nowMs - MIN_SUBMIT_MS - 1000, PROXY_SECRET); // signed with THIS route's SHOPIFY_API_SECRET, not validFields()'s SECRET
    const body = new URLSearchParams({
      name: 'Jane Doe', email: 'jane@example.com', channel_url: 'https://mypetblog.com/reviews',
      audience: 'A pet blog with real readers interested in dog care and grooming tips.',
      plan: 'I will write reviews and share them with my newsletter subscribers.',
      terms: 'on', apaff_hp: '', ts, 'cf-turnstile-response': 'tok'
    });
    const url = await signedProxyUrl('/proxy/affiliate/apply');
    const testEnv = { ...proxyEnv(), TURNSTILE_SECRET: 'test-turnstile-secret' } as unknown as Env;
    const res = await app.request(url, { method: 'POST', body }, testEnv);

    expect(res.status).toBe(200);
    const parsed = (await res.json()) as { ok: boolean; error?: string; message?: string };
    // CRITICAL: identical to the normal uniform success body (GENERIC_OK) -
    // not a distinguishable ok:false error, which would itself be an
    // enumeration/oracle leak (a D1 hiccup must never read differently from
    // a normal "check your email" outcome).
    expect(parsed).toEqual({ ok: true, message: GENERIC_APPLY_MESSAGE });
    // Confirms the throw actually happened INSIDE handleAffiliateApply (not
    // that some earlier gate silently short-circuited for an unrelated reason).
    expect(poolSpy).toHaveBeenCalled();
  });
});

// Theme agent report, relayed by the owner 2026-11-20: a filled form came back
// "Please check the plan field." - an internal key no label shows - for a
// 9-character answer to "How would you promote Active Paw?". Every error a
// field can cause now names the question as the applicant sees it, says what
// is needed, and tells the page which field to mark and focus.
describe('handleAffiliateApply: field errors the applicant can act on', () => {
  const run = async (overrides: Partial<ApplyFields>, fetchImpl: typeof fetch = fakeFetch()) =>
    handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields: await validFields(overrides), ip: '1.1.1.1', nowMs: NOW, fetchImpl });

  it('names the promote question and its minimum for the owner\'s 9-character answer', async () => {
    const r = await run({ audience: 'dog owners', plan: 'blog link' });
    expect(r.body.ok).toBe(false);
    expect(r.body.field).toBe('plan');
    expect(r.body.error).toMatch(/promote Active Paw/);
    expect(r.body.error).toContain(String(APPLY_FIELD_LIMITS.plan.min) + ' ');
    expect(await store().applicationByEmail('jane@example.com')).toBeNull();
  });

  const INVALID: Array<[string, Partial<ApplyFields>, RegExp]> = [
    ['name', { name: '' }, /your name/],
    ['email', { email: '' }, /email address/],
    ['channel_url', { channel_url: '' }, /channel URL/],
    ['audience', { audience: 'short' }, /your audience/],
    ['plan', { plan: 'short' }, /promote Active Paw/],
    ['terms', { terms: undefined }, /Partner Program terms/]
  ];
  for (const [field, overrides, says] of INVALID) {
    it('a bad ' + field + ' gets a message in the form\'s words, never the internal key', async () => {
      const r = await run(overrides);
      expect(r.body).toMatchObject({ ok: false, field });
      expect(r.body.error).toMatch(says);
      expect(r.body.error).not.toMatch(/check the \w+ field/);
      expect(r.body.error).not.toContain('_');
    });
  }

  it('a free-text message is true for too long as well as too short', async () => {
    const tooLong = await run({ plan: 'a'.repeat(APPLY_FIELD_LIMITS.plan.max + 1) });
    expect(tooLong.body.field).toBe('plan');
    expect(tooLong.body.error).toContain(String(APPLY_FIELD_LIMITS.plan.max));
  });

  it('the email gates point at the email field', async () => {
    expect((await run({ email: 'not-an-email' })).body).toMatchObject({ ok: false, field: 'email' });
    expect((await run({ email: 'bob@mailinator.com' })).body).toMatchObject({ ok: false, field: 'email' });
    expect((await run({ email: 'nomx@example.com' }, fakeFetch({ mxOk: false }))).body).toMatchObject({ ok: false, field: 'email' });
  });

  it('the channel gates point at the channel field', async () => {
    expect((await run({ channel_url: 'not a url' })).body).toMatchObject({ ok: false, field: 'channel_url' });
    const channel = 'https://someone-elses-blog.example/reviews';
    const s = store();
    const first = await handleAffiliateApply({
      store: s, cfg: ENABLED_CFG, env: baseEnv(), ip: '2.2.2.2', nowMs: NOW,
      fields: await validFields({ email: 'owner-of-channel@example.com', channel_url: channel }), fetchImpl: fakeFetch()
    });
    expect(first.body.ok).toBe(true);
    const linked = await run({ email: 'someone-else@example.com', channel_url: channel });
    expect(linked.body).toMatchObject({ ok: false, field: 'channel_url' });
    expect(linked.body.error).toContain('already linked');
  });

  it('a failed human check names no field (nothing on the form to fix)', async () => {
    const r = await run({}, fakeFetch({ turnstileOk: false }));
    expect(r.body.ok).toBe(false);
    expect(r.body.field).toBeUndefined();
  });
});

describe('renderApplyForm: the browser states and enforces the server\'s rules', () => {
  const tagOf = (html: string, id: string): string => {
    const m = html.match(new RegExp('<(?:input|textarea)[^>]*id="' + id + '"[^>]*>'));
    expect(m, 'no field with id ' + id).toBeTruthy();
    return m![0];
  };
  const FREE_TEXT: Array<[string, 'audience' | 'plan']> = [['apaff-audience', 'audience'], ['apaff-plan', 'plan']];

  for (const [id, key] of FREE_TEXT) {
    it(id + ' carries the server\'s minimum and maximum and a hint tied to it', async () => {
      const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
      const tag = tagOf(html, id);
      expect(tag).toContain('minlength="' + APPLY_FIELD_LIMITS[key].min + '"');
      expect(tag).toContain('maxlength="' + APPLY_FIELD_LIMITS[key].max + '"');
      const hintId = tag.match(/aria-describedby="([^"]+)"/)?.[1];
      expect(hintId).toBeTruthy();
      const hint = html.match(new RegExp('id="' + hintId + '"[^>]*>([^<]*)<'));
      expect(hint?.[1]).toContain('At least ' + APPLY_FIELD_LIMITS[key].min + ' characters');
    });
  }

  it('the single-line fields carry the server\'s maximums', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    expect(tagOf(html, 'apaff-name')).toContain('maxlength="' + APPLY_FIELD_LIMITS.name.max + '"');
    expect(tagOf(html, 'apaff-email')).toContain('maxlength="' + APPLY_FIELD_LIMITS.email.max + '"');
    expect(tagOf(html, 'apaff-channel')).toContain('maxlength="' + APPLY_FIELD_LIMITS.channel_url.max + '"');
  });

  it('every field the server can name has an element the page can focus', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
    for (const field of [...Object.keys(APPLY_FIELD_LIMITS), 'terms']) {
      const id = script.match(new RegExp(field + ": '([a-z-]+)'"))?.[1];
      expect(id, 'the script maps no id for ' + field).toBeTruthy();
      tagOf(html, id!);
    }
  });

  it('after a failed submit the script marks and focuses the field and resets the human check', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    expect(html).toContain('id="apaff-turnstile"');
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
    expect(script).toContain("turnstile.reset('#apaff-turnstile')");
    expect(script).toContain('body.field');
    expect(script).toContain("'aria-invalid'");
    expect(script).toContain('applyResult');
    expect(script).toContain('.focus()');
    // A spent token is never posted: the script waits for the widget's fresh one.
    expect(script).toContain('cf-turnstile-response');
  });
});

// Theme agent, 2026-11-20 (owner's request): the field edge was --line
// #ded8cf, 1.42:1 on the white card, under WCAG 1.4.11's 3:1, and it is the
// only thing showing where each field is. The form must pass with NO theme
// tokens, so the fallback colour itself is what is measured here.
const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string): number => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

describe('renderApplyForm: field edges are visible without the theme', () => {
  it('every text field and textarea border is at least 3:1 against the card, from its fallback alone', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    const fieldRule = html.match(/\.apaff-form textarea \{[^}]*width: 100%[^}]*\}/)?.[0];
    expect(fieldRule, 'the shared field rule').toBeTruthy();
    const border = fieldRule!.match(/border: 1px solid var\(--([a-z-]+), (#[0-9a-f]{6})\)/);
    expect(border, 'a token border with a hex fallback').toBeTruthy();
    expect(border![1]).toBe('field-line');
    const card = html.match(/\.apaff-card \{[^}]*background: var\(--panel, (#[0-9a-f]{6})\)/)?.[1];
    expect(card).toBe('#ffffff');
    expect(contrast(border![2], card!)).toBeGreaterThanOrEqual(3);
    // The same rule names every text input type the visible form uses.
    const form = html.match(/<form[\s\S]*?<\/form>/)![0];
    const types = new Set([...form.matchAll(/<input[^>]*type="(text|email|url)"/g)].map((m) => m[1]));
    expect(types.size).toBeGreaterThan(0);
    for (const t of types) expect(html).toContain('.apaff-form input[type="' + t + '"]');
  });
});

// Theme agent, 2026-11-20 (owner's request): after a successful application,
// say what to do next in a modal (verify the email, check spam or junk) and
// keep the same instructions on the page once it closes. The POST body stays
// the uniform {ok:true} (no enumeration), so the page cannot know which email,
// if any, went out: the copy gives instructions and never claims a send.
describe('renderApplyForm: a successful submit says what to do next, in a dialog and on the page', () => {
  const dialogOf = (html: string): string => {
    const m = html.match(/<dialog[\s\S]*?<\/dialog>/);
    expect(m, 'no <dialog> in the fragment').toBeTruthy();
    return m![0];
  };
  const noteOf = (html: string): string => {
    const m = html.match(/<div[^>]*id="apaff-done-note"[^>]*>[\s\S]*?<\/div>/);
    expect(m, 'no persistent note in the fragment').toBeTruthy();
    return m![0];
  };
  const textOf = (markup: string): string => markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const scriptOf = (html: string): string => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  const ruleOf = (html: string, selector: string): string => {
    const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = html.match(new RegExp('(?:^|\\n)\\s*' + esc + ' \\{([^}]*)\\}'));
    expect(m, 'no CSS rule for ' + selector).toBeTruthy();
    return m![1];
  };
  const SPAM = "Can't find it? Check your spam or junk folder. It can take a few minutes to arrive.";
  const FALLBACK_ADDRESS = 'sales@activepaw.co.uk';

  it('both name the sender and the link lifetime that the verify email itself uses', async () => {
    const sent: Array<{ from: string; text: string }> = [];
    const base = fakeFetch();
    const capture = (async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('api.resend.com')) {
        const b = JSON.parse(String(init?.body)) as { from: string; text: string };
        sent.push({ from: b.from, text: b.text });
      }
      return base(url, init);
    }) as unknown as typeof fetch;
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields: await validFields(), ip: '1.1.1.1', nowMs: NOW, fetchImpl: capture });
    expect(r.body.ok).toBe(true);
    expect(sent).toHaveLength(1);
    const hours = sent[0].text.match(/within (\d+) hours/)?.[1];
    expect(hours, 'the verify email states a lifetime').toBeTruthy();
    const sender = sent[0].from.match(/^(.*?)\s*<([^>]+)>$/);
    expect(sender, 'the verify email has a named sender').toBeTruthy();
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    for (const block of [dialogOf(html), noteOf(html)]) {
      const text = textOf(block);
      expect(text).toContain('within ' + hours + ' hours');
      expect(text).toContain(sender![1] + ' (' + sender![2] + ')');
    }
  });

  it('both give the spam advice and where to write, and neither claims a send the response cannot confirm', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    for (const block of [dialogOf(html), noteOf(html)]) {
      const text = textOf(block);
      expect(text).toContain(SPAM);
      expect(text).toContain('If nothing arrives, or the address above is wrong, email ' + FALLBACK_ADDRESS);
      expect(block).toContain('href="mailto:' + FALLBACK_ADDRESS + '"');
      expect(text).not.toMatch(/\bwe('ve| have)? sent\b|\bwas sent\b/i);
      // The applicant's own address goes in here, by script, as text.
      expect(block.match(/class="apaff-done-email"/g)).toHaveLength(1);
    }
  });

  it('the dialog is native, named by its heading, described by its message, with one Got it button', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    const d = dialogOf(html);
    const open = d.match(/^<dialog[^>]*>/)![0];
    expect(open).toContain('id="apaff-done"');
    expect(open).toContain('aria-labelledby="apaff-done-title"');
    expect(open).toContain('aria-describedby="apaff-done-msg"');
    expect(open).not.toMatch(/\sopen[\s>=]/);
    expect(d).toContain('<h2 id="apaff-done-title" tabindex="-1">Check your email to finish applying</h2>');
    expect(d).toContain('id="apaff-done-msg"');
    const buttons = d.match(/<button[^>]*>[^<]*<\/button>/g) ?? [];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toContain('type="button"');
    expect(textOf(buttons[0]!)).toBe('Got it');
    // Outside the form, which is hidden on success.
    expect(html.indexOf('<dialog')).toBeGreaterThan(html.indexOf('</form>'));
  });

  it('the note sits where the form was, hidden until success, focusable by script, with the same message', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    const note = noteOf(html);
    const open = note.match(/^<div[^>]*>/)![0];
    expect(open).toMatch(/\shidden[\s>]/);
    expect(open).toContain('tabindex="-1"');
    const at = html.indexOf('id="apaff-done-note"');
    expect(at).toBeGreaterThan(html.indexOf('id="applyResult"'));
    expect(at).toBeLessThan(html.indexOf('<form'));
    expect(textOf(note)).toContain('Check your email to finish applying');
    const msg = d2msg(dialogOf(html));
    expect(textOf(note)).toContain(textOf(msg));
  });

  it('the script opens the dialog only on success, fills the address as text, and hands focus to the note on close', async () => {
    const script = scriptOf(await renderApplyForm(ENABLED_CFG, baseEnv(), NOW));
    expect(script).toContain('showModal()');
    expect(script).toMatch(/typeof \w+\.showModal/);
    expect(script).toContain("getElementById('apaff-done')");
    expect(script).toContain("getElementById('apaff-done-title')");
    expect(script).toContain("getElementById('apaff-done-note')");
    expect(script).toContain("'.apaff-done-email'");
    expect(script).toContain('.textContent = ');
    expect(script).toContain("addEventListener('close'");
    expect(script).not.toContain('innerHTML');
    // No timer anywhere: the dialog never dismisses itself.
    expect(script).not.toMatch(/setTimeout|setInterval/);
    // Success no longer writes into the live region, which would be announced over the dialog.
    expect(script).not.toContain('body.message');
  });

  it('text, button and focus ring pass contrast from their fallbacks alone, and the dialog never shows itself', async () => {
    const html = await renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
    const dlg = ruleOf(html, '.apaff-dialog');
    // A display value here would override the browser's dialog:not([open]) { display: none }.
    expect(dlg).not.toMatch(/display:/);
    expect(dlg).toContain('overflow-y: auto');
    expect(dlg).toMatch(/max-height: calc\(100dvh/);
    const bg = dlg.match(/background: var\(--panel, (#[0-9a-f]{6})\)/)?.[1];
    const ink = dlg.match(/(?:^|;\s*)color: var\(--ink, (#[0-9a-f]{6})\)/)?.[1];
    expect(bg).toBe('#ffffff');
    expect(contrast(ink!, bg!)).toBeGreaterThanOrEqual(4.5);
    const btn = ruleOf(html, '.apaff-dialog-close');
    const btnBg = btn.match(/background: var\(--accent, (#[0-9a-f]{6})\)/)?.[1];
    const btnFg = btn.match(/(?:^|;\s*)color: (#[0-9a-f]{6})/)?.[1];
    expect(contrast(btnFg!, btnBg!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(btnBg!, bg!)).toBeGreaterThanOrEqual(3);
    const ring = ruleOf(html, '.apaff-dialog-close:focus-visible').match(/outline: \d+px solid var\(--ink, (#[0-9a-f]{6})\)/)?.[1];
    expect(contrast(ring!, bg!)).toBeGreaterThanOrEqual(3);
    const link = ruleOf(html, '.apaff-dialog a, .apaff-done-note a').match(/color: var\(--accent-dark, (#[0-9a-f]{6})\)/)?.[1];
    expect(contrast(link!, bg!)).toBeGreaterThanOrEqual(4.5);
    // A long address wraps instead of scrolling the page sideways at 320px.
    expect(ruleOf(html, '.apaff-done-email')).toContain('overflow-wrap: anywhere');
    // Motion only for people who have not asked for less.
    const css = html.match(/<style>[\s\S]*?<\/style>/)![0];
    const animated = css.split('\n').filter((l) => l.includes('animation:'));
    expect(animated.length).toBeGreaterThan(0);
    for (const l of animated) expect(l.trim().startsWith('@media (prefers-reduced-motion: no-preference)')).toBe(true);
  });

  const d2msg = (dialog: string): string => {
    const m = dialog.match(/<div id="apaff-done-msg">[\s\S]*?<\/div>/);
    expect(m, 'no message block in the dialog').toBeTruthy();
    return m![0];
  };
});

// Theme agent audit of the live apply page, 2026-11-20 (owner's request),
// measured read only. Numbers in the test names are the audit's items.
describe('renderApplyForm: the theme agent audit of 2026-11-20', () => {
  const page = () => renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
  const tagOf = (html: string, id: string): string => {
    const m = html.match(new RegExp('<(?:input|textarea)[^>]*id="' + id + '"[^>]*>'));
    expect(m, 'no field with id ' + id).toBeTruthy();
    return m![0];
  };
  const scriptOf = (html: string): string => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  const textOf = (markup: string): string => markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const heroOf = (html: string): string => html.match(/<section class="apaff-hero">[\s\S]*?<\/section>/)![0];
  const ruleOf = (html: string, selector: string): string => {
    const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = html.match(new RegExp('(?:^|\\n)\\s*' + esc + ' \\{([^}]*)\\}'));
    expect(m, 'no CSS rule for ' + selector).toBeTruthy();
    return m![1];
  };
  const FIELDS: Array<['name' | 'email' | 'channel_url' | 'audience' | 'plan' | 'terms', string]> = [
    ['name', 'apaff-name'], ['email', 'apaff-email'], ['channel_url', 'apaff-channel'],
    ['audience', 'apaff-audience'], ['plan', 'apaff-plan'], ['terms', 'apaff-terms']
  ];

  it('1. name, email and channel say what they hold (WCAG 1.3.5), and email and channel are not spell-checked or capitalised', async () => {
    const html = await page();
    expect(tagOf(html, 'apaff-name')).toContain('autocomplete="name"');
    const email = tagOf(html, 'apaff-email');
    for (const a of ['autocomplete="email"', 'spellcheck="false"', 'autocapitalize="off"']) expect(email).toContain(a);
    const channel = tagOf(html, 'apaff-channel');
    for (const a of ['type="text"', 'inputmode="url"', 'autocomplete="url"', 'spellcheck="false"', 'autocapitalize="off"']) expect(channel).toContain(a);
  });

  it('1. the hidden field has a name no autofill knows, and asks password managers to leave it alone', async () => {
    const html = await page();
    expect(html).not.toContain('name="website"');
    const hp = html.match(/<input[^>]*name="apaff_hp"[^>]*>/)?.[0];
    expect(hp, 'the hidden field').toBeTruthy();
    for (const a of ['autocomplete="off"', 'tabindex="-1"', 'data-1p-ignore', 'data-lpignore="true"', 'data-bwignore', 'data-form-type="other"']) expect(hp).toContain(a);
  });

  it('2. the form comes straight after the hero, which links to it, and how it works comes after the form', async () => {
    const html = await page();
    const hero = heroOf(html);
    expect(hero).toMatch(/<a [^>]*href="#apply"[^>]*>Apply now<\/a>/);
    const apply = html.indexOf('id="apply"');
    expect(apply).toBeGreaterThan(-1);
    // Nothing to read between the hero and the form's own section tag.
    expect(textOf(html.slice(html.indexOf(hero) + hero.length, html.lastIndexOf('<', apply)))).toBe('');
    expect(html.indexOf('id="apaff-name"')).toBeGreaterThan(apply);
    expect(html.indexOf('id="apaff-name"')).toBeLessThan(html.indexOf('class="apaff-steps"'));
    // The jump target clears the live theme's sticky header stack (124px on a 390px phone).
    const margin = Number(ruleOf(html, '.apaff-apply').match(/scroll-margin-top: (\d+)px/)?.[1]);
    expect(margin).toBeGreaterThanOrEqual(124);
  });

  it('3. the channel field says what to type, tied to it', async () => {
    const html = await page();
    const ids = tagOf(html, 'apaff-channel').match(/aria-describedby="([^"]+)"/)?.[1].split(' ') ?? [];
    expect(ids.length).toBeGreaterThan(0);
    const hint = html.match(new RegExp('id="' + ids[0] + '"[^>]*>([^<]*)<'))?.[1];
    expect(hint).toContain('instagram.com/yourname');
  });

  it('4. every field carries the server\'s own message and has an error slot after it', async () => {
    const html = await page();
    for (const [key, id] of FIELDS) {
      expect(tagOf(html, id), id).toContain('data-error="' + applyFieldError(key) + '"');
      expect(html, id).toMatch(new RegExp('<p class="apaff-field-error" id="' + id + '-error" hidden></p>'));
      expect(html.indexOf('id="' + id + '-error"'), id).toBeGreaterThan(html.indexOf('id="' + id + '"'));
    }
    expect(tagOf(html, 'apaff-email')).toContain('data-error-format="Please enter a valid email address."');
  });

  it('4. the script checks every field before it spends the human check, and shows each error under its field', async () => {
    const script = scriptOf(await page());
    expect(script).toContain("setAttribute('novalidate'");
    expect(script).toContain("getAttribute('data-error')");
    expect(script).toContain("'-error'");
    const submit = script.slice(script.indexOf("addEventListener('submit'"));
    expect(submit.indexOf('checkFields(')).toBeGreaterThan(-1);
    expect(submit.indexOf('checkFields(')).toBeLessThan(submit.indexOf('humanToken()'));
  });

  it('4. a field error is read out once, from the field, while the top copy is plain text', async () => {
    const html = await page();
    const summary = html.match(/<p[^>]*id="apaff-error-summary"[^>]*>/)?.[0];
    expect(summary, 'a top summary').toBeTruthy();
    expect(summary).not.toMatch(/aria-live|role=/);
    expect(summary).toMatch(/\shidden[\s>]/);
    expect(html.indexOf('id="apaff-error-summary"')).toBeLessThan(html.indexOf('<form'));
  });

  it('5. says all fields are required, under Apply now', async () => {
    const html = await page();
    const req = html.indexOf('All fields are required.');
    expect(req).toBeGreaterThan(html.indexOf('>Apply now</h2>'));
    expect(req).toBeLessThan(html.indexOf('<form'));
  });

  it('6. headings never skip a level on the way down', async () => {
    const html = await page();
    const levels = [...html.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i++) expect(levels[i], levels.join(',')).toBeLessThanOrEqual(levels[i - 1]! + 1);
    expect(html).toMatch(/<h2[^>]*>How it works<\/h2>/);
  });

  it('7. without JavaScript the page says applying needs it, and hides the form that cannot work', async () => {
    const html = await page();
    const ns = html.match(/<noscript>[\s\S]*?<\/noscript>/)?.[0];
    expect(ns).toBeTruthy();
    expect(ns).not.toMatch(/processed normally|still received/);
    expect(textOf(ns!)).toContain('JavaScript is needed to apply');
    expect(ns).toContain('#applyForm { display: none; }');
  });

  it('7. ...which is true: a submit with no human-check token is refused and nothing is recorded', async () => {
    const { 'cf-turnstile-response': _token, ...noToken } = await validFields();
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields: noToken, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r.body.ok).toBe(false);
    expect(await store().applicationByEmail('jane@example.com')).toBeNull();
  });

  it('8. step 2 describes the real review: a check, sometimes the team, and the outcome by email, with no promised time', async () => {
    const steps = textOf((await page()).match(/<ol class="apaff-steps">[\s\S]*?<\/ol>/)![0]);
    expect(steps).not.toContain('automatically, then by email');
    expect(steps).toMatch(/our team/);
    expect(steps).toMatch(/email you the outcome/);
    expect(steps).not.toMatch(/\bperson\b/);
    expect(steps).not.toMatch(/\d+ (hours?|days?|minutes?)/);
  });

  it('9. the script names the tab', async () => {
    expect(scriptOf(await page())).toContain("document.title = 'Apply to the Partner Program - Active Paw';");
  });

  it('10. no small label above the h1, which names the Partner Program itself; the terms page keeps its label', async () => {
    const hero = heroOf(await page());
    expect(hero).not.toContain('apaff-kicker');
    expect(hero.match(/<h1>([^<]*)<\/h1>/)?.[1]).toContain('Partner Program');
    expect(renderTermsPage(ENABLED_CFG)).toContain('<span class="apaff-kicker">');
  });

  it('11. the questions line links its address', async () => {
    const foot = (await page()).match(/<p class="apaff-foot">[\s\S]*?<\/p>/)![0];
    expect(foot).toContain('<a href="mailto:sales@activepaw.co.uk">sales@activepaw.co.uk</a>');
  });

  it('12. the checkbox is 20px, in the theme accent', async () => {
    const r = ruleOf(await page(), '.apaff-agree input');
    for (const d of ['width: 20px', 'height: 20px', 'accent-color: var(--accent, #d24000)']) expect(r).toContain(d);
  });

  it('14. every fallback colour is the live theme\'s, and white on the accent fallback passes 4.5:1', async () => {
    const css = (await page()).match(/<style>[\s\S]*?<\/style>/)![0];
    expect(css).not.toMatch(/#f05a28|#ba3d1a/i);
    for (const m of css.matchAll(/var\(--accent, (#[0-9a-f]{6})\)/g)) expect(m[1]).toBe('#d24000');
    for (const m of css.matchAll(/var\(--accent-dark, (#[0-9a-f]{6})\)/g)) expect(m[1]).toBe('#b33700');
    expect(contrast('#ffffff', '#d24000')).toBeGreaterThanOrEqual(4.5);
  });

  it('15. the terms link says it opens a new tab', async () => {
    const a = (await page()).match(/<a href="\/apps\/pawscout\/affiliate\/terms"[^>]*>[\s\S]*?<\/a>/)![0];
    expect(a).toContain('target="_blank"');
    expect(a).toContain('<span class="apaff-sr-only"> (opens in a new tab)</span>');
  });

  it('the new text passes contrast from its fallbacks alone', async () => {
    const html = await page();
    const err = ruleOf(html, '.apaff-form .apaff-field-error').match(/color: var\(--accent-dark, (#[0-9a-f]{6})\)/)?.[1];
    expect(contrast(err!, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    const req = ruleOf(html, '.apaff-card .apaff-req').match(/color: var\(--muted, (#[0-9a-f]{6})\)/)?.[1];
    expect(contrast(req!, '#ffffff')).toBeGreaterThanOrEqual(4.5);
  });

  it('a page left open past the form\'s lifetime asks for a reload instead of being dropped behind a success', async () => {
    const script = scriptOf(await page());
    expect(script).toContain(String(TIMESTAMP_MAX_AGE_MS - 10 * 60 * 1000));
    expect(script).toMatch(/reload this page/i);
  });
});

// Theme session report 2026-12-03: "@someone" passed the page's own check and
// was only refused by the server, after the visitor had spent a human check.
describe('affiliate apply page: the channel link is checked before the human check', () => {
  const page = () => renderApplyForm(ENABLED_CFG, baseEnv(), NOW);
  const scriptOf = (html: string): string => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  const tagOf = (html: string, id: string): string => html.match(new RegExp('<input[^>]*id="' + id + '"[^>]*>'))?.[0] ?? '';
  /** The page's own link test, lifted out of the emitted script and run. */
  const clientCheck = async (): Promise<(raw: string) => boolean> => {
    const src = scriptOf(await page()).match(/function channelShapeOk\(raw\) \{[\s\S]*?\n {2}\}/)?.[0];
    expect(src, 'channelShapeOk in the page script').toBeTruthy();
    return new Function(src + '\nreturn channelShapeOk;')() as (raw: string) => boolean;
  };
  const serverAccepts = (raw: string): boolean => {
    const input = normalizeChannelUrl(raw);
    return channelHostAllowed(input).ok && channelKey(input) !== null;
  };
  const REFUSED = ['@someone', 'someone', 'my blog', 'https://@name', 'javascript:alert(1)', 'ftp://mypetblog.com/a', 'http://localhost/x', 'user@mypetblog.com'];
  const ACCEPTED = ['instagram.com/someone', 'https://www.youtube.com/@someone', 'mypetblog.com', '//mypetblog.com/x', 'http://blog.example.co.uk:8080/x', '  tiktok.com/@pawsome  '];

  it('refuses a handle, a bare word or a non-link in the browser, as the server does', async () => {
    const ok = await clientCheck();
    for (const raw of REFUSED) {
      expect(serverAccepts(raw), 'server refuses ' + raw).toBe(false);
      expect(ok(raw), 'page refuses ' + raw).toBe(false);
    }
  });

  it('never refuses a link the server accepts', async () => {
    const ok = await clientCheck();
    for (const raw of ACCEPTED) {
      expect(serverAccepts(raw), 'server accepts ' + raw).toBe(true);
      expect(ok(raw), 'page accepts ' + raw).toBe(true);
    }
  });

  it('shows the server\'s own channel message under the field, before the human check', async () => {
    const html = await page();
    expect(tagOf(html, 'apaff-channel')).toContain('data-error-format="' + CHANNEL_FORMAT_ERROR + '"');
    const script = scriptOf(html);
    const check = script.slice(script.indexOf('function checkFields'), script.indexOf('function humanToken'));
    expect(check).toContain('channelShapeOk(el.value)');
  });

  it('the server answers a handle with that same message', async () => {
    const fields = await validFields({ channel_url: '@someone' });
    const r = await handleAffiliateApply({ store: store(), cfg: ENABLED_CFG, env: baseEnv(), fields, ip: '1.1.1.1', nowMs: NOW, fetchImpl: fakeFetch() });
    expect(r.body).toMatchObject({ ok: false, field: 'channel_url', error: CHANNEL_FORMAT_ERROR });
  });
});
