// Inbound emails the inbox could not store (inbox audit 2026-12-05, theme T01).
//
// The email handler used to catch every error and only log it, so a passing D1
// error, an oversize body or a parser failure lost the email for good while the
// sender saw a normal delivery. Now the raw message is kept in the inbox files
// bucket instead:
//   - a failed store goes to the RETRY folder, and the 15-minute run ingests it
//     again (deleting it once stored), so a passing database error heals itself;
//   - after DEAD_LETTER_MAX_ATTEMPTS failed tries, or when the parser could not
//     read it at all, it moves to the HELD folder and the owner is alerted once.
// Only failed mail is kept: a stored email leaves nothing here, so this adds no
// standing copy of every message.
import type { Env } from '../types';
import { TenantStore, listActiveShops } from '../tenant-store';
import { alertOwner } from '../owner-alert';
import { parseInbound } from './mime';
import { ingestParsed } from './ingest';

export const DEAD_LETTER_RETRY_PREFIX = 'inbox-dead-letter/retry/';
export const DEAD_LETTER_HELD_PREFIX = 'inbox-dead-letter/held/';
/** Tries in all, counting the first one in the email handler. */
export const DEAD_LETTER_MAX_ATTEMPTS = 3;
/** Kept messages retried per 15-minute run. */
const RETRY_BATCH = 5;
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
 * failure path. Returns the key, or null when nothing could be kept. */
export async function keepUnstoredInbound(env: Env, raw: ArrayBuffer, reason: Reason, error: unknown, from: string | null): Promise<string | null> {
  const bucket = env.INBOX_FILES;
  if (!bucket) {
    console.warn(`inbound email NOT kept (no INBOX_FILES bucket): ${errorText(error)}`);
    return null;
  }
  const key = keyFor(reason === 'parse' ? DEAD_LETTER_HELD_PREFIX : DEAD_LETTER_RETRY_PREFIX);
  try {
    await bucket.put(key, raw, { customMetadata: { reason, attempts: '1', error: errorText(error), from: (from ?? '').slice(0, 200) } });
  } catch (e) {
    console.warn(`inbound email NOT kept (${errorText(e)}); original failure: ${errorText(error)}`);
    return null;
  }
  console.warn(`inbound email kept at ${key} after a ${reason} failure: ${errorText(error)}`);
  if (reason === 'parse') await tellOwnerHeld(env, key, 'it could not be read', from);
  return key;
}

/** The 15-minute run: ingest kept messages again, oldest first. A stored one is
 * deleted; a failed one counts the attempt, and the last allowed attempt moves it
 * to the held folder with one owner alert. Never throws. */
export async function retryDeadLetteredInbound(env: Env): Promise<void> {
  const bucket = env.INBOX_FILES;
  if (!bucket) return;
  try {
    const listed = await bucket.list({ prefix: DEAD_LETTER_RETRY_PREFIX, limit: RETRY_BATCH });
    if (!listed.objects.length) return;
    const shop = (await listActiveShops(env.DB))[0];
    if (!shop) return;
    const store = new TenantStore(env.DB, shop);
    for (const listedObj of listed.objects) {
      const obj = await bucket.get(listedObj.key);
      if (!obj) continue;
      const raw = await obj.arrayBuffer();
      const meta = obj.customMetadata ?? {};
      try {
        const parsed = await parseInbound(raw);
        if (parsed.parseFailed) throw new Error('the message could not be parsed');
        await ingestParsed(store, parsed, { files: bucket });
        await bucket.delete(listedObj.key);
        console.log(`inbound email re-ingested from ${listedObj.key}`);
      } catch (e) {
        const attempts = (Number(meta.attempts) || 1) + 1;
        const next = { ...meta, attempts: String(attempts), error: errorText(e) };
        if (attempts >= DEAD_LETTER_MAX_ATTEMPTS) {
          const held = keyFor(DEAD_LETTER_HELD_PREFIX);
          await bucket.put(held, raw, { customMetadata: next });
          await bucket.delete(listedObj.key);
          console.warn(`inbound email held at ${held} after ${attempts} failed attempts: ${errorText(e)}`);
          await tellOwnerHeld(env, held, `it still could not be stored after ${attempts} attempts (${errorText(e)})`, meta.from || null);
        } else {
          await bucket.put(listedObj.key, raw, { customMetadata: next });
        }
      }
    }
  } catch (e) {
    console.warn(`inbound dead-letter retry failed: ${errorText(e)}`);
  }
}

/** One plain alert that an email is held and needs the owner. Best effort: the
 * alert reads the shop's config from D1, which may be what failed. */
async function tellOwnerHeld(env: Env, key: string, why: string, from: string | null): Promise<void> {
  try {
    const shop = (await listActiveShops(env.DB))[0];
    if (!shop) return;
    const cfg = await new TenantStore(env.DB, shop).getConfig();
    if (!cfg) return;
    await alertOwner(env, cfg, 'An inbox email could not be stored',
      `An email${from ? ` from ${from}` : ''} reached the inbox but could not be stored: ${why}.\n\n` +
      `A copy is held in the inbox files bucket and is not retried automatically:\n${BUCKET_NAME}/${key}\n\n` +
      `To read it: npx wrangler r2 object get ${BUCKET_NAME}/${key} --remote --file held.eml`);
  } catch (e) {
    console.warn(`held-email alert not sent for ${key}: ${errorText(e)}`);
  }
}
