/// <reference types="@cloudflare/vitest-plugin" />
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';
import { Vault } from '../src/vault';
import { collectSystemStates, type SystemStatesReport } from '../src/system-states';
import { DEFAULT_INBOX, INBOX_LABELS } from '../src/inbox/types';
import { ACTIVE_PAW_COLLECTION_MAP, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL, type Env } from '../src/types';
import { JOB_STAMP_DAILY } from '../src/jobs';
// Raw import resolved at build time (workerd has no fs): the doc that maps
// every state to its authoritative store, pinned to the registry below.
import statesDoc from '../docs/STATES.md?raw';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
const SHOP = 'a.myshopify.com';

async function seed(inboxOver: Record<string, unknown> = {}) {
  const s = new TenantStore(env.DB, SHOP);
  await s.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 'read_products,write_products' });
  const inbox = { ...DEFAULT_INBOX, ...inboxOver };
  await s.seedConfig({
    collectionMap: ACTIVE_PAW_COLLECTION_MAP, gates: { popularityFloor: 1, priceMin: 1, priceMax: 9, relevance: 'title' },
    pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox, target: 12
  });
  await s.saveInbox(inbox);
  return s;
}

const BARE_ENV = () => ({ ...env } as unknown as Env); // no RESEND/OPENROUTER keys

function flat(r: SystemStatesReport) {
  const out = new Map<string, { value: string; on: boolean | null; detail?: string; source: string }>();
  for (const g of r.groups) for (const st of g.states) out.set(st.key, st);
  return out;
}

describe('collectSystemStates', () => {
  it('reads every switch live from the enforcing stores (fresh tenant)', async () => {
    await seed();
    const r = await collectSystemStates(BARE_ENV(), new TenantStore(env.DB, SHOP));
    expect(r.ok).toBe(true);
    const states = flat(r as SystemStatesReport);
    // Reply master: HITL by default.
    expect(states.get('inbox.autosend')?.value).toBe('Manual (HITL)');
    expect(states.get('inbox.autosend')?.on).toBe(false);
    // One row per agent lane - the register is complete, not a sample.
    for (const l of INBOX_LABELS) expect(states.has(`inbox.agents.${l}.autosend`), l).toBe(true);
    // Partnership mode reflects config; auto-issue defaults off.
    expect(states.get('inbox.affiliateMode')?.value).toBe('funnel_voucher');
    expect(states.get('inbox.autoIssueVoucher')?.on).toBe(false);
    // Tracking: no key, no secret, no events → not on, and the detail says why.
    const tr = states.get('email.tracking')!;
    expect(tr.on).not.toBe(true);
    expect(tr.detail).toContain('webhook secret NOT stored');
    // Connections read presence, never values.
    expect(states.get('conn.shopify')?.on).toBe(true);
    // conn.shopify no longer echoes tenants.scopes. That column records the last
    // token WRITE, not the grant: measured 2026-07-31 it still held its
    // 2026-07-03 value and omitted write_content, which the blog pipeline uses
    // nightly. Presenting it as "the granted record" is what made a stale
    // to-do look like a fact. The live probe below is the authority.
    expect(states.get('conn.shopify')?.detail ?? '').not.toContain('read_products');
    expect(states.get('conn.shopify')?.source).not.toContain('scopes');
    expect(states.get('conn.cj')?.on).toBe(false);
    expect(states.get('conn.resend')?.on).toBe(false);
    // Jobs that never ran say so honestly.
    expect(states.get('job.daily')?.value).toBe('never');
  });

  it('email tracking turns ON from evidence alone: sealed secret + stored events', async () => {
    const s = await seed();
    await s.putSupplierCredential('resend-webhook', 'sealed', 'resend-webhook');
    await s.insertEmailEvent({
      svixId: 'sv1', resendId: 're1', email: 'x@y.com', eventType: 'delivered',
      kind: 'campaign_test', campaignId: 'c1', threadId: null, link: null, occurredAt: '2026-07-06T02:51:00Z'
    });
    const r = await collectSystemStates(BARE_ENV(), new TenantStore(env.DB, SHOP));
    const tr = flat(r as SystemStatesReport).get('email.tracking')!;
    expect(tr.on).toBe(true);
    expect(tr.detail).toContain('1 events');
    expect(tr.detail).toContain('2026-07-06T02:51:00Z');
  });

  it('probes the Resend domain flags live when the key is present', async () => {
    const s = await seed();
    await s.putSupplierCredential('resend-webhook', 'sealed', 'resend-webhook');
    const fetchImpl = (async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u.endsWith('/domains')) return new Response(JSON.stringify({ data: [{ id: 'dom1', name: 'activepaw.co.uk' }] }), { status: 200 });
      if (u.includes('/domains/dom1')) return new Response(JSON.stringify({ open_tracking: true, click_tracking: true }), { status: 200 });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const r = await collectSystemStates({ ...env, RESEND_API_KEY: 'rk' } as unknown as Env, new TenantStore(env.DB, SHOP), fetchImpl);
    const tr = flat(r as SystemStatesReport).get('email.tracking')!;
    expect(tr.value).toBe('On');
    expect(tr.on).toBe(true);
    expect(tr.detail).toContain('domain open/click: on');
  });

  it('reflects owner changes immediately - the register is never a copy', async () => {
    const s = await seed({ autosend: true, agents: { affiliate: { autosend: true } }, autoIssueVoucher: true });
    await s.putSearchCache(JOB_STAMP_DAILY, '2026-07-06T05:30:00Z', 30);
    const r = await collectSystemStates(BARE_ENV(), new TenantStore(env.DB, SHOP));
    const states = flat(r as SystemStatesReport);
    expect(states.get('inbox.autosend')?.value).toBe('Automatic');
    expect(states.get('inbox.agents.affiliate.autosend')?.on).toBe(true);
    expect(states.get('inbox.agents.order-status.autosend')?.on).toBe(false);
    expect(states.get('inbox.autoIssueVoucher')?.on).toBe(true);
    expect(states.get('job.daily')?.value).toBe('2026-07-06T05:30:00Z');
  });

  it('every registry key is documented in docs/STATES.md (no undocumented switches)', async () => {
    await seed();
    const r = await collectSystemStates(BARE_ENV(), new TenantStore(env.DB, SHOP));
    for (const g of (r as SystemStatesReport).groups) {
      for (const st of g.states) {
        // Agent rows share one documented pattern line.
        const docKey = st.key.startsWith('inbox.agents.') ? 'inbox.agents.<label>.autosend' : st.key;
        expect(statesDoc, `state '${st.key}' missing from docs/STATES.md`).toContain('`' + docKey + '`');
      }
    }
  });
});

describe('granted-scope states', () => {
  it('never reports a probe failure as "no scopes granted"', async () => {
    // No usable vault token in tests, so adminForShop yields null. The states
    // must stay INFORMATIONAL (on === null), not flip to a false "off". An
    // unreachable API and a missing scope are different facts, and conflating
    // them is how a working feature gets diagnosed as a permissions problem.
    await seed();
    const r = await collectSystemStates(BARE_ENV(), new TenantStore(env.DB, SHOP));
    expect(r.ok).toBe(true);
    const states = flat(r as SystemStatesReport);
    expect(states.get('conn.shopify.scopes')?.on).toBeNull();
    expect(states.get('conn.shopify.redirects')?.on).toBeNull();
    expect(states.get('conn.shopify.redirects')?.value).toBe('Unknown');
  });

  // Order flow part 1b: whether Cancel and refund can work is one line in the
  // register, read from Shopify's live grant with the probe already made.
  it('the cancel and refund permission is "Not probed" without a usable token, never MISSING', async () => {
    await seed();
    const r = await collectSystemStates(BARE_ENV(), new TenantStore(env.DB, SHOP));
    const st = flat(r as SystemStatesReport).get('conn.shopify.orderCancel')!;
    expect([st.value, st.on, st.source]).toEqual(['Not probed', null, 'Admin API currentAppInstallation.accessScopes']);
  });

  describe('with a token the vault can open', () => {
    async function seedOpenable() {
      const s = await seed();
      const vault = await Vault.fromMasterKey(env.PAWSCOUT_MASTER_KEY);
      const dek = await vault.newTenantDek();
      await s.upsertTenant({ accessTokenEnc: await vault.seal(dek, 'shpat_test'), dekWrapped: dek, scopes: 'read_products' });
      return s;
    }
    const shopifyAnswers = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const granted = (...handles: string[]) => ({ data: { currentAppInstallation: { accessScopes: handles.map((handle) => ({ handle })) } } });
    const cancelState = async (f: typeof fetch) =>
      flat(await collectSystemStates(BARE_ENV(), await seedOpenable(), f) as SystemStatesReport).get('conn.shopify.orderCancel')!;

    it('reads Granted when Shopify lists write_orders', async () => {
      const st = await cancelState(shopifyAnswers(granted('read_orders', 'write_orders')));
      expect([st.value, st.on]).toEqual(['Granted', true]);
    });

    it('reads MISSING, with what to do, when Shopify does not list it', async () => {
      const st = await cancelState(shopifyAnswers(granted('read_orders', 'write_products')));
      expect([st.value, st.on]).toEqual(['MISSING', false]);
      expect(st.detail).toBe("write_orders is not granted: Cancel and refund answers that it has no permission. Add it in the app's Versions page, then click Update in the shop.");
    });

    it('reads "Probe failed", never MISSING, when Shopify cannot be asked', async () => {
      const st = await cancelState(shopifyAnswers({ errors: [{ message: 'Internal error' }] }));
      expect([st.value, st.on]).toEqual(['Probe failed', null]);
      expect(st.detail).toContain('Internal error');
    });
  });

  it('names the Admin API, not tenants.scopes, as the source', async () => {
    await seed();
    const r = await collectSystemStates(BARE_ENV(), new TenantStore(env.DB, SHOP));
    const states = flat(r as SystemStatesReport);
    expect(states.get('conn.shopify.scopes')?.source).toContain('currentAppInstallation');
  });
});
