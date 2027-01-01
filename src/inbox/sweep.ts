import type { Env, TenantConfig } from '../types';
import { TenantStore, listActiveShops } from '../tenant-store';
import { LlmClient } from '../llm';
import { resolveChain } from '../llm-resolve';
import { defaultFetch } from '../safe-fetch';
import { parseAuthResults } from './gates';
import { classifyEmail, decideDisposition } from './classify';
import { draftReply, renderReplyHtml, applyFooter, stripTrailingSignoff, sanitizeOutbound, buildDraftTranscript, openInboundText, greetingName } from './draft';
import { threadFilesFor, threadFilesOrNull, contactFilesFor } from './attachments';
import { autoSendDecision, mentionsMoney, withExtraHolds } from './autosend';
import { sendReply } from './send';
import { approvedPartner, talksAboutPayment, maybePartnershipDraft, detectPartnershipAsk, countProgrammeIntroductions, refusesProgramme, AFFILIATE_APPLY_URL } from './partnership';
import { maybeAlertOwner } from './alert';
import { proposeInvoice } from './propose-invoice';
import { adminForShop } from './invoice-routes';
import { resolveLineRequest } from '../shopify-catalog';
import { invoiceSendDecision, INVOICE_CATEGORIES } from './invoice-floor';
import { createDraftOrder } from '../shopify-drafts';
import { sendInvoice } from './send-invoice';
import { hasScope } from './scopes';
import { stripQuotedReply } from './quote';
import { repeatsPriorOutbound, outboundBodies, PROTECTED_CATEGORIES } from './repeat';
import { programmeLevel } from './programme';
import { recallAnswers, ensureAnswerBackfill } from './answer-memory';
import { agentFor } from './agents/registry';
import { supplierTouchOf, withSupplierTouch, SUPPLIER_CLOSE_TEMPLATE } from './agents/supplier';
import { resolveAgents } from './agents/config';
import type { AgentContext, CategoryAgent, Department, Grounding } from './agents/types';
import type { ThreadRow, InvoiceLineItem, DraftMeta } from './types';
import { CjClient, CjTokenManager, cjFetchFromEnv } from '../cj';
import { readThread, isSupplierRole, type ThreadReading } from './thread-read';
import { promisesSupplier, buildFileContext, fileHoldReasons, fileAsksOwed, exceedsProgramme } from './draft-quality';
import { openBatchHasNoNewWords } from './contentless';
import { Vault } from '../vault';
import { runSupplierBackfillStep } from './supplier-backfill';

const SWEEP_BATCH = 15;          // threads classified per shop per run
// The lanes the thread reader may move a supplier out of (owner ruling 2026-09-28).
const SUPPLIER_REROUTE_FROM: ReadonlySet<string> = new Set(['other', 'wholesale-b2b', 'affiliate']);

/** Defensive JSON parse for stored headers_json. Ingest slices to 8000 chars, so a
 * very-long header set can produce truncated invalid JSON. Degrade to {} (→ auth all
 * 'none') rather than throwing and aborting the whole shop's sweep batch. */
function safeHeaders(json: string | null): Record<string, string> {
  if (!json) return {};
  try { return JSON.parse(json) as Record<string, string>; } catch { return {}; }
}

/** Cron entry (every 15 min): classify each shop's unclassified threads, set
 * status/labels, and alert the owner on a hot lead. LLM-gated and self-healing -
 * an unavailable LLM simply leaves threads pending for the next run. */
export async function runInboxClassifySweep(env: Env, fetchImpl: typeof fetch = defaultFetch): Promise<void> {
  const llm = new LlmClient({ openrouter: env.OPENROUTER_API_KEY, openai: env.OPENAI_API_KEY }, fetchImpl);
  if (!llm.available) return; // nothing to do without a model; threads stay pending
  for (const shop of await listActiveShops(env.DB)) {
    const store = new TenantStore(env.DB, shop);
    try {
      const cfg = await store.getConfig();
      if (!cfg || !cfg.inbox.enabled) continue;
      // One-time import of historical Q->A pairs (flag-guarded, never throws).
      await ensureAnswerBackfill(store);
      for (const thread of await store.unclassifiedThreads(SWEEP_BATCH)) {
        await classifyOne(env, store, cfg, shop, thread, fetchImpl);
      }
      // Re-classification runs BEFORE the drafting pass, so a thread that changed
      // lanes gets its corrected agent in this same sweep, not the next one.
      for (const thread of await store.reclassifyCandidates(SWEEP_BATCH)) {
        await reclassifyOne(env, store, cfg, shop, thread, fetchImpl);
      }
      // Closed threads: reopen only for a customer's real question (2026-09-27).
      for (const thread of await store.closedReopenCandidates(10)) {
        await reopenCheckOne(env, store, cfg, thread, fetchImpl);
      }
      for (const thread of await store.threadsNeedingDraft(SWEEP_BATCH)) {
        // Only a category the invoice floor can ever allow goes to the invoice
        // model: a yes there skips the draft, so a supplier quoting prices could
        // otherwise get no reply, and every other thread would pay for a call
        // whose invoice could never be created.
        // A thread with a paid invoice is a customer who has bought: a new
        // message there needs a reply, never a second invoice for the same
        // order (a converted thread reopens since 2026-12-06, inbox audit T04).
        const invoiceable = INVOICE_CATEGORIES.has(thread.primary_category ?? 'other') && !(await store.hasPaidInvoice(thread.id));
        const handled = invoiceable && await proposeInvoiceOne(env, store, cfg, thread, fetchImpl);
        if (!handled) await draftOne(env, store, cfg, thread, fetchImpl);
      }
      // One batch of the owner-started supplier back-fill, if one is running.
      await runSupplierBackfillStep(env, store, cfg, fetchImpl);
    } catch (e) {
      console.warn(`inbox sweep failed for ${shop}: ${(e as Error).message}`);
    }
  }
}

async function classifyOne(env: Env, store: TenantStore, cfg: TenantConfig, shop: string, thread: ThreadRow, fetchImpl: typeof fetch): Promise<void> {
  const got = await store.getThreadWithMessages(thread.id);
  const firstInbound = got?.messages.find((m) => m.direction === 'inbound');
  if (!firstInbound) return;
  const auth = parseAuthResults(safeHeaders(firstInbound.headers_json));
  const llm = new LlmClient({ openrouter: env.OPENROUTER_API_KEY, openai: env.OPENAI_API_KEY }, fetchImpl);

  const c = await classifyEmail(llm, store, cfg, {
    subject: thread.subject ?? '', body: firstInbound.body_text ?? '', fromEmail: thread.contact_email, auth
  });
  if (!c) return; // degrade: leave pending for the next run

  const d = decideDisposition(c, cfg.inbox.intentThreshold);
  await store.setThreadClassification(thread.id, {
    status: d.status, primaryCategory: d.primaryCategory, intentScore: c.intentScore,
    summary: c.summary, classifiedAt: new Date().toISOString()
  });
  await store.setThreadLabels(thread.id, d.labels);
  if (d.alert) await maybeAlertOwner(env, cfg, shop, thread, c.summary, d.primaryCategory, fetchImpl);
}

/**
 * Re-run classification when the sender has written again since the thread was
 * classified. Classification is one-shot on the FIRST message, so a bait opener
 * ("is this Active Paw?" -> other) locked threads out of the affiliate lane when
 * the real pitch arrived in a follow-up (2026-07-04, two live cases). Judges the
 * sender's LATEST new text only (quote-stripped - the quoted copy of our own
 * reply must not colour the verdict). On a lane change it adopts the fresh
 * disposition and retires the stale agent's pending draft so this same sweep's
 * drafting pass re-routes through the right agent; a same-lane or all-quote
 * follow-up just refreshes the stamp so the thread stops re-qualifying.
 */
async function reclassifyOne(env: Env, store: TenantStore, cfg: TenantConfig, shop: string, thread: ThreadRow, fetchImpl: typeof fetch): Promise<void> {
  // In-funnel applicant threads belong to the partnership funnel: their replies
  // are answers WE asked for, so the classifier must never re-file them (the
  // 2026-07-05 Samlarry incident: screening answers full of marketing jargon
  // were reclassified to spam, silently pulling the thread out of the funnel
  // and the Open queue). Stamp and stand down; the funnel owns the thread.
  if (await store.getApplicantByThread(thread.id)) { await store.touchClassifiedAt(thread.id); return; }
  const got = await store.getThreadWithMessages(thread.id);
  const inbound = (got?.messages ?? []).filter((m) => m.direction === 'inbound');
  const latest = inbound[inbound.length - 1];
  if (!latest) return;
  const newText = stripQuotedReply(latest.body_text ?? '').trim();
  if (!newText) { await store.touchClassifiedAt(thread.id); return; } // all-quote: nothing new to judge
  const auth = parseAuthResults(safeHeaders(latest.headers_json));
  const llm = new LlmClient({ openrouter: env.OPENROUTER_API_KEY, openai: env.OPENAI_API_KEY }, fetchImpl);
  const c = await classifyEmail(llm, store, cfg, {
    subject: thread.subject ?? '', body: newText, fromEmail: thread.contact_email, auth
  });
  if (!c) return; // degrade: leave the candidate for the next run
  const d = decideDisposition(c, cfg.inbox.intentThreshold);
  if (d.primaryCategory === (thread.primary_category ?? 'other')) {
    await store.touchClassifiedAt(thread.id); // lane confirmed - keep verdict and draft
    return;
  }
  await store.setThreadClassification(thread.id, {
    status: d.status, primaryCategory: d.primaryCategory, intentScore: c.intentScore,
    summary: c.summary, classifiedAt: new Date().toISOString()
  });
  await store.setThreadLabels(thread.id, d.labels);
  await store.supersedePendingDrafts(thread.id); // the old lane's draft answers the wrong question
  if (d.alert) await maybeAlertOwner(env, cfg, shop, thread, c.summary, d.primaryCategory, fetchImpl);
}

/** Read a closed or converted thread that has a new message; reopen it only
 *  when a customer asks something still unanswered (owner decisions 2026-09-27
 *  and 2026-12-06). A failed reading leaves it for the next run. A pending draft
 *  older than the customer's latest message answers an older question, so it is
 *  retired and the drafting pass writes a fresh one; a newer one (for example a
 *  draft the owner asked for) is kept. */
async function reopenCheckOne(env: Env, store: TenantStore, cfg: TenantConfig, thread: ThreadRow, fetchImpl: typeof fetch): Promise<void> {
  const got = await store.getThreadWithMessages(thread.id);
  if (!got) return;
  const llm = new LlmClient({ openrouter: env.OPENROUTER_API_KEY, openai: env.OPENAI_API_KEY }, fetchImpl);
  const reading = await readThread(llm, store, cfg, {
    subject: thread.subject ?? '', transcript: buildDraftTranscript(got.messages, await threadFilesFor(store, thread.id)), fromEmail: thread.contact_email
  }).catch(() => null);
  if (!reading) return;
  await store.saveThreadReading(thread.id, JSON.stringify(reading));
  if (reading.senderRole === 'customer' && reading.openAsks.length > 0) {
    const latestInbound = [...got.messages].reverse().find((m) => m.direction === 'inbound');
    const pending = await store.getPendingDraft(thread.id);
    if (pending && latestInbound && pending.created_at < latestInbound.created_at) await store.supersedePendingDrafts(thread.id);
    await store.reopenThreadAfterReading(thread.id);
  }
}

/**
 * Attempt to create an invoice proposal for a thread. Returns true when the
 * thread was handled by the invoice path (caller should NOT call draftOne).
 * Returns false to fall through to the reply-draft path.
 *
 * Gate order (§5.7):
 * 1. Idempotency: existing sent invoice → return true (skip).
 * 2. LLM: proposeInvoice → null or !isInvoiceMoment → return false (degrade to reply).
 * 3. Admin scope gate: no write_draft_orders → insert proposed w/ reconnect_required → return true.
 * 4. Catalog: resolveLineRequest for each lineRequest; compute total + caps.
 * 5. Floor: invoiceSendDecision.
 * 6. Insert invoice (proposed).
 * 7. If decision.create → createDraftOrder + sendInvoice. Else leave proposed for HITL.
 *    Return true.
 */
// A failed auto-invoice backs off this long before the sweep re-proposes - stops a
// thread that keeps failing (catalog miss, send error, scope loss) from triggering a
// fresh LLM call + draft attempt every 15-min sweep.
const FAILED_INVOICE_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6h
// Hard backstop on an auto-invoice line quantity, used when a variant's inventory is
// untracked/unknown; tracked stock caps below this.
const HARD_INVOICE_QTY_CAP = 20;

export async function proposeInvoiceOne(
  env: Env,
  store: TenantStore,
  cfg: TenantConfig,
  thread: ThreadRow,
  fetchImpl: typeof fetch = defaultFetch
): Promise<boolean> {
  try {
    // 1. Idempotency: skip if any active (proposed or sent) invoice already exists.
    //    proposed covers the HITL case where the floor held last sweep - avoids
    //    a new LLM call + duplicate proposed row every 15 min until the owner acts.
    if (await store.hasActiveInvoice(thread.id)) return true;

    // 1b. Backoff: a recent FAILED invoice suppresses re-proposal so a persistently-
    //     failing thread isn't re-attempted (LLM + draft) every sweep until cooldown.
    const failedSince = new Date(Date.now() - FAILED_INVOICE_BACKOFF_MS).toISOString();
    if (await store.hasRecentFailedInvoice(thread.id, failedSince)) return true;

    // 2. Build conversation and call proposeInvoice.
    const got = await store.getThreadWithMessages(thread.id);
    if (!got) return false;
    const conversation = got.messages.filter((m) => m.direction === 'inbound').map((m) => m.body_text ?? '').join('\n\n---\n\n');
    const llm = new LlmClient({ openrouter: env.OPENROUTER_API_KEY, openai: env.OPENAI_API_KEY }, fetchImpl);
    const proposal = await proposeInvoice(llm, store, cfg, {
      subject: thread.subject ?? '',
      conversation,
      category: thread.primary_category ?? 'other'
    });
    if (!proposal) return false;        // LLM failure - degrade to reply path
    if (!proposal.isInvoiceMoment) return false; // Not a buying moment - reply instead

    // 3. Admin scope gate: need write_draft_orders.
    const tenant = await store.getTenant();
    const admin = await adminForShop(env, store, fetchImpl);
    if (!admin || !hasScope(tenant?.scopes, 'write_draft_orders')) {
      await store.insertInvoice({
        threadId: thread.id,
        lineItems: [],
        total: 0,
        currency: 'GBP',
        coverText: proposal.coverText,
        confidence: proposal.confidence,
        holdReasons: ['reconnect_required'],
        status: 'proposed'
      });
      return true; // handled - do not fall through to reply
    }

    // 4. Resolve each lineRequest via the catalog.
    const resolvedItems: InvoiceLineItem[] = [];
    let allResolved = true;
    let quantitiesWithinCaps = true;
    for (const req of proposal.lineRequests) {
      const result = await resolveLineRequest(admin, req.query);
      if (result.status === 'resolved' && result.variant) {
        resolvedItems.push({
          variantId: result.variant.variantId,
          sku: result.variant.sku,
          title: result.variant.title || result.variant.variantTitle,
          qty: req.qty,
          priceGbp: result.variant.priceGbp
        });
        // Inventory-aware qty cap: never auto-invoice more than is in stock, bounded by a
        // hard backstop. availableQty<=0 = untracked/unknown (the variant already passed
        // the availableForSale filter) → fall back to the hard cap rather than block.
        const tracked = result.variant.availableQty;
        const cap = tracked > 0 ? Math.min(tracked, HARD_INVOICE_QTY_CAP) : HARD_INVOICE_QTY_CAP;
        if (req.qty < 1 || req.qty > cap) quantitiesWithinCaps = false;
      } else {
        allResolved = false;
        // Unresolved line requests are omitted from resolvedItems; allResolved=false
        // causes invoiceSendDecision to hold the invoice for HITL review.
      }
    }

    const rawTotal = resolvedItems.reduce((sum, li) => sum + li.priceGbp * li.qty, 0);
    const total = Math.round(rawTotal * 100) / 100;

    // 4b. Guard: if catalog resolved nothing, force hold - never call createDraftOrder with empty items.
    const noResolvedItems = resolvedItems.length === 0 || total <= 0;

    // 5. Floor decision.
    const sinceIso = new Date(Date.now() - 86400_000).toISOString();
    const recent = await store.recentInvoiceCount(thread.id, sinceIso);
    const decision = invoiceSendDecision({
      autoInvoice: cfg.inbox.autoInvoice,
      confidence: proposal.confidence,
      threshold: cfg.inbox.invoiceConfidenceThreshold,
      total,
      ceiling: cfg.inbox.invoiceValueCeiling,
      category: thread.primary_category ?? 'other',
      allResolved,
      quantitiesWithinCaps,
      recentInvoiceCount: recent,
      rateLimit: cfg.inbox.invoiceRateLimit
    });

    // 6. Insert invoice row (proposed). Merge no_resolved_items into holdReasons when blocked.
    const finalHoldReasons = noResolvedItems
      ? [...decision.holdReasons, ...(!decision.holdReasons.includes('no_resolved_items') ? ['no_resolved_items'] : [])]
      : decision.holdReasons;
    const invoiceId = await store.insertInvoice({
      threadId: thread.id,
      lineItems: resolvedItems,
      total,
      currency: 'GBP',
      coverText: proposal.coverText,
      confidence: proposal.confidence,
      holdReasons: finalHoldReasons,
      status: 'proposed'
    });

    // 7. If floor passes AND we have items: create draft order + send invoice. Else leave proposed for HITL.
    //    sendInvoice internally flips the invoice to 'sent' and the thread to
    //    'awaiting_customer', so the local path intentionally does not call
    //    setInvoiceStatus('sent') after a successful send.
    const create = decision.create && !noResolvedItems;
    if (create) {
      try {
        const draft = await createDraftOrder(admin, {
          email: thread.contact_email,
          lineItems: resolvedItems.map((li) => ({ variantId: li.variantId, quantity: li.qty })),
          pawscoutInvoiceId: invoiceId
        });
        await store.setInvoiceStatus(invoiceId, 'proposed', {
          draftOrderId: draft.draftOrderId,
          invoiceUrl: draft.invoiceUrl
        });
        const inv = await store.getInvoice(invoiceId);
        if (inv) {
          const res = await sendInvoice(env, store, thread, inv, fetchImpl);
          if (!res.ok) await store.setInvoiceStatus(invoiceId, 'failed');
        }
      } catch (e) {
        console.warn(`inbox invoice send failed for thread ${thread.id}: ${(e as Error).message}`);
        await store.setInvoiceStatus(invoiceId, 'failed');
      }
    }
    // Else: floor held; invoice stays `proposed` for HITL review.

    return true;
  } catch (e) {
    // Defensive: never let a proposal error abort the shop's sweep.
    console.warn(`inbox proposeInvoiceOne failed for thread ${thread.id}: ${(e as Error).message}`);
    return false;
  }
}

/** A fresh pending draft, or noReply when the thread reading found nothing to answer. */
export type ComposeResult = { draftId: string; send: boolean } | { noReply: true };

/**
 * Build and persist a fresh PENDING draft for a thread - conversation → category
 * agent (ground) → LLM draft → optional trusted appendix → compose → insert.
 * Returns the new draftId and whether the sweep should auto-send it, or null if
 * there is nothing to draft / the LLM is unavailable. NEVER sends (the caller
 * decides). Shared by the nightly sweep (which may then auto-send) and the manual
 * Regenerate action (which never does), so both paths produce drafts identically.
 */
export async function composeDraftForThread(
  env: Env, store: TenantStore, cfg: TenantConfig, thread: ThreadRow, fetchImpl: typeof fetch = defaultFetch,
  opts: { force?: boolean } = {}
): Promise<ComposeResult | null> {
  const got = await store.getThreadWithMessages(thread.id);
  if (!got) return null;
  const llm = new LlmClient({ openrouter: env.OPENROUTER_API_KEY, openai: env.OPENAI_API_KEY }, fetchImpl);
  // The thread's file rows: both the reader and the drafter see which files
  // arrived and which were refused (design 2026-11-14, 5.7).
  const filesRead = await threadFilesOrNull(store, thread.id);
  const files = filesRead ?? [];

  // Thread reader first (owner design 2026-09-27). Never blocking: a failed
  // reading is null and everything below runs exactly as it did before. Only
  // when the inbox is on: draftReply returns null when it is off, so a reading
  // would be a paid call for nothing.
  let t = thread;
  const reading: ThreadReading | null = cfg.inbox.enabled
    ? await readThread(llm, store, cfg, {
      subject: thread.subject ?? '', transcript: buildDraftTranscript(got.messages, files), fromEmail: thread.contact_email
    }).catch(() => null)
    : null;
  if (reading) {
    // Bookkeeping writes never block drafting: a D1 hiccup here only loses the record.
    await store.saveThreadReading(thread.id, JSON.stringify(reading))
      .catch((e) => console.warn(`thread reading save failed for ${thread.id}: ${(e as Error).message}`));
    if (reading.supplier) {
      await store.upsertSupplier({
        email: thread.contact_email, threadId: thread.id, facts: reading.supplier, seenAt: thread.last_message_at,
        inboundCount: got.messages.filter((m) => m.direction === 'inbound').length
      }).catch((e) => console.warn(`supplier register write failed for ${thread.id}: ${(e as Error).message}`));
    }
    // "No reply needed" only once we have replied: a first message always gets a draft.
    const weReplied = got.messages.some((m) => m.direction === 'outbound');
    // A partner who sends their PayPal address asks nothing, but it must reach the
    // owner and be confirmed (owner decision 2027-01-01), so it is never left quiet.
    const partnerPayment = !reading.replyNeeded && talksAboutPayment(openInboundText(got.messages))
      && (await approvedPartner(store, thread.contact_email)) !== null;
    if (!opts.force && weReplied && !reading.replyNeeded && !partnerPayment) {
      await store.setThreadStatus(thread.id, 'awaiting_customer');
      return { noReply: true };
    }
    // A first message that is only a greeting (owner decision 2026-12-31): a
    // supplier's Christmas card was answered with the affiliate programme. Every
    // signal must agree that it asks nothing and offers nothing, and a customer, a
    // customer lane or a message with a file is always drafted. It waits in the
    // console, where Draft anyway still drafts.
    if (!opts.force && !weReplied && !reading.replyNeeded && !partnerPayment && !reading.openAsks.length && !reading.offered
        && reading.senderRole !== 'customer' && filesRead !== null && !files.length
        && !(PROTECTED_CATEGORIES as readonly string[]).includes(thread.primary_category ?? '')) {
      await store.setThreadStatus(thread.id, 'awaiting_customer');
      return { noReply: true };
    }
    // Owner ruling 2026-09-28: only these lanes are re-routed. A lane that
    // already names a customer need (a lead, an order, a complaint) keeps its
    // lane and its agent even when the reader says supplier; the register
    // write above still records what they offered.
    if (isSupplierRole(reading.senderRole) && SUPPLIER_REROUTE_FROM.has(thread.primary_category ?? '') && !(await store.getApplicantByThread(thread.id))) {
      await store.setThreadClassification(thread.id, {
        status: 'needs_reply', primaryCategory: 'supplier', intentScore: thread.intent_score, summary: thread.summary, classifiedAt: new Date().toISOString()
      });
      await store.setThreadLabels(thread.id, ['supplier']);
      // Regenerate and Draft anyway (force) retire the old draft themselves,
      // only after the new one exists, so a failed draft never loses it.
      if (!opts.force) await store.supersedePendingDrafts(thread.id);
      t = { ...thread, primary_category: 'supplier' };
    }
  }

  // A reply that adds no new words (design 2026-11-19, 1c/1d): nothing new
  // above the quote, or only a greeting, the store name or punctuation. A
  // message carrying a file is always content (every attachment row is a file
  // the sender chose to send; signature logos are dropped without a row).
  // A file list that could not be read fails open: we cannot tell a file-only
  // reply from a bump, so we draft (final review, 2026-11-20).
  const contentless = !opts.force && filesRead !== null
    && openBatchHasNoNewWords(got.messages, thread.subject, new Set(filesRead.map((f) => f.message_id)));

  // Partnership/affiliate funnel intercept - supersedes the generic drafter for lane threads.
  const partnership = await maybePartnershipDraft(env, store, cfg, t, got, fetchImpl, undefined, reading, { force: opts.force, contentless });
  if (partnership) return partnership;

  // Once we have answered, a reply that adds nothing gets no draft and the
  // thread waits on them (awaiting_customer, which ingest reopens on their next
  // message; never 'closed', which it does not). A first message with no words
  // in its body or subject is marked as empty for the owner.
  if (contentless) {
    await store.setThreadStatus(thread.id, 'awaiting_customer');
    if (!got.messages.some((m) => m.direction === 'outbound')) await store.addThreadLabel(thread.id, 'no-content');
    return { noReply: true };
  }

  const inbound = got.messages.filter((m) => m.direction === 'inbound');
  // Strip each inbound's quoted reply chain so we ground on the customer's NEW text only.
  // The quoted copy of our own prior reply otherwise (a) made the drafter answer a stale
  // earlier turn and (b) leaked our "...@activepaw.co.uk" footer into the destination
  // derivation (a Texas question got a "Delivery to the UK" line).
  const cleaned = inbound.map((m) => stripQuotedReply(m.body_text ?? ''));
  const conversation = cleaned.filter(Boolean).join('\n\n---\n\n')
    || inbound.map((m) => m.body_text ?? '').filter(Boolean).join('\n\n---\n\n'); // fallback: all-quote thread
  // What the customer is asking NOW: every inbound message since our last reply
  // (messages are ASC by received_at), so a multi-turn thread answers what they
  // JUST asked, not a stale earlier turn or a now-irrelevant first classification,
  // and a follow-up sent before we ever replied still carries the first question
  // (Rose thread, 2026-09-06: the bump alone was handed over and the question in
  // her first message was skipped by every draft). May be '' when the open
  // messages were only quotes (drafter then falls back to a brief acknowledgement).
  const latestInbound = openInboundText(got.messages);

  const contact = await store.getContactByEmail(t.contact_email);
  // Build the Admin client defensively: a missing token returns null, and a decrypt
  // failure (bad/rotated key) must degrade to null too, never abort the shop's sweep
  // batch. Agents that need it hedge when admin is null (same as a missing token).
  const admin = await adminForShop(env, store, fetchImpl).catch((e) => {
    console.warn(`inbox admin unavailable for ${t.id}: ${(e as Error).message}`);
    return null;
  });

  // Lazily-authed CJ client for the shipping agent's live nearest-warehouse fallback.
  // Construction is cheap (token fetched only on first freight call); any setup failure
  // degrades to null so the agent keeps the D1 matrix path.
  const cj = await (async () => {
    try {
      if (!(await store.getSupplierCredential('cj'))) return null;
      const vault = await Vault.fromMasterKey(env.PAWSCOUT_MASTER_KEY);
      const f = cjFetchFromEnv(env);
      return new CjClient(() => new CjTokenManager(store, vault, f).getToken(), f);
    } catch (e) {
      console.warn(`inbox cj unavailable for ${t.id}: ${(e as Error).message}`);
      return null;
    }
  })();

  // Dispatch to the category agent. The agent grounds (deterministic, never throws -
  // a miss returns { confident:false }) and supplies its category-specific prompt
  // fragment + grounded facts to the generic drafter. A trusted appendix is appended
  // only when grounding is confident, and is exempt from the money-hold (it is our
  // own trusted figure, not an LLM-emitted price).
  // A category is the classifier's guess about the sender; the message text is
  // what they wrote. 'affiliate' with no partnership ask anywhere in the sender's
  // own words (Rose thread, 2026-09-06: "I am considering recommending your
  // store ... do the products arrive as shown?") is handled as a general
  // enquiry: that agent answers the question asked and raises the programme
  // only if the sender does, where the affiliate agent's prompt sets out the
  // programme first regardless. The funnel above has already stood down for the
  // same reason (its category on-ramp is text-gated by isPartnershipLane).
  const groundedCategory = t.primary_category === 'affiliate' && !cleaned.some(detectPartnershipAsk)
    ? 'other'
    : t.primary_category;
  const agent = agentFor(groundedCategory);
  // Design 2026-12-02: after our final close to a supplier ADDRESS has gone out,
  // on any thread, its later messages get no draft and no owner alert. The
  // thread stays visible in the console, and Draft anyway (force) still drafts.
  if (agent.category === 'supplier' && !opts.force && await store.hasSentTemplateDraftForContact(t.contact_email, [SUPPLIER_CLOSE_TEMPLATE])) {
    await store.setThreadStatus(t.id, 'awaiting_customer');
    return { noReply: true };
  }
  // Grounding gets the INBOUND-ONLY `conversation`: deriveDestinationCountry
  // (product/shipping agents) reads ctx.conversation, and our own outbound text
  // ("...to the UK", "activepaw.co.uk") would corrupt the destination it infers.
  // How much this reply may say about the affiliate programme (owner decision
  // 2026-12-31): one answer for the prompt, the gate and the final clean-up.
  const programmeTold = countProgrammeIntroductions(got.messages) > 0;
  const programme = programmeLevel({
    reading, openText: latestInbound, introduced: programmeTold,
    refusedBefore: cleaned.some(refusesProgramme), affiliateLane: agent.category === 'affiliate',
  });
  const ctx: AgentContext = {
    programme, programmeTold, store, cfg, admin, cj, thread: t, conversation, latestMessage: latestInbound,
    contactEmail: t.contact_email, customerName: contact?.name ?? null,
    productQuery: reading?.productQuery ?? null, llm, reading,
  };
  let grounding = await agent.ground(ctx); // never throws; miss => { confident:false }

  // The DRAFTER instead sees the full two-sided flow (both directions, labeled),
  // so a multi-turn reply fits what has already been said. See buildDraftTranscript.
  const transcript = buildDraftTranscript(got.messages, files);

  // Approved-answers recall (2026-07-12): ground the drafter with vetted past
  // answers to similar questions. Failure degrades to no recall, never blocks.
  let recall: { question: string; answer: string }[] = [];
  try {
    recall = await recallAnswers(store, t.primary_category ?? null, latestInbound);
  } catch (e) { console.warn(`answer recall failed for ${t.id}: ${(e as Error).message}`); }

  // What the file rows say arrived (design 2026-11-14, section 6): files held
  // from this contact on any thread, and the refused files and any file record
  // on the open inbound messages. The honest-file rules read this, never the text.
  const fileCtx = buildFileContext(await contactFilesFor(store, t.contact_email), files, got.messages);
  // Design 2026-12-02: the supplier final close asks nothing and is followed by
  // quiet, so it never stands in for an owed file sentence (a file they mentioned
  // that never arrived, or one we refused). That reply is a short follow-up.
  if (supplierTouchOf(grounding) === 'final_close') {
    const owedFiles = fileAsksOwed(fileCtx, latestInbound);
    if (owedFiles.missing || owedFiles.refused) grounding = withSupplierTouch(grounding, 'follow_up');
  }

  // Supplier lane (design 2026-11-14, 8.1): the register row, freshly merged
  // above, and our replies on every thread with this supplier, so a question
  // asked once is never asked again on their next thread. Either read failing
  // degrades to the thread-only behaviour, never to a failed draft.
  const supplierLane = agent.category === 'supplier';
  const supplierRow = supplierLane ? await store.getSupplier(t.contact_email).catch(() => null) : null;
  const contactOutbound = supplierLane ? await store.outboundBodiesForContact(t.contact_email).catch(() => undefined) : undefined;

  // The greeting name (design 2026-11-14, 8.3): the From name unless it is
  // poor ("Cat Cages/HOMWOOD", "Growvia"), then the name they sign with, only
  // when it appears in their own text.
  const greetAs = greetingName(contact?.name, reading?.senderName, t.contact_email, {
    senderText: cleaned.join('\n\n'), company: reading?.supplier?.company ?? supplierRow?.company,
  });

  const draft = await draftReply(llm, store, cfg, {
    agent, grounding, subject: t.subject ?? '', conversation: transcript, latestMessage: latestInbound,
    customerName: greetAs, customerEmail: t.contact_email, recall,
    priorOutbound: outboundBodies(got.messages), admin, reading, files: fileCtx, supplierRow, contactOutbound,
    // The supplier lane never mentions the programme and has its own check for it.
    programme: supplierLane ? undefined : programme
  });
  if (!draft) return null; // degrade: retry next sweep

  const appendix = grounding.confident ? agent.deterministicAppendix(grounding) : null;
  // The agent's P.S. rides only the FIRST reply of a thread (no outbound yet) so a
  // multi-turn conversation is not stamped with the same nudge on every message.
  const firstReply = !got.messages.some((m) => m.direction === 'outbound');
  const composed = composeAgentDraft(draft, appendix, signingDepartment(agent, draft.bodyText, reading), firstReply ? agent.postscript ?? null : null);

  // Auto-send gating: per-agent opt-in behind the global Auto switch, computed on the
  // LLM body ONLY (composed.quotesPriceOrder) so a trusted appendix figure does not
  // itself trip the money-hold.
  const agents = resolveAgents(cfg.inbox);
  const agentAutosend = cfg.inbox.autosend && agents[agent.category].autosend;
  const sinceIso = new Date(Date.now() - 86400_000).toISOString();
  const recentAutoCount = await store.recentAutoSendCount(t.contact_email, sinceIso);
  // Owner rule 2026-09-04: a reply that repeats one we already sent on this thread
  // never auto-sends (the reviser was asked for a shorter one first; this is the
  // backstop when it came back the same).
  const repeatsPrior = repeatsPriorOutbound(composed.bodyText, outboundBodies(got.messages));
  const decision = autoSendDecision({
    autosend: agentAutosend, confidence: draft.confidence, threshold: cfg.inbox.autoConfidenceThreshold,
    quotesPriceOrOrder: composed.quotesPriceOrder, bodyText: draft.bodyText,
    category: agent.category, recentAutoCount, repeatsPrior
  });
  // A supplier reply that still promises something after the revisions is held
  // for the owner with a named reason (owner decision 2026-09-27).
  const supplierHold = agent.category === 'supplier' && promisesSupplier(draft.bodyText);
  // Named holds: a supplier promise, or a sourced item the owner must import
  // before the offer goes out (owner decision 2026-09-30).
  const held = withExtraHolds(decision, [
    ...(supplierHold ? ['supplier_commitment'] : []),
    ...(grounding.holdReason ? [grounding.holdReason] : []),
    // Still not answered, or still pitching the programme, after the revisions
    // and the clean-up (owner decision 2026-12-31).
    ...(draft.unanswered?.length ? ['question_unanswered'] : []),
    ...(!supplierLane && exceedsProgramme(draft.bodyText, programme) ? ['programme_not_asked'] : []),
    // A reply still claiming a file we never held, or (supplier lane) still
    // asking for one they already sent, after the revisions (design section 6).
    ...fileHoldReasons(draft.bodyText, fileCtx, agent.category === 'supplier'),
  ]);
  const holdReasons = held.holdReasons;
  const send = held.send;

  const draftId = await store.insertDraft({
    threadId: t.id, bodyText: composed.bodyText, bodyHtml: renderReplyHtml(composed.bodyText),
    confidence: draft.confidence, quotesPriceOrder: composed.quotesPriceOrder,
    commercialIntent: draft.commercialIntent, holdReasons,
    model: (resolveChain(cfg, 'text')[0] as { models: string[] }).models[0], status: 'pending',
    meta: draftMetaFromGrounding(grounding)
  });
  return { draftId, send }; // trusted appendix no longer force-holds
}

/** A held sourcing offer remembers the supplier item it quoted, so the send
 * can refuse it once that item has changed (aramid 53d7292e). */
export function draftMetaFromGrounding(grounding: Grounding): DraftMeta | undefined {
  // The supplier final close is keyed, so sending it quiets the address (design 2026-12-02).
  if (supplierTouchOf(grounding) === 'final_close') return { template: SUPPLIER_CLOSE_TEMPLATE };
  if (grounding.holdReason !== 'sourcing_offer') return undefined;
  const pid = (grounding.data as { sourcingPid?: unknown } | undefined)?.sourcingPid;
  return typeof pid === 'string' && pid ? { sourcingPid: pid } : undefined;
}

async function draftOne(env: Env, store: TenantStore, cfg: TenantConfig, thread: ThreadRow, fetchImpl: typeof fetch): Promise<void> {
  const r = await composeDraftForThread(env, store, cfg, thread, fetchImpl);
  if (!r || !('draftId' in r)) return;
  if (r.send) {
    const draftRow = await store.getDraft(r.draftId);
    // Re-fetch: composeDraftForThread may have re-routed the thread's category
    // (e.g. the supplier re-route) between our stale `thread` param and now, so
    // sendReply must label and reply-address off the CURRENT row, never the one
    // captured before drafting (controller ruling, task 9).
    const fresh = await store.getThreadWithMessages(thread.id);
    if (draftRow && fresh) await sendReply(env, store, cfg, fresh.thread, draftRow, undefined, fetchImpl);
  }
}

/** Which desk signs a reply (design 2026-11-14, 7.1). A partnership reply
 * drafted in the general lane (the reading says marketer or creator, or the
 * body carries the affiliate apply link, which covers a failed reading) is
 * signed "Active Paw Partnerships"; a customer enquiry in that lane stays with
 * Customer Support, and every other lane keeps its own desk. Lives here, not in
 * draft.ts: partnership.ts imports draft.ts, so draft.ts must not import it. */
export function signingDepartment(
  agent: Pick<CategoryAgent, 'category' | 'department'>, body: string, reading: ThreadReading | null
): Department {
  if (agent.category !== 'other') return agent.department;
  const partnerRole = reading?.senderRole === 'marketer' || reading?.senderRole === 'creator';
  return partnerRole || body.includes(AFFILIATE_APPLY_URL) ? 'partnership' : agent.department;
}

/** Combine the LLM body with an optional TRUSTED appendix and the deterministic
 * department footer. PURE. The money flag is computed on the LLM body ONLY, so a
 * trusted appendix figure (freight/tracking) is exempt and does not by itself force
 * HITL. Ordering matters: any LLM sign-off is stripped from the BODY before the
 * appendix attaches (so a stray sign-off can never sit above the appendix), then the
 * footer closes the draft. The footer lives IN the stored draft body - nothing is
 * appended at send time - so HITL review is exactly what the customer receives. */
export function composeAgentDraft(
  draft: { bodyText: string; quotesPriceOrOrder: boolean },
  appendix: string | null,
  department?: Department,
  postscript?: string | null
): { bodyText: string; quotesPriceOrder: boolean } {
  const quotesPriceOrder = draft.quotesPriceOrOrder || mentionsMoney(draft.bodyText);
  const base = department ? stripTrailingSignoff(draft.bodyText.trimEnd()) : draft.bodyText;
  const withAppendix = appendix ? `${base.trimEnd()}\n\n${appendix}` : base;
  let bodyText = department ? applyFooter(withAppendix, department) : withAppendix;
  if (postscript) bodyText = sanitizeOutbound(`${bodyText}\n\n${postscript}`);
  return { bodyText, quotesPriceOrder };
}
