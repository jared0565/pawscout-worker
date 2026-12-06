// Inbound emails the inbox could not store (inbox audit 2026-12-05, theme T01).
//
// The email handler used to catch every error and only log it, so a passing D1
// error, an oversize body or a parser failure lost the email for good while the
// sender saw a normal delivery. Now the raw message is kept in the inbox files
// bucket instead:
//   - a failed store goes to the RETRY folder, and the 15-minute run ingests it
//     again (deleting it once stored), so a passing database error heals itself.
//     The retry runs ingest in recovering mode, which finishes a store that had
//     failed part-way (see ingestParsed);
//   - a message whose try fails after DEAD_LETTER_HOLD_AFTER_MS, one still
//     waiting after DEAD_LETTER_STOP_TRYING_MS (held without another try), or
//     one the parser could not read at all, moves to the HELD folder and the
//     owner is alerted once. Age decides, not a counter, so a message that
//     crashes the run before its failure can be recorded still stops being
//     retried, and an outage longer than the hold time still gets every message
//     one try before it is held;
//   - held mail is deleted after DEAD_LETTER_KEEP_HELD_MS. It is not covered by a
//     contact erasure (its keys carry no contact), so it must not live for ever.
// Only failed mail is kept: a stored email leaves nothing here.
import type { Env } from '../types';
import { TenantStore, listActiveShops } from '../tenant-store';
import { alertOwner } from '../owner-alert';
import { parseInbound } from './mime';
import { ingestParsed } from './ingest';

export const DEAD_LETTER_RETRY_PREFIX = 'inbox-dead-letter/retry/';
export const DEAD_LETTER_HELD_PREFIX = 'inbox-dead-letter/held/';
/** A kept message whose try fails after this long is held for the owner. */
export const DEAD_LETTER_HOLD_AFTER_MS = 2 * 60 * 60 * 1000;
/** A kept message still waiting after this long is held without another try. */
export const DEAD_LETTER_STOP_TRYING_MS = 4 * 60 * 60 * 1000;
/** Held mail is deleted after this long. */
export const DEAD_LETTER_KEEP_HELD_MS = 30 * 24 * 60 * 60 * 1000;
/** Kept messages looked at per 15-minute run, and the most bytes re-parsed in
 * one run (a message can be 25 MiB; the run shares its memory with other jobs).
 * At least one message is always tried. */
const RETRY_LIST_LIMIT = 10;
const RETRY_MAX_BYTES = 32 * 1024 * 1024;
const BUCKET_NAME = 'pawscout-inbox-files';

type Reason = 'store' | 'parse';

function keyFor(prefix: string): string {
  return `${prefix}${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}.eml`;
}

function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}

/** Keep the raw bytes of an email the handler could not store. A store failure
 * goes to the retry folder; a parse failure is held at once, because parsing it
 * again would fail the same way. Never throws: it runs inside the handler's own
 * failure path. Returns the key, or null when nothing could be kept (the
 * handler then bounces the message so the sender can try again). `shop` is the
 * shop the email arrived for, when the handler got that far: a retry goes back
 * to that shop only (aramid LLM review 604c616d, 2026-12-06). */
export async function keepUnstoredInbound(env: Env, raw: ArrayBuffer, reason: Reason, error: unknown, from: string | null, shop: string | null): Promise<string | null> {
  const bucket = env.INBOX_FILES;
  if (!bucket) {
    console.warn(`inbound email NOT kept (no INBOX_FILES bucket): ${errorText(error)}`);
    return null;
  }
  const key = keyFor(reason === 'parse' ? DEAD_LETTER_HELD_PREFIX : DEAD_LETTER_RETRY_PREFIX);
  const customMetadata: Record<string, string> = { reason, error: errorText(error), from: (from ?? '').slice(0, 200) };
  if (shop) customMetadata.shop = shop;
  try {
    await bucket.put(key, raw, { customMetadata });
  } catch (e) {
    console.warn(`inbound email NOT kept (${errorText(e)}); original failure: ${errorText(error)}`);
    return null;
  }
  console.warn(`inbound email kept at ${key} after a ${reason} failure: ${errorText(error)}`);
  if (reason === 'parse') await tellOwnerHeld(env, key, 'it could not be read', from, shop);
  return key;
}

/** The shop a kept message may be retried into: the one it arrived for, only
 * while that shop is still active; with no recorded shop, the only active shop.
 * Otherwise null: the message is held, never delivered to another tenant. */
function shopFor(metaShop: string | undefined, active: readonly string[]): string | null {
  if (metaShop) return active.includes(metaShop) ? metaShop : null;
  return active.length === 1 ? active[0] : null;
}

/** The 15-minute run. Deletes held mail past its keeping time, then works
 * through the retry folder oldest first: a message waiting too long is held
 * (one owner alert, no further try); any other is ingested again in recovering
 * mode and deleted once stored; a failed try leaves it for the next run.
 * `now` is for tests. Never throws. */
export async function retryDeadLetteredInbound(env: Env, now: number = Date.now()): Promise<void> {
  const bucket = env.INBOX_FILES;
  if (!bucket) return;
  try {
    const held = await bucket.list({ prefix: DEAD_LETTER_HELD_PREFIX, limit: 100 });
    for (const o of held.objects) {
      if (now - o.uploaded.getTime() > DEAD_LETTER_KEEP_HELD_MS) await bucket.delete(o.key);
    }
  } catch (e) {
    console.warn(`held inbound email cleanup failed: ${errorText(e)}`);
  }
  try {
    const listed = await bucket.list({ prefix: DEAD_LETTER_RETRY_PREFIX, limit: RETRY_LIST_LIMIT });
    if (!listed.objects.length) return;
    const active = await listActiveShops(env.DB);
    if (!active.length) return;
    let bytes = 0;
    for (const listedObj of listed.objects) {
      if (bytes > 0 && bytes + listedObj.size > RETRY_MAX_BYTES) break;
      bytes += listedObj.size;
      const obj = await bucket.get(listedObj.key);
      if (!obj) continue;
      const raw = await obj.arrayBuffer();
      const meta = obj.customMetadata ?? {};
      const age = now - listedObj.uploaded.getTime();
      // Held by its own name, so a hold repeated after a failed delete overwrites
      // the same copy and does not alert twice.
      const hold = async (why: string) => {
        const heldKey = DEAD_LETTER_HELD_PREFIX + listedObj.key.slice(DEAD_LETTER_RETRY_PREFIX.length);
        const already = await bucket.head(heldKey);
        await bucket.put(heldKey, raw, { customMetadata: meta });
        await bucket.delete(listedObj.key);
        console.warn(`inbound email held at ${heldKey}: ${why}`);
        if (!already) await tellOwnerHeld(env, heldKey, why, meta.from || null, meta.shop || null);
      };
      const shop = shopFor(meta.shop, active);
      if (!shop) {
        await hold(meta.shop ? `the shop it arrived for (${meta.shop}) is no longer active` : 'the shop it arrived for could not be established');
        continue;
      }
      const store = new TenantStore(env.DB, shop);
      if (age > DEAD_LETTER_STOP_TRYING_MS) {
        await hold(`it was still not stored after ${Math.round(DEAD_LETTER_STOP_TRYING_MS / 3_600_000)} hours of retries (last error: ${meta.error || 'unknown'})`);
        continue;
      }
      try {
        const parsed = await parseInbound(raw);
        if (parsed.parseFailed) throw new Error('the message could not be parsed');
        await ingestParsed(store, parsed, { files: bucket, recovering: true });
        await bucket.delete(listedObj.key);
        console.log(`inbound email re-ingested from ${listedObj.key}`);
      } catch (e) {
        if (age > DEAD_LETTER_HOLD_AFTER_MS) {
          await hold(`it could not be stored completely after ${Math.round(DEAD_LETTER_HOLD_AFTER_MS / 3_600_000)} hours of retries (${errorText(e)})`);
        } else {
          console.warn(`inbound email retry failed for ${listedObj.key}, kept for the next run: ${errorText(e)}`);
        }
      }
    }
  } catch (e) {
    console.warn(`inbound dead-letter retry failed: ${errorText(e)}`);
  }
}

/** One plain alert that an email is held and needs the owner: the owner of the
 * shop it arrived for (or of the only active shop when that is unknown), never
 * another tenant's. Best effort: the alert reads the shop's config from D1,
 * which may be what failed. */
async function tellOwnerHeld(env: Env, key: string, why: string, from: string | null, metaShop: string | null): Promise<void> {
  try {
    const active = await listActiveShops(env.DB);
    const shop = metaShop ?? (active.length === 1 ? active[0] : null);
    if (!shop) {
      console.warn(`held-email alert for ${key} not sent: the shop it arrived for is unknown`);
      return;
    }
    const cfg = await new TenantStore(env.DB, shop).getConfig();
    if (!cfg) return;
    const result = await alertOwner(env, cfg, 'An inbox email could not be stored',
      `An email${from ? ` from ${from}` : ''} reached the inbox but could not be stored: ${why}.\n\n` +
      `A copy is held in the inbox files bucket for ${Math.round(DEAD_LETTER_KEEP_HELD_MS / 86_400_000)} days, then deleted. It is not retried automatically:\n${BUCKET_NAME}/${key}\n\n` +
      `To read it: npx wrangler r2 object get ${BUCKET_NAME}/${key} --remote --file held.eml`);
    if (result !== 'sent') console.warn(`held-email alert for ${key} was not sent (${result})`);
  } catch (e) {
    console.warn(`held-email alert not sent for ${key}: ${errorText(e)}`);
  }
}
