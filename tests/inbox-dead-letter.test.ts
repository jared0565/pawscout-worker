/// <reference types="@cloudflare/vitest-plugin" />
import { describe, it, expect, beforeEach } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';
import { TenantStore } from '../src/tenant-store';
import {
  retryDeadLetteredInbound, DEAD_LETTER_RETRY_PREFIX, DEAD_LETTER_HELD_PREFIX, DEAD_LETTER_HOLD_AFTER_MS, DEAD_LETTER_STOP_TRYING_MS, DEAD_LETTER_KEEP_HELD_MS
} from '../src/inbox/dead-letter';
import { ACTIVE_PAW_COLLECTION_MAP, DEFAULT_PRICING, DEFAULT_FLOORS, DEFAULT_LLM, DEFAULT_ADDONS, DEFAULT_FULFIL } from '../src/types';
import { DEFAULT_INBOX } from '../src/inbox/types';

// Inbox audit 2026-12-05, theme T01: an email the store rejected is kept in R2
// and ingested again on the 15-minute run, so a passing D1 error heals itself.

beforeEach(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });

const RAW = [
  'From: Jane <jane@example.com>', 'To: support@activepaw.co.uk', 'Subject: Bed sizing',
  'Message-ID: <dl1@example.com>', 'Date: Wed, 18 Jun 2026 10:00:00 +0000', 'Content-Type: text/plain', '',
  'Which bed fits a 20kg dog?'
].join('\r\n');

async function seedShop(shop = 'a.myshopify.com') {
  const store = new TenantStore(env.DB, shop);
  await store.upsertTenant({ accessTokenEnc: 'tok', dekWrapped: 'd', scopes: 's' });
  await store.seedConfig({ collectionMap: ACTIVE_PAW_COLLECTION_MAP, gates: { popularityFloor: 1, priceMin: 1, priceMax: 9, relevance: 'title' }, pricing: DEFAULT_PRICING, floors: DEFAULT_FLOORS, llm: DEFAULT_LLM, addons: DEFAULT_ADDONS, fulfil: DEFAULT_FULFIL, inbox: DEFAULT_INBOX, target: 12 });
  return store;
}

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

describe('retryDeadLetteredInbound', () => {
  it('ingests a kept message and deletes it once stored', async () => {
    const store = await seedShop();
    await env.INBOX_FILES!.put(`${DEAD_LETTER_RETRY_PREFIX}one.eml`, RAW, { customMetadata: { attempts: '1' } });
    await retryDeadLetteredInbound(env as any);
    const threads = await store.listThreads(null, 10);
    expect(threads).toHaveLength(1);
    expect(threads[0].subject).toBe('Bed sizing');
    expect(await keys(DEAD_LETTER_RETRY_PREFIX)).toHaveLength(0);
  });

  it('keeps a message whose retry failed for the next run', async () => {
    await seedShop();
    await env.INBOX_FILES!.put(`${DEAD_LETTER_RETRY_PREFIX}one.eml`, RAW, { customMetadata: { attempts: '1' } });
    await retryDeadLetteredInbound({ ...env, DB: failingInsertDb(env.DB) } as any);
    expect(await keys(DEAD_LETTER_RETRY_PREFIX)).toEqual([`${DEAD_LETTER_RETRY_PREFIX}one.eml`]);
    expect(await keys(DEAD_LETTER_HELD_PREFIX)).toHaveLength(0);
  });

  // Round 3: an old message still gets a try before it is held, so an outage
  // longer than the hold time does not hold mail that was never retried.
  it('still tries a message past DEAD_LETTER_HOLD_AFTER_MS, and stores it when the store works', async () => {
    const store = await seedShop();
    await env.INBOX_FILES!.put(`${DEAD_LETTER_RETRY_PREFIX}one.eml`, RAW);
    await retryDeadLetteredInbound(env as any, Date.now() + DEAD_LETTER_HOLD_AFTER_MS + 60_000);
    expect(await store.listThreads(null, 10)).toHaveLength(1);
    expect(await keys(DEAD_LETTER_RETRY_PREFIX)).toHaveLength(0);
    expect(await keys(DEAD_LETTER_HELD_PREFIX)).toHaveLength(0);
  });

  it('holds a message past DEAD_LETTER_HOLD_AFTER_MS whose try fails', async () => {
    await seedShop();
    await env.INBOX_FILES!.put(`${DEAD_LETTER_RETRY_PREFIX}one.eml`, RAW);
    await retryDeadLetteredInbound({ ...env, DB: failingInsertDb(env.DB) } as any, Date.now() + DEAD_LETTER_HOLD_AFTER_MS + 60_000);
    expect(await keys(DEAD_LETTER_RETRY_PREFIX)).toHaveLength(0);
    const held = await keys(DEAD_LETTER_HELD_PREFIX);
    expect(held).toHaveLength(1);
    expect(await (await env.INBOX_FILES!.get(held[0]))!.text()).toContain('Which bed fits a 20kg dog?');
  });

  // Decided by age, not by a counter, so a message that crashes the run before
  // its failure can be recorded still stops being retried.
  it('holds a message past DEAD_LETTER_STOP_TRYING_MS without trying it again', async () => {
    const store = await seedShop();
    await env.INBOX_FILES!.put(`${DEAD_LETTER_RETRY_PREFIX}one.eml`, RAW);
    await retryDeadLetteredInbound(env as any, Date.now() + DEAD_LETTER_STOP_TRYING_MS + 60_000);
    expect(await store.listThreads(null, 10)).toHaveLength(0);
    expect(await keys(DEAD_LETTER_HELD_PREFIX)).toHaveLength(1);
  });

  it('deletes held mail older than DEAD_LETTER_KEEP_HELD_MS and keeps younger held mail', async () => {
    await seedShop();
    await env.INBOX_FILES!.put(`${DEAD_LETTER_HELD_PREFIX}old.eml`, RAW);
    await retryDeadLetteredInbound(env as any);
    expect(await keys(DEAD_LETTER_HELD_PREFIX)).toHaveLength(1);
    await retryDeadLetteredInbound(env as any, Date.now() + DEAD_LETTER_KEEP_HELD_MS + 60_000);
    expect(await keys(DEAD_LETTER_HELD_PREFIX)).toHaveLength(0);
  });

  // aramid LLM review 604c616d (2026-12-06): a kept message was retried into
  // whichever shop was first active, so it could reach another tenant.
  it('retries a kept message into the shop it arrived for', async () => {
    const a = await seedShop('a.myshopify.com');
    const b = await seedShop('b.myshopify.com');
    await env.INBOX_FILES!.put(`${DEAD_LETTER_RETRY_PREFIX}one.eml`, RAW, { customMetadata: { shop: 'b.myshopify.com' } });
    await retryDeadLetteredInbound(env as any);
    expect(await b.listThreads(null, 10)).toHaveLength(1);
    expect(await a.listThreads(null, 10)).toHaveLength(0);
  });

  it('holds a kept message whose shop is no longer active, never delivering it to another shop', async () => {
    const a = await seedShop('a.myshopify.com');
    await env.INBOX_FILES!.put(`${DEAD_LETTER_RETRY_PREFIX}one.eml`, RAW, { customMetadata: { shop: 'gone.myshopify.com' } });
    await retryDeadLetteredInbound(env as any);
    expect(await a.listThreads(null, 10)).toHaveLength(0);
    expect(await keys(DEAD_LETTER_RETRY_PREFIX)).toHaveLength(0);
    expect(await keys(DEAD_LETTER_HELD_PREFIX)).toHaveLength(1);
  });

  it('holds a kept message with no recorded shop when more than one shop is active', async () => {
    const a = await seedShop('a.myshopify.com');
    const b = await seedShop('b.myshopify.com');
    await env.INBOX_FILES!.put(`${DEAD_LETTER_RETRY_PREFIX}one.eml`, RAW);
    await retryDeadLetteredInbound(env as any);
    expect([...await a.listThreads(null, 10), ...await b.listThreads(null, 10)]).toHaveLength(0);
    expect(await keys(DEAD_LETTER_HELD_PREFIX)).toHaveLength(1);
  });

  it('does nothing when no message is waiting', async () => {
    const store = await seedShop();
    await retryDeadLetteredInbound(env as any);
    expect(await store.listThreads(null, 10)).toHaveLength(0);
  });
});
