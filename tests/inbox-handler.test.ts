/// <reference types="@cloudflare/vitest-plugin" />
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import PostalMime from 'postal-mime';
import { TenantStore } from '../src/tenant-store';
import { handleInboundEmail } from '../src/index';
import { DEAD_LETTER_RETRY_PREFIX, DEAD_LETTER_HELD_PREFIX } from '../src/inbox/dead-letter';
import { ACTIVE_PAW_COLLECTION_MAP, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL } from '../src/types';
import { DEFAULT_INBOX } from '../src/inbox/types';

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });

const RAW = [
  'From: Jane <jane@example.com>', 'To: support@activepaw.co.uk', 'Subject: Bed sizing',
  'Message-ID: <h1@example.com>', 'Date: Wed, 18 Jun 2026 10:00:00 +0000', 'Content-Type: text/plain', '',
  'Which bed fits a 20kg dog?'
].join('\r\n');

function fakeMessage(raw: string) {
  const bytes = new TextEncoder().encode(raw);
  let forwarded: string | null = null;
  let rejected: string | null = null;
  return {
    msg: {
      raw: new Response(bytes).body!, // ReadableStream
      from: 'jane@example.com', to: 'support@activepaw.co.uk',
      forward: async (addr: string) => { forwarded = addr; },
      setReject: (reason: string) => { rejected = reason; }
    },
    forwardedTo: () => forwarded,
    rejectedWith: () => rejected
  };
}

describe('handleInboundEmail', () => {
  it('stores an inbound email against the active shop', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    await store.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
    await store.seedConfig({ collectionMap: ACTIVE_PAW_COLLECTION_MAP, gates: { popularityFloor: 1, priceMin: 1, priceMax: 9, relevance: 'title' }, pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12 });

    const { msg } = fakeMessage(RAW);
    const ctx = { waitUntil: (_p: Promise<unknown>) => {} } as unknown as ExecutionContext;
    await handleInboundEmail(msg as any, env as any, ctx);

    const list = await store.listThreads(null, 10);
    expect(list).toHaveLength(1);
    expect(list[0].subject).toBe('Bed sizing');
  });

  it('does nothing (no throw) when no shop is configured', async () => {
    const { msg } = fakeMessage(RAW);
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    await expect(handleInboundEmail(msg as any, env as any, ctx)).resolves.toBeUndefined();
  });

  it('logs a one-line summary of the file parts even with no shop configured (staging diagnosis)', async () => {
    const withFile = [
      'From: Kate <kate@supplier.example>', 'To: contact@activepaw.co.uk', 'Subject: Price list',
      'Message-ID: <p2@supplier.example>', 'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="m2"', '',
      '--m2', 'Content-Type: text/plain', '', 'Price list attached.',
      '--m2', 'Content-Type: application/pdf; name="a.pdf"', 'Content-Disposition: attachment; filename="a.pdf"',
      'Content-Transfer-Encoding: base64', '', 'JVBERi0xLjQK',
      '--m2--', '',
    ].join('\r\n');
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
    try {
      const { msg } = fakeMessage(withFile);
      const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
      await handleInboundEmail(msg as any, env as any, ctx);
    } finally { spy.mockRestore(); }
    expect(logs).toContain('inbound parts: application/pdf disp=attachment cid=- related=0 shown=0 9B');
  });

  it('forwards to INBOX_FORWARD_TO when set', async () => {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    await store.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
    await store.seedConfig({ collectionMap: ACTIVE_PAW_COLLECTION_MAP, gates: { popularityFloor: 1, priceMin: 1, priceMax: 9, relevance: 'title' }, pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12 });

    const { msg, forwardedTo } = fakeMessage(RAW);
    const ctx = { waitUntil: (_p: Promise<unknown>) => {} } as unknown as ExecutionContext;
    const envWithFwd = { ...env, INBOX_FORWARD_TO: 'owner@gmail.com' } as any;
    await handleInboundEmail(msg as any, envWithFwd, ctx);

    expect(forwardedTo()).toBe('owner@gmail.com');
  });
});

// Inbox audit 2026-12-05, theme T01: a failed store used to end in one log
// line, with the email gone and the sender told it was delivered.
describe('handleInboundEmail keeps a message it could not store', () => {
  const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
  async function seedShop() {
    const store = new TenantStore(env.DB, 'a.myshopify.com');
    await store.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
    await store.seedConfig({ collectionMap: ACTIVE_PAW_COLLECTION_MAP, gates: { popularityFloor: 1, priceMin: 1, priceMax: 9, relevance: 'title' }, pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12 });
    return store;
  }
  // A D1 whose inbound-message insert fails, as a transient D1 error would.
  function failingInsertDb(db: D1Database): D1Database {
    return new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (/INSERT INTO inbox_messages/i.test(sql)) throw new Error('D1_ERROR: simulated outage');
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      }
    });
  }
  async function keys(prefix: string): Promise<string[]> {
    return (await env.INBOX_FILES!.list({ prefix })).objects.map((o) => o.key);
  }
  beforeEach(async () => {
    for (const k of [...await keys(DEAD_LETTER_RETRY_PREFIX), ...await keys(DEAD_LETTER_HELD_PREFIX)]) await env.INBOX_FILES!.delete(k);
  });

  it('writes the raw message to the retry folder when storing it fails', async () => {
    await seedShop();
    const { msg } = fakeMessage(RAW);
    await expect(handleInboundEmail(msg as any, { ...env, DB: failingInsertDb(env.DB) } as any, ctx)).resolves.toBeUndefined();
    const kept = await keys(DEAD_LETTER_RETRY_PREFIX);
    expect(kept).toHaveLength(1);
    const obj = await env.INBOX_FILES!.get(kept[0]);
    expect(await obj!.text()).toContain('Which bed fits a 20kg dog?');
    // The shop it arrived for, so a retry can never reach another tenant.
    expect(obj!.customMetadata?.shop).toBe('a.myshopify.com');
  });

  it('holds a message the parser could not read instead of storing a blank record', async () => {
    const store = await seedShop();
    const spy = vi.spyOn(PostalMime, 'parse').mockRejectedValueOnce(new Error('boom'));
    try {
      const { msg } = fakeMessage(RAW);
      await handleInboundEmail(msg as any, env as any, ctx);
    } finally { spy.mockRestore(); }
    expect(await keys(DEAD_LETTER_HELD_PREFIX)).toHaveLength(1);
    expect(await store.listThreads(null, 10)).toHaveLength(0);
  });

  it('keeps nothing when the message is stored normally', async () => {
    await seedShop();
    const { msg, rejectedWith } = fakeMessage(RAW);
    await handleInboundEmail(msg as any, env as any, ctx);
    expect([...await keys(DEAD_LETTER_RETRY_PREFIX), ...await keys(DEAD_LETTER_HELD_PREFIX)]).toHaveLength(0);
    expect(rejectedWith()).toBeNull();
  });

  // Round 2: when not even a copy can be kept, a bounce tells the sender to try
  // again, which beats a silent loss.
  it('bounces the message when it can be neither stored nor kept', async () => {
    await seedShop();
    const { msg, rejectedWith } = fakeMessage(RAW);
    await handleInboundEmail(msg as any, { ...env, DB: failingInsertDb(env.DB), INBOX_FILES: undefined } as any, ctx);
    expect(rejectedWith()).toMatch(/try again/i);
  });

  it('does not bounce a message it kept for a retry', async () => {
    await seedShop();
    const { msg, rejectedWith } = fakeMessage(RAW);
    await handleInboundEmail(msg as any, { ...env, DB: failingInsertDb(env.DB) } as any, ctx);
    expect(rejectedWith()).toBeNull();
  });
});
