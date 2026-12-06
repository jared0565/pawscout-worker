import type { TenantStore } from '../tenant-store';
import type { ParsedEmail, ThreadStatus } from './types';
import { parseInbound, extractContactForm } from './mime';
import { parseAuthResults, isAutomated, isHardSpam, normalizeSubject } from './gates';
import { repeatVerdict, isRepeatOf, looksLikeCustomerMessage, PROTECTED_CATEGORIES } from './repeat';
import { storeInboundAttachments } from './attachments';

/** Most characters kept of an inbound message's text and of its HTML. D1 refuses
 * a row over 2,000,000 bytes, and an uncapped body (a long quoted chain, pasted
 * logs, inline data images) failed the store and lost the email (inbox audit
 * 2026-12-05, theme T01). Two bodies at 4 bytes a character stay under it. The
 * HTML reader already reads no more than this (HTML_INPUT_MAX_CHARS). */
export const INBOUND_BODY_MAX_CHARS = 200_000;
/** Most characters kept of a subject, and most references kept on the stored
 * message: an oversize header would otherwise fail the store every time. */
const INBOUND_SUBJECT_MAX_CHARS = 1000;
const INBOUND_REFERENCES_MAX = 100;

/** Store one parsed inbound email: resolve the real sender, match-or-create the
 * thread, insert the message (deduped), and set the thread's initial status from
 * the mechanical gates. Automated/spam threads are pre-classified so the LLM
 * sweep skips them. Returns the thread id and whether the message was a dup.
 * `opts.files` is the R2 bucket for the message's file parts (design
 * 2026-11-14); without it, kept parts are recorded as store_failed.
 *
 * `opts.recovering` is set only by the retry of a message the email handler
 * could not store (src/inbox/dead-letter.ts). If that message turns out to be
 * stored already, an earlier attempt failed after the insert, so the steps that
 * follow it are run again: touch, reopen, the blocked-sender spam move, and the
 * files when none were recorded. The repeat rule is not, because it punishes.
 * A plain redelivery (not recovering) still changes nothing (inbox audit
 * 2026-12-05, theme T01). */
export async function ingestParsed(store: TenantStore, p: ParsedEmail, opts: { files?: R2Bucket; recovering?: boolean } = {}): Promise<{ threadId: string; deduped: boolean }> {
  // Resolve the true visitor (a Shopify form notification hides them behind a no-reply sender).
  const form = extractContactForm(p);
  const email = form?.email ?? p.from.email;
  const name = form?.name ?? p.from.name;
  const phone = form?.phone ?? null;
  const bodyText = form?.body ?? p.text;
  const subject = p.subject.slice(0, INBOUND_SUBJECT_MAX_CHARS);
  const subjectNorm = normalizeSubject(subject);

  await store.upsertContact({ email, name, phone });
  // Sender-level block (owner rule 2026-09-04): a contact the repeat rule (or the
  // owner) blocked lands as spam before classification, drafting or alerting.
  const contact = await store.getContactByEmail(email);
  let blocked = !!contact?.blocked_at;

  // A retry of a message an earlier attempt already stored (it failed after the
  // insert) finishes on the thread that holds it, and only when the stored copy
  // is from the same sender: a different email reusing a Message-ID is a plain
  // duplicate, never a replay (inbox audit 2026-12-05, theme T01).
  const stored = opts.recovering && p.messageId ? await store.storedInboundMessage(p.messageId) : null;
  const replayOf = stored && stored.from_addr === email ? stored : null;
  const matchedThreadId = replayOf ? replayOf.thread_id : await store.matchThread({
    messageId: p.messageId, contactEmail: email, inReplyTo: p.inReplyTo, references: p.references, subjectNorm
  });
  const isExistingThread = !!matchedThreadId;

  // Decide the initial status from the gates (LLM never decides spam).
  const auth = parseAuthResults(p.headers);
  // A block is re-read on every arrival, not set once and forgotten (aramid
  // review b4b33fbf): the same deterministic guard that keeps a customer from
  // being blocked, an order-shaped message from an AUTHENTICATED sender, lets a
  // wrongly blocked one back in. The block lifts here and the message is handled
  // as a normal inbound. A contact-form post (2026-10-07) only lets its own
  // order-shaped message through: its DMARC is the relay's and its address is
  // whatever was typed, so it proves nothing and never lifts the block (that
  // is the owner's call, from the blocked-senders list). A form post never
  // sets a block either.
  if (blocked && looksLikeCustomerMessage(bodyText)) {
    if (!form && auth.dmarc === 'pass') {
      await store.unblockContact(email);
      blocked = false;
    } else if (form) {
      blocked = false;
    }
  }
  // A Shopify contact-form notification arrives from a no-reply relay wrapping a
  // real human - so a form submission must NOT be gated as "automated" on the
  // envelope sender. The DMARC spam gate below still applies to everyone.
  const automated = form ? false : isAutomated(p);
  const spam = isHardSpam(auth) || blocked;
  const initialStatus: ThreadStatus = spam ? 'spam' : automated ? 'closed' : 'new';
  // Read the sender's earlier messages BEFORE the new one is stored, so the
  // repeat check below compares the new text against genuinely earlier copies.
  const earlier = (!form && !automated && !spam) ? await store.recentInboundBySender(email) : [];

  const message = {
    messageId: p.messageId, inReplyTo: p.inReplyTo, references: p.references.slice(-INBOUND_REFERENCES_MAX),
    from: email, to: p.to[0] ?? null, subject,
    bodyText: bodyText.slice(0, INBOUND_BODY_MAX_CHARS), bodyHtml: p.html?.slice(0, INBOUND_BODY_MAX_CHARS) ?? null,
    headersJson: JSON.stringify(p.headers).slice(0, 8000), receivedAt: p.date,
    // A form post's DMARC result is the relay's, not the typed address's.
    dmarc: form ? null : auth.dmarc
  };

  let threadId: string;
  let messageRowId: string | null;
  if (replayOf) {
    threadId = replayOf.thread_id;
    messageRowId = replayOf.id;
  } else if (!matchedThreadId) {
    // One D1 transaction for the new thread and its first message: a failed
    // insert used to leave an empty thread that the classify sweep could never
    // finish (inbox audit 2026-12-05, theme T01). Automated/spam never enter the
    // classify sweep, so they are stored already classified, in the same write.
    const created = await store.createThreadWithInboundMessage({
      contactEmail: email, subject, subjectNorm, receivedAt: p.date, initialStatus,
      declaredIntent: form?.reason ?? null,
      ...(automated || spam ? {
        classification: {
          primaryCategory: automated ? 'automated' : 'spam', intentScore: 0,
          summary: automated ? 'Automated/bulk message' : blocked ? 'Blocked sender' : 'Failed DMARC - likely spoofed',
          classifiedAt: new Date().toISOString()
        },
        labels: [automated ? 'automated' : 'spam']
      } : {})
    }, message);
    threadId = created.threadId;
    messageRowId = created.messageRowId;
  } else {
    threadId = matchedThreadId;
    messageRowId = await store.insertInboundMessage({ threadId, ...message });
  }
  const replay = !!replayOf;
  const inserted = !replay && messageRowId !== null;
  // Whether this thread ends as spam after the rules below; a spam thread keeps
  // no files (design 5.2).
  let endedSpam = spam;

  if (inserted || replay) {
    await store.touchThread(threadId, p.date);

    // Repeat-message rule (owner 2026-09-04): the same text again, after we
    // already replied to it (or a 3rd copy regardless), makes the sender spam
    // and blocks their later messages. Never for customers: a linked Shopify
    // customer or a thread in a customer-service lane is protected.
    // Three deterministic guards (aramid review of the first cut, 2026-09-04):
    // a block is punitive, so only an AUTHENTICATED sender (DMARC pass) can earn
    // one - a spoofer must never be able to silence a third party; and a message
    // that reads like a customer's order or delivery query is never blocked, so
    // the protection does not wait on the LLM sweep's classification.
    // The earlier copies must have passed DMARC too (aramid 2f32d185): a check
    // on the last copy alone let forged earlier copies count toward blocking
    // the real owner of the address. A copy stored without a result (a form
    // post, or before migration 0046) is not counted either.
    const authedEarlier = earlier.filter((e) => e.dmarc === 'pass');
    let repeat = false;
    if (inserted && !form && !automated && !spam && authedEarlier.length > 0 && auth.dmarc === 'pass' && !looksLikeCustomerMessage(bodyText)) {
      repeat = repeatVerdict(bodyText, authedEarlier.map((e) => ({ text: e.body_text, repliedAfter: e.replied_after })));
      if (repeat && await store.senderIsProtected(email, PROTECTED_CATEGORIES)) repeat = false;
      // The protection reads thread categories the sweep writes later (aramid
      // 114e2e7b): while a thread holding an earlier copy is still waiting for
      // the sweep, the sender might be a customer the protection cannot see
      // yet, so the block waits. Only a thread the sweep will still take (new,
      // unclassified, under a day old) holds it back, so one it never reaches
      // cannot hold it back for ever. A copy after that decides it.
      if (repeat) {
        const copyThreads = [...new Set(earlier.filter((e) => isRepeatOf(bodyText, e.body_text)).map((e) => e.thread_id))];
        const sinceIso = new Date(Date.now() - 86_400_000).toISOString();
        if (await store.anyThreadAwaitingSweep(copyThreads, sinceIso)) repeat = false;
      }
    }
    if (repeat) {
      // The copies counted, plus this one (this used to be every recent message).
      const copies = authedEarlier.filter((e) => isRepeatOf(bodyText, e.body_text)).length + 1;
      await store.blockContact(email, `repeat message: same text sent ${copies} times, blocked at ingest`);
      await markThreadSpam(store, threadId, 'Repeated the same message after our reply - sender blocked');
      endedSpam = true;
    } else if (blocked && isExistingThread) {
      // A blocked sender writing on one of their OLD threads: that thread joins
      // the spam pile too, so it cannot sit in the queue asking for a reply.
      await markThreadSpam(store, threadId, 'Blocked sender');
      endedSpam = true;
    } else if (isExistingThread && !automated && !spam) {
      // Multi-turn: an inbound on an active existing thread re-opens it for a fresh reply.
      // Guard: only if this message is genuinely new (inserted) - a duplicate redelivery
      // (same Message-ID, already stored) must NOT re-open the thread or supersede drafts.
      // Only reopen conversations we'd engage with; never resurrect spam/closed/converted.
      const existing = await store.getThreadWithMessages(threadId);
      const st = existing?.thread.status;
      // A replay reopens only when nothing has happened since the message was
      // stored: no reply of ours, no draft, and the thread existed before it.
      const mayReopen = !replayOf || await store.replayMayReopen(threadId, replayOf.id, replayOf.created_at);
      if ((st === 'awaiting_customer' || st === 'needs_reply') && mayReopen) {
        await store.supersedePendingDrafts(threadId);
        await store.reopenThread(threadId); // → needs_reply (classified_at kept; category persists)
      }
    }
  }

  // The message's files (design 2026-11-14, 5.4): only for a newly stored
  // message on a thread that did not end as spam or automated. An existing
  // thread can already be either, so its final row decides. Nothing here may
  // fail the email: storeInboundAttachments never throws, and a failed status
  // read only skips the files.
  if (messageRowId !== null && !endedSpam && !automated && (p.attachments?.length ?? 0) > 0) {
    try {
      const final = (await store.getThreadWithMessages(threadId))?.thread;
      const keeps = !!final && final.status !== 'spam' && final.primary_category !== 'spam' && final.primary_category !== 'automated';
      // A replay stores the files only when the earlier attempt recorded none.
      const already = replay && await store.messageHasAttachmentRows(messageRowId);
      if (keeps && !already) await storeInboundAttachments(opts.files, store, { threadId, messageId: messageRowId, attachments: p.attachments ?? [] });
    } catch (e) {
      console.warn(`inbox attachment step skipped for ${threadId}: ${(e as Error).message}`);
    }
  }

  return { threadId, deduped: !inserted };
}

/** Spam disposition for a thread the block rule caught: classified spam (so the
 * LLM sweep skips it), labelled, and any pending draft retired so it cannot be
 * sent or inflate the pending badge. */
async function markThreadSpam(store: TenantStore, threadId: string, summary: string): Promise<void> {
  await store.setThreadClassification(threadId, {
    status: 'spam', primaryCategory: 'spam', intentScore: 0, summary, classifiedAt: new Date().toISOString()
  });
  await store.setThreadLabels(threadId, ['spam']);
  await store.discardPendingDrafts(threadId);
}

/** Parse raw RFC822 bytes then ingest. The thin core the email() handler calls. */
export async function processInbound(store: TenantStore, raw: ArrayBuffer | Uint8Array | string, opts: { files?: R2Bucket } = {}): Promise<{ threadId: string; deduped: boolean }> {
  const parsed = await parseInbound(raw);
  return ingestParsed(store, parsed, opts);
}
