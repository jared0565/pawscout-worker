import { Hono } from 'hono';
import type { Context } from 'hono';
import { RequestedTokenType } from '@shopify/shopify-api';
import { type Env, type TenantConfig, type TenantRow, SYNDICATE_CHANNEL_KEYS, mergeSyndicate, type SyndicateChannelConfig, DEFAULT_LLM, type LlmConfig, type ModelMenuConfig } from './types';
import { makeShopify } from './shopify';
import { Vault } from './vault';
import { TenantStore, listActiveShops } from './tenant-store';
import { readFeed, type Feed } from './models-feed';
import { buildMenu, effectiveMenu, type MenuGroup } from './model-menu';
import { checkModelSave, usageMix, MIX_WINDOW_DAYS, type SlotName } from './model-save';
import { probeModel } from './model-probe';
import { selectedStatus, type SlotStatus } from './model-watch';
import { ingestParsed } from './inbox/ingest';
import { parseInbound, describeParts } from './inbox/mime';
import { serveInboxFile, eraseOwedFiles } from './inbox/attachments';
import { runInboxClassifySweep } from './inbox/sweep';
import { keepUnstoredInbound, retryDeadLetteredInbound } from './inbox/dead-letter';
import { beginAuth } from './auth/install';
import { handleCallback } from './auth/callback';
import { ensureInstalled } from './auth/ensure-installed';
import { handleUninstall } from './auth/uninstall';
import { resolveShopFromToken } from './console/session';
import { connectCj, saveGates, savePricing, saveLlm, saveModelMenu, saveAddons, saveCollectionMap, getStatus, getInsights, getGlance, getAudit, getAuditConversation, saveGbFreeUk, getPartners, createPartner, partnerVoucherAction, getPartnerOrders, removeQueuedPartner, parseHoldReasons } from './console/routes';
import { listInboxThreads, getInboxThread, setInboxStatus, setInboxLabels, getInboxConfig, saveInboxConfig, approveDraft, regenerateDraft, applyDraftTemplate, queuePartnerFromThread, setPartnerConsentFromThread, unblockSender, unblockSenderByEmail, listBlockedSenders, listSuppliersRoute, updateSupplierRoute, startSupplierBackfillRoute, draftAnyway } from './inbox/routes';
import { buildInvoiceForThread, discardInvoice, searchCatalog, adminForShop } from './inbox/invoice-routes';
import { validateCampaignPayload, resolveCampaignAudience, sendCampaignBatch, sendCampaignTest, campaignForUi, ownerTestAddress, campaignSendBlock, type CampaignAudience } from './campaigns';
import { collectSystemStates } from './system-states';
import { validateEventRequest, findOverlappingPromo, createEventDiscount, buildEventCampaign, eventDayLabel } from './storewide-event';
import { reservedWindowClash, templateByKey } from './event-catalogue';
import { ensureRecurringDiscount, retireRecurringDiscount, refreshPublicEventFeed, buildPublicEventFeed, listRecurringForConsole } from './recurring-events';
import { runBlogPipeline, enrichBlogPost, proposeBlogTopics, listPostsSynced, regenerateArticle } from './blog/pipeline';
import { reserveDeepResearch } from './blog/research';
import { runArticleHealth } from './blog/article-health';
import type { BlogBrief } from './blog/types';
import { issueVoucher, fetchActiveOrderPromos, voucherDateLabel, deactivateVoucherDiscount } from './affiliate-discounts';
import { hashBuyerEmail } from './affiliate-attribution';
import { buildVoucherInviteWithCode } from './inbox/partnership';
import { renderReplyHtml } from './inbox/draft';
import { consolePage } from './console/page';
import { validateCjKey, CjClient, CjTokenManager, cjFetchFromEnv, chooseOrigin, diagOrderId, cjKeyAccountId, type CjDetail } from './cj';
import { startInquiryImport, inquiryImportStatus, isStaleImporting, refreshSourcingDraft } from './sourcing/inquiry-import';
import { inquiryDestination } from './sourcing/destination';
import { supplierSearchForThread } from './sourcing/console-search';
import { overseasClickPlan, overseasFlag } from './sourcing/lane-route';
import { previewPricedDetail } from './variant-freight';
import { registerWebhooks, ensureWebhooks, ORDER_EVENT_TOPICS, type RegisterWebhook } from './webhooks';
import { cancelledOrderId, refundInfo, applyCancel, applyRefund, type OwnerAlert } from './order-cancel';
import { alertOwner } from './owner-alert';
import { deliverOrderAlert, recordAlertDue } from './order-alert';
import { deleteSupplierOrder, supplierDeleteRefusal } from './order-supplier-delete';
import { ORDER_ACTIONS, ORDER_ACTION_LABELS, allowedOrderActions, NOT_ALLOWED_TEXT, BUSY_TEXT, MOVED_ON_TEXT, CANCEL_SCOPE_MISSING_TEXT } from './order-actions';
import { pressDecline, type DeclineDeps } from './order-decline';
import { onWebhookFailure } from './webhook-retry';
import { validateGatesPayload, validatePricingPayload, validateLlmPayload, validateModelMenuPayload, validateAddonsPayload, validateCollectionMap, validatePartnerPayload, validateSelfServePayload } from './validate';
import { sendEmail, SENDING_DOMAIN } from './email';
import { verifySvixSignature, parseResendEvent, applyResendEvent, getTrackingStatus, enableTracking, ensureEventsWebhook } from './resend-events';
import { checkPrivacyPolicy, applyPrivacyPolicy } from './legal-policy';
import { listTrafficBoard, validateTrafficPayload, trafficChannelForUi } from './traffic';
import { getTrafficActivity, parseWindow } from './traffic-quality';
import { verifyAppProxy } from './proxy/verify';
import { verifyUnsubToken } from './retention';
import { searchBackfill, normalizeKeyword, stripCardPrices } from './proxy/search';
import { LlmClient, classifyKeyword, curateProduct, pickHeroImage, rewriteDescription } from './llm';
import { buildPreview, getDetailPreferWarehouse, curateDetailImages, confirmAndImport, reconcileAddonVisibility, reconcileHeroImages, reconcileCatalogImages, reconcileDescriptions, reconcileCategories } from './proxy/import';
import { setProductNote } from './proxy/product-note';
import { makeAdminGraphql } from './shopify-admin';
import { validateSeller, issueSalesInvoice, sendSalesInvoice, listSalesInvoices, renderInvoicePdf, pdfBase64 } from './sales-invoice';
import { getProfitConsole, saveProfitFlags, archiveProfitProduct, clearProfitDecisions, setProfitKeepAction, rejectProfitMatch, recalibrateProfitDrops } from './profit-console';
import { runProfitAgent, competitorSignal, judgeImportedLink } from './profitability';
import { ebayFromEnv } from './market';
import { productInventoryItems } from './proxy/inventory';
import { readDeliveryConfig, syncSignatureProfiles } from './shipping/delivery-profile';
import { resolveShipConfig } from './shipping/ship-config';
import { resolveLogistics } from './logistics';
import { runDailyMaintenance, resumeDailyMaintenance, runMarketVisibilityReconcile, runProfitAgentSweep, restoreCulledProducts, syncStoreInventory, refillCollections, backfillArchivedRedirects, JOB_STAMP_TTL_DAYS, JOB_STAMP_ORDER_HOOKS } from './jobs';
import { maybeAffiliatePayoutReminder } from './affiliate-payout-reminder';
import { debrandCatalog } from './catalog-debrand';
import { runOrderPipeline, runOrderPipelineForShop } from './fulfil-run';
import { moneyView } from './order-money-run';
import { moneyRowText } from './order-money';
import { runSyndicationSweep, ensurePack, sendChannel, runSyndicationForShop } from './syndicate/run';
import { blotatoFromEnv } from './syndicate/blotato';
import { parseOrderWebhook, validateOrder, FULFIL_GRACE_MINUTES } from './fulfil';
import { attributePaidOrder } from './inbox/attribution';
import { firecrawlCjSearch } from './firecrawl';
import { handleAffiliateApply, renderApplyForm, renderTermsPage, GENERIC_APPLY_MESSAGE, type ApplyFields } from './affiliate/apply';
import { handleAffiliateVerify, EXPIRED_HTML as AFFILIATE_VERIFY_EXPIRED_HTML } from './affiliate/verify';
import { runAffiliateScreenSweep } from './affiliate/screen';
import { runScopeWatch, probeGrantedScopes, missingScopes, ORDER_CANCEL_SCOPES } from './shopify-scopes';
import { getApplicationsConsole, approveApplicationAnyway, declineApplicationById } from './affiliate/console';
import { defaultFetch } from './safe-fetch';
import { handlePortalLogin, handlePortalGet, handlePortalData, SESSION_COOKIE_NAME, SESSION_COOKIE_PATH, SESSION_MAX_AGE_SECONDS, PORTAL_DARK_HTML, GENERIC_LOGIN_HTML } from './affiliate/portal';
import { getCookie, setCookie } from 'hono/cookie';
import { healthReport } from './health';

export const app = new Hono<{ Bindings: Env }>();

function makeRegistrar(env: Env): RegisterWebhook {
  return (shop, accessToken) => registerWebhooks(shop, accessToken, env.SHOPIFY_APP_URL);
}

// ONE door for every order-webhook owner alert (orders-cancelled, refunds-create).
// The intent to alert is recorded BEFORE this route answers: recordAlertDue
// is awaited here, on the route's own turn, so it survives even if the
// platform ends this isolate right after the response - only the send itself
// (and its own trail marker) rides in waitUntil, past dueRecorded: true so it
// writes no second due row. When recordAlertDue cannot record the alert as
// due, this throws so the caller's try/catch answers 500 and Shopify
// redelivers into what applyCancel/applyRefund will treat as an untold
// repeat. The promise handed to waitUntil carries its own .catch, like its
// neighbour a few lines below in /webhooks/orders-paid
// (store.recordEvent(...).catch(() => undefined)), even though
// deliverOrderAlert itself never throws.
async function sendOrderAlert(c: Context<{ Bindings: Env }>, store: TenantStore, cfg: TenantConfig, shopifyOrderId: string, alert: OwnerAlert): Promise<void> {
  if (!(await recordAlertDue(store, shopifyOrderId, alert))) {
    throw new Error('owner alert could not be recorded as due');
  }
  c.executionCtx.waitUntil(
    deliverOrderAlert(store, shopifyOrderId, alert, (subject, text) => alertOwner(c.env, cfg, subject, text), { dueRecorded: true }).catch(() => undefined)
  );
}

// The shared failure contract for the three order webhook routes below
// (orders-paid, orders-cancelled, refunds-create). Shopify only redelivers a
// delivery that did NOT get a 2xx, so before this a database blip while a
// handler ran could lose a paid order, a cancel or a refund for good, even
// though every handler is idempotent and a redelivery would have healed it.
// This is the one place that decides what "processing threw" answers with:
// log the error server side only (the thrown message never goes into an
// alert or a trail - a supplier's or Shopify's error text can echo customer
// data), then let onWebhookFailure count this delivery and say whether to
// ask Shopify to try again. cfg can be null when the throw happened before a
// config was even found; in that case, and only when onWebhookFailure has
// decided this delivery has earned an alert, one more config read is tried
// here (a blip that has already cleared by now is common enough to be worth
// the extra read). If that also comes back empty, the event is being given
// up on with nobody to tell - the one thing this route can still do is say
// so loudly, with the topic and the order id, never the thrown error's
// message and never anything from the payload.
async function handleOrderWebhookFailure(
  c: Context<{ Bindings: Env }>, store: TenantStore, cfg: TenantConfig | null,
  webhookId: string | null, topic: string, orderId: string, err: unknown
): Promise<Response> {
  console.error(`${topic} webhook processing failed for ${store.shop}: ${err instanceof Error ? err.message : String(err)}`);
  const result = await onWebhookFailure(store, { webhookId, topic, orderId });
  if (result.alert) {
    const target = cfg ?? await store.getConfig().catch(() => null);
    if (target) {
      c.executionCtx.waitUntil(alertOwner(c.env, target, result.alert.subject, result.alert.text).catch(() => undefined));
    } else {
      console.error(`${topic} webhook order ${orderId || '(unknown)'} was abandoned after repeated failures - the owner could not be alerted because no tenant config could be read`);
    }
  }
  return c.text(result.status === 200 ? 'ok' : 'error', result.status);
}

/** ORDER_EVENT_TOPICS-scoped projection of a fresh or stored WebhookStatus,
 *  shared by /api/orders (via parseStoredHooks below) and the "Check order
 *  events" button (/api/ensure-webhooks). Before this, the button route
 *  handed the console the raw status while /api/orders handed it this
 *  projection, so pressing the button during an outage reintroduced the
 *  exact confident MISSING list the page-load path had just removed. One
 *  function, both doors.
 *
 *  The projection is scoped to ORDER_EVENT_TOPICS specifically because that is
 *  what the console's "Order events: ..." line is about: a missing
 *  APP_UNINSTALLED alone must never print "a cancel or refund can go
 *  unnoticed" - only ORDERS_PAID / ORDERS_CANCELLED / REFUNDS_CREATE do. `ok`
 *  is computed from the FILTERED list, never passed through the raw status's
 *  own `ok`, precisely so an unrelated missing APP_UNINSTALLED cannot flip it.
 *  An unverified status is unknown, not missing: `missing` comes back empty
 *  regardless of what the underlying check found, and `error` carries the
 *  first stored message (or a generic fallback) instead. */
export function projectHooks(
  status: { verified: boolean; missing: string[]; errors: string[]; checkedAt: string }
): { ok: boolean; missing: string[]; checkedAt: string; error: string | null } {
  if (!status.verified) {
    const firstError = typeof status.errors[0] === 'string' && status.errors[0] ? status.errors[0] : 'check failed';
    return { ok: false, missing: [], checkedAt: status.checkedAt, error: firstError };
  }
  const missing = status.missing.filter((t) => ORDER_EVENT_TOPICS.includes(t));
  return { ok: missing.length === 0, missing, checkedAt: status.checkedAt, error: null };
}

/** Validates a stored order-webhooks payload's shape: requires boolean `ok`,
 *  boolean `verified`, array `missing`, string `checkedAt` before trusting
 *  anything in it; a parseable but wrong-shaped value (including anything
 *  stored before `verified` existed) is reported as never checked, not as a
 *  false status - and then hands the validated shape to projectHooks for the
 *  same ORDER_EVENT_TOPICS-scoped projection the button route shares. */
export function parseStoredHooks(raw: string | null): { ok: boolean; missing: string[]; checkedAt: string; error: string | null } | null {
  if (!raw) return null;
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
  if (
    typeof parsed.ok !== 'boolean' ||
    typeof parsed.verified !== 'boolean' ||
    !Array.isArray(parsed.missing) ||
    typeof parsed.checkedAt !== 'string'
  ) {
    return null;
  }
  const errors = Array.isArray(parsed.errors) ? (parsed.errors as string[]) : [];
  return projectHooks({ verified: parsed.verified, missing: parsed.missing as string[], errors, checkedAt: parsed.checkedAt });
}

/** Core of /api/order-events, factored out for direct testing. This repo's
 *  convention (see tests/affiliate-console.test.ts) is that a session-authed
 *  /api route is tested as a plain function with the Hono handler left as a
 *  thin wrapper, because no test drives a session-token route through
 *  app.request - there is no way to mint a session token
 *  `shopify.session.decodeSessionToken` will accept without the real signing
 *  internals @shopify/shopify-api keeps private. A missing or non-string id
 *  is a bad request, distinct from a well-formed id with no row. `store` is
 *  always built from the session-resolved shop, never from the request body,
 *  so calling this with two different shops' stores is exactly what pins
 *  tenant isolation for this route. */
export async function orderEventsForOrder(
  store: TenantStore, rawId: unknown
): Promise<{ status: 200 | 400 | 404; body: { ok: true; events: { seq: number; at: string; kind: string; detail: string | null }[] } | { ok: false; error: string } }> {
  const id = typeof rawId === 'string' && rawId ? rawId : '';
  if (!id) return { status: 400, body: { ok: false, error: 'Missing order id' } };
  if (!(await store.getOrder(id))) return { status: 404, body: { ok: false, error: 'Order not found' } };
  const events = (await store.listOrderEvents(id)).map((e) => ({ seq: e.seq, at: e.at, kind: e.kind, detail: e.detail }));
  return { status: 200, body: { ok: true, events } };
}

app.get('/auth', (c) => beginAuth(makeShopify(c.env), c.req.raw));

app.get('/auth/callback', async (c) => {
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  return handleCallback(makeShopify(c.env), c.env.DB, vault, c.req.raw, makeRegistrar(c.env));
});

app.get('/app', (c) => consolePage(c.env.SHOPIFY_API_KEY));

// Liveness + deployed commit for the smoke test and for anyone with curl.
// Public by design: see src/health.ts for what it may and may not reveal.
app.get('/healthz', async (c) => {
  const report = await healthReport(c.env);
  return c.json(report, report.ok ? 200 : 503, { 'Cache-Control': 'no-store' });
});

// Public one-click unsubscribe for ALL marketing email (reorder reminders and
// campaigns share one suppression list - opting out once covers both). The
// token is an HMAC over (shop, email) - unforgeable without SHOPIFY_API_SECRET.
// Handles GET (link click) and POST (RFC 8058 List-Unsubscribe-Post one-click).
const handleUnsubscribe = async (c: Context<{ Bindings: Env }>) => {
  const url = new URL(c.req.url);
  const shop = url.searchParams.get('shop') ?? '';
  const email = (url.searchParams.get('email') ?? '').toLowerCase();
  const token = url.searchParams.get('token') ?? '';
  if (!(await verifyUnsubToken(shop, email, token, c.env.SHOPIFY_API_SECRET))) {
    return c.html('<p>This unsubscribe link is invalid.</p>', 400);
  }
  await new TenantStore(c.env.DB, shop).recordUnsubscribe(email, new Date().toISOString());
  return c.html('<p>You have been unsubscribed from Active Paw marketing emails (reminders, news and offers). Sorry to see you go! Emails about orders you place are not affected.</p>');
};
app.get('/unsubscribe', handleUnsubscribe);
app.post('/unsubscribe', handleUnsubscribe);

// Inbound email files (design 2026-11-14, 5.5): a signed, short-lived,
// download-only link the console opens in a new tab. Deliberately outside the
// session auth below: the HMAC signature over shop, id and expiry is the
// authority, and the record is looked up under the signed shop only.
app.get('/inbox-file/:id', (c) => serveInboxFile(c.env, c.req.param('id'), c.req.query(), Math.floor(Date.now() / 1000)));

// --- /api/* : session-token authed (embedded console) ---
// Resolves the shop from the App Bridge session token and, on a managed install,
// lazily mints + persists an offline access token via token exchange (first call only).
async function shopOf(c: Context<{ Bindings: Env }>): Promise<string | Response> {
  const shopify = makeShopify(c.env);
  const authHeader = c.req.header('Authorization') ?? null;
  const r = await resolveShopFromToken(authHeader, c.env.SHOPIFY_API_KEY, (t) => shopify.session.decodeSessionToken(t));
  if (!r.ok) return c.json({ ok: false, error: r.error }, r.status as 401);

  const sessionToken = authHeader!.slice('Bearer '.length); // authHeader is non-null once resolve succeeds
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  try {
    await ensureInstalled(c.env.DB, vault, r.shop, sessionToken, async (shop, token) => {
      const { session } = await shopify.auth.tokenExchange({
        shop,
        sessionToken: token,
        requestedTokenType: RequestedTokenType.OfflineAccessToken
      });
      return { accessToken: session.accessToken ?? '', scope: session.scope ?? '' };
    }, makeRegistrar(c.env));
  } catch {
    // Never surface token-exchange internals (which can echo the grant) to the browser.
    return c.json({ ok: false, error: 'Install handshake failed' }, 401);
  }
  return r.shop;
}

app.post('/api/status', async (c) => { const s = await shopOf(c); if (typeof s !== 'string') return s; return c.json(await getStatus(c.env.DB, s)); });
app.post('/api/insights', async (c) => { const s = await shopOf(c); if (typeof s !== 'string') return s; return c.json(await getInsights(c.env.DB, s)); });
// Glance (Phase 3): the landing view's aggregate - counts, attention queue,
// activity and cron-health stamps in one call. Read-only.
app.post('/api/glance', async (c) => { const s = await shopOf(c); if (typeof s !== 'string') return s; return c.json(await getGlance(c.env.DB, s)); });
// Audit (2026-07-04): read-only contact roll-up + per-contact conversation.
app.post('/api/audit', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { category?: string; before?: string } = {};
  try { body = await c.req.json(); } catch {}
  return c.json(await getAudit(c.env.DB, s, { category: body.category, before: body.before }));
});
app.post('/api/audit/conversation', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { email?: string } = {};
  try { body = await c.req.json(); } catch {}
  return c.json(await getAuditConversation(c.env.DB, s, body.email));
});
// Partners (2026-07-04): affiliate voucher trials - register a collaborator's
// code, watch its attributed sales/commission, revoke it, stamp payouts.
app.post('/api/partners', async (c) => { const s = await shopOf(c); if (typeof s !== 'string') return s; return c.json(await getPartners(c.env.DB, s)); });
app.post('/api/partners/create', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validatePartnerPayload(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  return c.json(await createPartner(c.env.DB, s, v.value));
});
app.post('/api/partners/voucher', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { voucherId?: string; action?: string; method?: unknown; reference?: unknown; note?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const r = await partnerVoucherAction(c.env.DB, s, body.voucherId, body.action,
    { method: body.method, reference: body.reference, note: body.note });
  // Revoke now really turns the code off in Shopify too (write_discounts,
  // 2026-07-05). Best-effort: the ledger revocation above already succeeded;
  // a Shopify failure is reported so the owner knows to disable it by hand.
  if (r.ok && body.action === 'revoke') {
    const store = new TenantStore(c.env.DB, s);
    const code = (await store.listAffiliateVouchers()).find((v) => v.voucher_id === body.voucherId)?.code;
    const admin = code ? await adminForShop(c.env, store).catch(() => null) : null;
    const d = admin && code ? await deactivateVoucherDiscount(admin, code) : { ok: false as const, error: 'Shopify connection unavailable' };
    return c.json({ ...r, shopifyDeactivated: d.ok, ...(d.ok ? {} : { shopifyNote: d.error }) });
  }
  return c.json(r);
});
app.post('/api/partners/orders', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { voucherId?: string } = {};
  try { body = await c.req.json(); } catch {}
  return c.json(await getPartnerOrders(c.env.DB, s, body.voucherId));
});
// One-click voucher issue (2026-07-05, performance-test policy): conflict-aware
// window (never launches into a running storewide event) -> Shopify code ->
// ledger row -> if the email has an applicant thread, the code invite is staged
// there as a pending draft for the owner to approve (HITL send).
app.post('/api/partners/issue', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { email?: unknown; name?: unknown; pctOff?: unknown; commissionPct?: unknown; trialDays?: unknown; usageLimit?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const email = typeof body.email === 'string' && body.email.includes('@') ? body.email.trim().toLowerCase() : '';
  if (!email) return c.json({ ok: false, error: 'email required' }, 400);
  const pctOff = typeof body.pctOff === 'number' && body.pctOff >= 1 && body.pctOff <= 50 ? body.pctOff : NaN;
  const commissionPct = typeof body.commissionPct === 'number' && body.commissionPct >= 0 && body.commissionPct <= 20 ? body.commissionPct : NaN;
  if (!Number.isFinite(pctOff) || !Number.isFinite(commissionPct)) return c.json({ ok: false, error: 'pctOff must be 1-50 and commissionPct 0-20' }, 400);
  const trialDays = typeof body.trialDays === 'number' && body.trialDays >= 7 && body.trialDays <= 90 ? Math.round(body.trialDays) : undefined;
  const usageLimit = typeof body.usageLimit === 'number' && body.usageLimit >= 1 && body.usageLimit <= 1000 ? Math.round(body.usageLimit) : undefined;
  const store = new TenantStore(c.env.DB, s);
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify connection unavailable' });
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null;
  const r = await issueVoucher(store, admin, { email, name, pctOff, commissionPct, trialDays, usageLimit });
  if (!r.ok) return c.json(r);
  let invitedThreadId: string | null = null;
  const appl = await store.getApplicantByEmail(email);
  if (appl) {
    const bodyText = buildVoucherInviteWithCode(name, {
      code: r.code, pctOff: r.pctOff, commissionPct: r.commissionPct,
      startsAtLabel: voucherDateLabel(r.startsAt), endsAtLabel: voucherDateLabel(r.endsAt),
      deferred: r.deferredBehind !== null
    });
    await store.supersedePendingDrafts(appl.thread_id);
    await store.insertDraft({
      threadId: appl.thread_id, bodyText, bodyHtml: renderReplyHtml(bodyText),
      confidence: null, quotesPriceOrder: false, holdReasons: [], model: 'partnership-screen', status: 'pending'
    });
    await store.setThreadStatus(appl.thread_id, 'needs_reply');
    await store.setApplicantStage(appl.thread_id, 'passed_to_form', null);
    invitedThreadId = appl.thread_id;
  }
  return c.json({ ...r, invitedThreadId });
});
// Trial-code queue removal (the add side lives at /api/inbox/queue-partner,
// next to the thread it is triggered from).
app.post('/api/partners/queue-remove', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { partnerId?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  return c.json(await removeQueuedPartner(c.env.DB, s, body.partnerId));
});
// Promo/scope probe for the Partners view: lists running + scheduled storewide
// promotions (what voucher timing schedules around) and doubles as the
// write_discounts grant check.
app.post('/api/partners/discount-status', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: true, scope: false, promos: [], note: 'Shopify connection unavailable' });
  const r = await fetchActiveOrderPromos(admin);
  if (!r.ok) return c.json({ ok: true, scope: false, promos: [], note: r.reconnectRequired ? 'reconnect_required' : r.error });
  return c.json({ ok: true, scope: true, promos: r.promos });
});
// --- Storewide events (2026-07-06): console lifecycle over Shopify discounts ---
// The Shopify discount is the ONLY record (no events table - a second copy of
// the dates is exactly what drifted in the WELCOME10 incident). The schedule
// lives inside the discount, so the code is refused at checkout outside its
// window, and the storefront modal follows /public/event live. The event card
// reads current promos through /api/partners/discount-status (same probe).
app.post('/api/event/create', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validateEventRequest(body);
  if (!v.ok) return c.json(v, 400);
  const stageCampaign = (body as Record<string, unknown>).stageCampaign !== false;
  const store = new TenantStore(c.env.DB, s);
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify connection unavailable' });
  // Reserved dates: bank-holiday windows belong to their pre-built recurring
  // events, enabled or not - a custom event can never be allocated onto them.
  const reserved = reservedWindowClash(v.value.startsAt, v.value.endsAt);
  if (reserved) {
    return c.json({ ok: false, error: `Those dates are the ${reserved.template.name} window (${eventDayLabel(reserved.window.startsAt)} to ${eventDayLabel(reserved.window.endsAt)}) - enable that event on the Events view instead, or pick dates outside it.` });
  }
  const probe = await fetchActiveOrderPromos(admin);
  if (!probe.ok) return c.json({ ok: false, error: probe.error });
  const clash = findOverlappingPromo(probe.promos, v.value.startsAt, v.value.endsAt);
  if (clash) {
    return c.json({ ok: false, error: `Overlaps "${clash.title}" (${clash.status === 'ACTIVE' ? 'running' : 'scheduled'}${clash.endsAt ? `, ends ${eventDayLabel(clash.endsAt)}` : ', no end date'}) - end it first or pick dates after it.` });
  }
  const created = await createEventDiscount(admin, v.value);
  if (!created.ok) return c.json(created);
  let campaignId: string | null = null;
  if (stageCampaign) {
    const d = buildEventCampaign(v.value);
    campaignId = await store.insertCampaign({ audience: 'buyers', subject: d.subject, bodyText: d.bodyText });
  }
  // Refresh the storefront feed synthetically (the Shopify search index that
  // backs the probe can lag a fresh discount by a few seconds).
  const synthetic = probe.promos.concat([{
    title: v.value.code, kind: 'Basic', source: 'code' as const, percentage: v.value.pctOff,
    status: Date.parse(v.value.startsAt) <= Date.now() ? 'ACTIVE' : 'SCHEDULED',
    startsAt: v.value.startsAt, endsAt: v.value.endsAt, code: v.value.code
  }]);
  await store.putSearchCache('public:event', JSON.stringify(await buildPublicEventFeed(store, synthetic, Date.now(), admin)), 10 / 1440);
  return c.json({ ok: true, code: v.value.code, startsAt: v.value.startsAt, endsAt: v.value.endsAt, campaignId });
});
// Recurring events: catalogue joined with the owner's enable flags. Enabling
// UPSERTS the scheduled Shopify discount immediately (which is also what makes
// the window visible to the overlap check); the nightly rotation then keeps it
// scheduled year after year and stages the announcement draft near each
// occurrence. Disabling retires the discount (running or scheduled).
app.post('/api/events/recurring', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  return c.json({ ok: true, events: await listRecurringForConsole(store) });
});
app.post('/api/events/recurring/toggle', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { key?: unknown; enabled?: unknown; pctOff?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const t = typeof body.key === 'string' ? templateByKey(body.key) : null;
  if (!t) return c.json({ ok: false, error: 'Unknown event' }, 400);
  const enabled = body.enabled === true;
  const pctOff = typeof body.pctOff === 'number' && body.pctOff >= 1 && body.pctOff <= 90 ? body.pctOff : null;
  const store = new TenantStore(c.env.DB, s);
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify connection unavailable' });
  if (enabled) {
    const r = await ensureRecurringDiscount(admin, t, pctOff ?? t.defaultPct);
    if (!r.ok) return c.json(r);
    await store.setRecurringEvent(t.key, true, pctOff);
    await refreshPublicEventFeed(store, admin);
    return c.json({ ok: true, enabled: true, window: r.window, action: r.action });
  }
  const r = await retireRecurringDiscount(admin, t);
  if (!r.ok) return c.json(r);
  await store.setRecurringEvent(t.key, false, pctOff);
  await refreshPublicEventFeed(store, admin);
  return c.json({ ok: true, enabled: false });
});
app.post('/api/event/end', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { code?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const code = typeof body.code === 'string' && body.code.trim() ? body.code.trim().toUpperCase() : '';
  if (!code) return c.json({ ok: false, error: 'code required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify connection unavailable' });
  const d = await deactivateVoucherDiscount(admin, code);
  if (!d.ok) return c.json(d);
  const probe = await fetchActiveOrderPromos(admin);
  const remaining = probe.ok ? probe.promos.filter((p) => p.code !== code) : [];
  await store.putSearchCache('public:event', JSON.stringify(await buildPublicEventFeed(store, remaining, Date.now(), admin)), 10 / 1440);
  return c.json({ ok: true });
});
// Blog content pipeline (2026-07-07): the owner triggers the blog agents to
// author ONE post (research -> ground -> draft -> DRAFT article). Never
// publishes; the article is created isPublished:false for owner review.
app.post('/api/blog/generate', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { topicHint?: unknown; brief?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  const topicHint = typeof body.topicHint === 'string' && body.topicHint.trim() ? body.topicHint.trim().slice(0, 300) : undefined;
  // A brief picked from the suggestions rides through verbatim (revalidated in
  // the pipeline) so the chosen topic + collection is what gets written.
  const brief = body.brief && typeof body.brief === 'object' ? (body.brief as BlogBrief) : undefined;
  const result = await runBlogPipeline(c.env, store, cfg, { topicHint, brief, nowMonth0: new Date().getMonth() });
  return c.json(result);
});
// Research topic suggestions, each gated to a collection with enough live
// products (so every pick is congruent + buildable before drafting starts).
app.post('/api/blog/topics', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  // 'deep' is the paid LLM web-search pass (~$0.21 a run) and must be an
  // EXPLICIT owner choice: anything that escalates to it automatically spends
  // money nobody asked for. Default is the deterministic autocomplete source.
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const mode = (body as { deep?: unknown })?.deep === true ? 'deep' : 'fast';
  // The session token says which shop, not who: the deep pass is bounded by a
  // per-shop daily spend cap on its own usage rows rather than an owner role
  // (aramid review c1029563; the owner accepted any staff running it,
  // 2026-10-07). The run's cost is reserved before it starts, so concurrent
  // requests and a paid run that fails cannot slip past the cap. The fast
  // source is never capped.
  if (mode !== 'deep') return c.json(await proposeBlogTopics(c.env, store, cfg, { nowMonth0: new Date().getMonth(), mode }));
  const reserved = await reserveDeepResearch(store);
  if (!reserved.ok) {
    return c.json({ ok: false, error: `Deep research is capped at $${reserved.capUsd.toFixed(2)} a day and $${reserved.spentUsd.toFixed(2)} has been spent in the last 24 hours; the standard suggestions still work` });
  }
  try {
    return c.json(await proposeBlogTopics(c.env, store, cfg, { nowMonth0: new Date().getMonth(), mode, reservationId: reserved.reservationId }));
  } finally {
    await store.releaseUnattemptedSpend(reserved.reservationId);
  }
});
app.post('/api/blog/list', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  // Synced list: flips D1 'drafted' rows whose article the owner has since
  // published in Shopify admin (best-effort; stale statuses on API failure).
  return c.json({ ok: true, posts: await listPostsSynced(c.env, store) });
});
// Backfill an existing draft with the "Shop this guide" block + a hero image
// (for posts authored before the pipeline set these). Owner-triggered; through
// the worker's own token. Never publishes.
app.post('/api/blog/enrich', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  let body: { articleId?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const articleId = typeof body.articleId === 'string' && body.articleId ? body.articleId : undefined;
  const result = await enrichBlogPost(c.env, store, cfg, { articleId });
  return c.json(result);
});
// Regenerate an EXISTING article's whole content in place (owner, 2026-07-27).
// Refreshing the shop block only rewrites the related_products metafield, so it
// can never repair a bad article BODY; this rewrites the piece with the current
// gated pipeline while keeping its handle, so the live URL survives. Requires an
// explicit articleId: there is no "most recent" default, because regenerating
// the wrong published guide is not something to do by accident.
// Redirect backfill (2026-07-31): give every already-archived product a redirect
// so it stops 404ing. Owner-triggered and re-runnable; DRY RUN unless the caller
// explicitly sends {live: true}, because this writes the storefront's routing
// table. The dry run returns sample targets so the owner can sanity-check where
// the dead URLs are about to point before committing.
app.post('/api/catalog/backfill-redirects', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const admin = await adminForShop(c.env, store).catch(() => null);
  if (!admin) return c.json({ ok: false, error: 'Shopify connection unavailable.' }, 400);
  let body: { live?: unknown; limit?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const limit = typeof body.limit === 'number' && body.limit > 0 ? Math.min(body.limit, 500) : undefined;
  const r = await backfillArchivedRedirects(store, admin, { dryRun: body.live !== true, ...(limit ? { limit } : {}) });
  return c.json({ ok: true, ...r });
});

app.post('/api/blog/regenerate', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  let body: { articleId?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const articleId = typeof body.articleId === 'string' ? body.articleId.trim() : '';
  if (!articleId) return c.json({ ok: false, error: 'articleId is required' }, 400);
  return c.json(await regenerateArticle(c.env, store, cfg, { articleId }));
});
// --- Blog syndication (distribution phase 1, 2026-07-11) ---
// List the distribution state: published posts + their creative packs + the
// per-channel ledger. Runs one fire:false sweep pass first (enqueue + pack +
// confirm, never auto-send) so opening the card reflects a just-published
// guide without waiting for the cron AND can never race the cron into a
// double post - console sends only ever happen via the explicit send route.
app.post('/api/syndicate/list', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  try { await runSyndicationForShop(c.env, store, cfg, { fire: false }); } catch { /* list still renders */ }
  const posts = (await listPostsSynced(c.env, store)).filter((p) => p.status === 'published' && p.shopify_article_id).slice(0, 12);
  const packs: Record<string, { articleHandle: string | null; captions: unknown; pinImageUrl: string | null }> = {};
  for (const p of posts) {
    const row = await store.getSyndicationPack(p.id);
    if (row) {
      let captions: unknown = null;
      try { captions = JSON.parse(row.captions_json); } catch { /* render without */ }
      packs[p.id] = { articleHandle: row.article_handle, captions, pinImageUrl: row.pin_image_url };
    }
  }
  return c.json({
    ok: true,
    blotatoConfigured: blotatoFromEnv(c.env) !== null,
    syndicate: cfg.syndicate ?? mergeSyndicate('{}'),
    posts: posts.map((p) => ({ id: p.id, title: p.title, articleId: p.shopify_article_id, createdAt: p.created_at })),
    packs,
    ledger: await store.listSyndicationLedger()
  });
});
// Save channel toggles / ids / digest mode. Validated field-by-field; unknown
// channels and keys are dropped (the config is owner-facing, not free-form).
app.post('/api/syndicate/config', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { channels?: unknown; digest?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  const syn = cfg.syndicate ?? mergeSyndicate('{}');
  const chIn = (body.channels && typeof body.channels === 'object' ? body.channels : {}) as Record<string, Partial<SyndicateChannelConfig>>;
  for (const k of SYNDICATE_CHANNEL_KEYS) {
    const inc = chIn[k];
    if (!inc || typeof inc !== 'object') continue;
    const cur = syn.channels[k];
    if (typeof inc.enabled === 'boolean') cur.enabled = inc.enabled;
    if (typeof inc.auto === 'boolean') cur.auto = inc.auto;
    for (const id of ['accountId', 'boardId', 'pageId'] as const) {
      if (typeof inc[id] === 'string') {
        const v = (inc[id] as string).trim().slice(0, 160);
        if (v) cur[id] = v; else delete cur[id];
      }
    }
  }
  const dg = (body.digest && typeof body.digest === 'object' ? body.digest : {}) as { mode?: unknown };
  if (dg.mode === 'weekly' || dg.mode === 'per-post') syn.digest.mode = dg.mode;
  await store.saveSyndicate(syn);
  return c.json({ ok: true, syndicate: syn });
});
// Connected Blotato accounts + Pinterest boards + Facebook pages, so the owner
// configures channels by picking, never by hand-copying ids.
app.post('/api/syndicate/accounts', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const blotato = blotatoFromEnv(c.env);
  if (!blotato) return c.json({ ok: false, error: 'Blotato is not connected (set the BLOTATO_API_KEY secret first)' });
  const accounts = await blotato.listAccounts();
  if (!accounts) return c.json({ ok: false, error: 'Could not list Blotato accounts (check the key)' });
  const boards: Record<string, unknown[]> = {};
  const pages: Record<string, unknown[]> = {};
  for (const a of accounts) {
    const platform = (a.platform ?? '').toLowerCase();
    if (platform === 'pinterest') boards[a.id] = (await blotato.listPinterestBoards(a.id)) ?? [];
    if (platform === 'facebook') pages[a.id] = (await blotato.listSubaccounts(a.id)) ?? [];
  }
  return c.json({ ok: true, accounts, boards, pages });
});
// Manual send for one post x channel (also the retry button). Bypasses the
// auto flag and the attempt cap - an owner click IS the authorization.
app.post('/api/syndicate/send', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { postId?: unknown; channel?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const postId = typeof body.postId === 'string' ? body.postId : '';
  const channel = SYNDICATE_CHANNEL_KEYS.find((k) => k === body.channel);
  if (!postId || !channel) return c.json({ ok: false, error: 'postId and a known channel are required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  const syn = cfg.syndicate ?? mergeSyndicate('{}');
  if (!syn.channels[channel].enabled) return c.json({ ok: false, error: 'That channel is not enabled' }, 400);
  const post = (await store.listBlogPostDrafts()).find((p) => p.id === postId);
  if (!post || !post.shopify_article_id) return c.json({ ok: false, error: 'Post not found' }, 404);
  const blotato = blotatoFromEnv(c.env);
  await store.enqueueSyndication(postId, channel); // idempotent (first manual send can precede any sweep)
  const ensured = await ensurePack(c.env, store, cfg, blotato, {
    id: post.id, shopifyArticleId: post.shopify_article_id, title: post.title,
    collectionHandle: post.collection_handle, relatedHandlesJson: post.related_handles_json
  }, { requirePublished: true }); // never post a link to an unpublished article, even on an owner click
  if ('error' in ensured) {
    await store.markSyndication(postId, channel, { error: ensured.error });
    return c.json({ ok: false, error: ensured.error });
  }
  const row = (await store.listSyndicationLedger()).find((r) => r.post_id === postId && r.channel === channel);
  const sent = await sendChannel(store, syn, blotato, postId, channel, ensured.pack, row?.attempts ?? 0);
  return c.json(sent.ok ? { ok: true } : { ok: false, error: sent.error });
});
// Rebuild one post's creative pack (fresh copy + fresh hero mirror).
app.post('/api/syndicate/regenerate', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { postId?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const postId = typeof body.postId === 'string' ? body.postId : '';
  if (!postId) return c.json({ ok: false, error: 'postId required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  const post = (await store.listBlogPostDrafts()).find((p) => p.id === postId);
  if (!post || !post.shopify_article_id) return c.json({ ok: false, error: 'Post not found' }, 404);
  const ensured = await ensurePack(c.env, store, cfg, blotatoFromEnv(c.env), {
    id: post.id, shopifyArticleId: post.shopify_article_id, title: post.title,
    collectionHandle: post.collection_handle, relatedHandlesJson: post.related_handles_json
  }, { force: true });
  return c.json('error' in ensured ? { ok: false, error: ensured.error } : { ok: true });
});
// Marketing opt-in for one partner (owner flips it when the partner says yes -
// partnership correspondence alone never puts anyone on the campaign list).
app.post('/api/partners/consent', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { partnerId?: unknown; on?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  if (typeof body.partnerId !== 'string' || !body.partnerId) return c.json({ ok: false, error: 'partnerId required' }, 400);
  const changed = await new TenantStore(c.env.DB, s).setPartnerMarketingConsent(body.partnerId, body.on === true);
  return c.json(changed ? { ok: true } : { ok: false, error: 'Partner not found' });
});

// --- Self-serve affiliate marketplace (Task 6, 2026-07-12): the Applications
// card (owner review of what the automated apply -> screen -> auto-issue
// funnel could not decide on its own) + the selfServe config toggles. These
// console routes work regardless of selfServe.enabled - manual review/action
// on applications the funnel already produced (or an owner override before
// the funnel is even switched on). Logic lives in src/affiliate/console.ts
// (directly testable, no session-token HTTP test needed - same split as
// saveProfitFlags/getPartners); these handlers stay thin.
app.post('/api/affiliate/applications', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  return c.json({ ok: true, ...(await getApplicationsConsole(store, cfg)) });
});
app.post('/api/affiliate/applications/approve', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const id = typeof body.id === 'string' && body.id ? body.id : '';
  if (!id) return c.json({ ok: false, error: 'id required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  const admin = await adminForShop(c.env, store);
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  const r = await approveApplicationAnyway({ env: c.env, store, cfg, llm, admin, fetchImpl: defaultFetch }, id);
  return c.json(r);
});
app.post('/api/affiliate/applications/decline', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const id = typeof body.id === 'string' && body.id ? body.id : '';
  if (!id) return c.json({ ok: false, error: 'id required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  const r = await declineApplicationById({ env: c.env, store, cfg, llm, admin: null, fetchImpl: defaultFetch }, id);
  return c.json(r);
});
// The master switch + the four daily safety caps. Ships off (DEFAULT_SELF_SERVE.enabled
// = false); this is the ONLY way to flip it on - see Task 1's own flagged gap
// ("selfServe remains fully dark until Task 6 wires D1 persistence").
app.post('/api/affiliate/config', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validateSelfServePayload(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  await new TenantStore(c.env.DB, s).saveSelfServe(v.value);
  return c.json({ ok: true, selfServe: v.value });
});

// --- Campaigns (2026-07-05): owner-composed marketing broadcasts. HITL only -
// nothing here runs from a cron; every send is an owner click. Consent gates
// live in the engine (src/campaigns.ts): buyers = Shopify SUBSCRIBED at send
// time, partners = explicit opt-in, suppression list + send ledger per email.
app.post('/api/campaigns', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  // Engagement rollup (unique recipients per event type) rides along so the
  // list shows delivered/opened/clicked without a second round-trip.
  const stats = await store.campaignEventStats();
  return c.json({
    ok: true,
    campaigns: (await store.listCampaigns()).map((r) => ({ ...campaignForUi(r), metrics: stats.get(r.id) ?? null })),
    postalAddress: cfg?.inbox.postalAddress ?? '',
    testAddress: cfg ? ownerTestAddress(cfg) : null
  });
});
// --- Email engagement tracking (2026-07-05): Resend opens/clicks/bounces ---
// Status probe: is tracking on for the sending domain, and is the webhook
// signing secret stored (i.e. are events actually flowing to us)?
app.post('/api/email-tracking', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const secretStored = !!(await store.getSupplierCredential('resend-webhook'));
  if (!c.env.RESEND_API_KEY) return c.json({ ok: true, available: false, secretStored, openTracking: false, clickTracking: false });
  const r = await getTrackingStatus(c.env.RESEND_API_KEY, SENDING_DOMAIN);
  if (!r.ok) return c.json({ ok: true, available: true, secretStored, openTracking: false, clickTracking: false, error: r.error });
  return c.json({ ok: true, available: true, secretStored, openTracking: r.status.openTracking, clickTracking: r.status.clickTracking });
});
// --- Traffic strategy board (2026-07-05): acquisition channels, owner-edited.
// First read seeds the starter strategy; everything after is the owner's board.
app.post('/api/traffic', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const rows = await listTrafficBoard(new TenantStore(c.env.DB, s));
  return c.json({ ok: true, channels: rows.map(trafficChannelForUi) });
});
// Traffic activity (2026-10-07): Shopify's own session table through the
// worker's token, day by day for a 7, 30 or 90 day window: people (engaged or
// single-page), automated, people's shopping actions, referrers, landing pages.
// Needs read_reports; a denial comes back as a named scope_missing state.
app.post('/api/traffic/activity', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { days?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const days = parseWindow(body.days);
  if (!days) return c.json({ ok: false, error: 'days must be 7, 30 or 90' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const admin = await adminForShop(c.env, store).catch(() => null);
  return c.json(await getTrafficActivity(admin, days));
});
app.post('/api/traffic/save', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validateTrafficPayload(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  const id = await new TenantStore(c.env.DB, s).upsertTrafficChannel(v.value);
  return c.json({ ok: true, id });
});
app.post('/api/traffic/delete', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  if (typeof body.id !== 'string' || !body.id) return c.json({ ok: false, error: 'id required' }, 400);
  const gone = await new TenantStore(c.env.DB, s).deleteTrafficChannel(body.id);
  return c.json(gone ? { ok: true } : { ok: false, error: 'Channel not found' });
});

// --- Inbox answer memory (2026-07-12): the Answer library card. List is
// read-only; toggle flips one pair's disabled flag (recall skips disabled).
app.post('/api/inbox/answers', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { limit?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const limit = Number.isFinite(Number(body.limit)) ? Math.floor(Number(body.limit)) : 100;
  const r = await new TenantStore(c.env.DB, s).listAnswerMemory(limit);
  return c.json({ ok: true, ...r });
});
app.post('/api/inbox/answers/toggle', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { qhash?: unknown; disabled?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  if (typeof body.qhash !== 'string' || !body.qhash) return c.json({ ok: false, error: 'qhash required' }, 400);
  if (typeof body.disabled !== 'boolean') return c.json({ ok: false, error: 'disabled must be true or false' }, 400);
  const ok = await new TenantStore(c.env.DB, s).setAnswerDisabled(body.qhash, body.disabled);
  return c.json(ok ? { ok: true } : { ok: false, error: 'Pair not found' });
});

// --- Profitability agent (2026-07-09): the active adjust-or-drop agent's console.
// Ships dormant; /config flips Enabled/Preview(dryRun)/Enforce, /run drains one
// agent batch (dry-run previews, live executes), /archive is a manual one-product
// fallback on explicit owner confirm. The 15-min cron runs the same agent.
app.post('/api/profit', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  return c.json(await getProfitConsole(store, await store.getConfig()));
});
app.post('/api/profit/config', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: Record<string, unknown> = {};
  try { body = await c.req.json(); } catch {}
  const store = new TenantStore(c.env.DB, s);
  return c.json(await saveProfitFlags(store, await store.getConfig(), body));
});
app.post('/api/profit/clear', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  return c.json(await clearProfitDecisions(store));
});
app.post('/api/profit/run', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg?.profit?.enabled) return c.json({ ok: false, error: 'The profitability agent is off' });
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify is not connected' });
  let body: { offset?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const offset = Number.isFinite(Number(body.offset)) ? Math.max(0, Math.floor(Number(body.offset))) : 0;
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  // One batch per request (each product may make one cached web-search call). The
  // console loops with the returned next cursor. Honors dryRun from cfg.profit -
  // dry-run records what it WOULD do; live executes reprices/drops. Same runner as
  // the 15-min cron, so "Run now" is just the sweep on demand.
  const r = await runProfitAgent(store, admin, llm, cfg, { offset, limit: 8, market: ebayFromEnv(c.env) });
  return c.json({ ok: true, ...r, offset });
});
// Per-product DEEP market check (owner-triggered): the thorough LLM+web read
// (6 injected results, ~200k tokens, ~$0.29) that used to run in the cron now
// lives ONLY behind this button. Bypasses the cache, stores the fresh signal,
// and re-judges the product immediately with the live dryRun setting.
app.post('/api/profit/deep', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg?.profit?.enabled) return c.json({ ok: false, error: 'The profitability agent is off' });
  let body: { cjPid?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const cjPid = typeof body.cjPid === 'string' && body.cjPid ? body.cjPid : null;
  if (!cjPid) return c.json({ ok: false, error: 'cjPid required' }, 400);
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify is not connected' });
  const link = await store.getLink(cjPid);
  if (!link?.shopify_product_id) return c.json({ ok: false, error: 'Product not found or not imported' });
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  if (!llm.available || !cfg.llm.enabled) return c.json({ ok: false, error: 'No LLM configured for deep research' });
  try {
    let title = cjPid;
    try {
      const wh = await store.getWarehouseProduct(cjPid);
      if (wh) { const d = JSON.parse(wh.detail) as { nameEn?: string }; if (d.nameEn) title = d.nameEn; }
    } catch { /* pid fallback */ }
    const inv = await productInventoryItems(admin, link.shopify_product_id);
    const prices = inv.map((v) => Number(v.price)).filter((p) => Number.isFinite(p) && p > 0);
    const ourRetailGbp = prices.length ? Math.min(...prices) : 0;
    const signal = await competitorSignal(llm, store, cfg, { pid: cjPid, title, ourRetailGbp, deep: true });
    const dryRun = cfg.profit.dryRun !== false;
    const judged = await judgeImportedLink(store, admin, llm, cfg,
      { cj_pid: cjPid, shopify_product_id: link.shopify_product_id }, dryRun, { signalOverride: signal });
    return c.json({ ok: true, signal, action: judged.action, reason: judged.reason, dryRun });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message });
  }
});
app.post('/api/profit/archive', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { cjPid?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const store = new TenantStore(c.env.DB, s);
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify is not connected' });
  return c.json(await archiveProfitProduct(store, admin, body.cjPid));
});
// Owner row actions (2026-07-12). Keep/Release: a durable "do not act" override
// on one product (the judge short-circuits on it until released). Reject-match:
// the competitor listing is not the same product - discard that market signal
// for 90 days and re-judge on the no-market (cost-plus) rules. Both re-judge
// immediately so the console row updates in place.
app.post('/api/profit/keep', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { cjPid?: unknown; keep?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Connect the store first' });
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify is not connected' });
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  return c.json(await setProfitKeepAction(store, admin, llm, cfg, body.cjPid, body.keep, ebayFromEnv(c.env)));
});
app.post('/api/profit/reject-match', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { cjPid?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Connect the store first' });
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify is not connected' });
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  return c.json(await rejectProfitMatch(store, admin, llm, cfg, body.cjPid));
});
// Recalibrate & rescue (2026-07-12): after a judging-rule change, wipe the
// non-owner competitor caches (first batch) and re-judge everything the agent
// archived under the CURRENT rules, un-archiving whatever now clears them.
// Batched; the console loops on the returned next cursor.
app.post('/api/profit/recalibrate', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { offset?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Connect the store first' });
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify is not connected' });
  const offset = Number.isFinite(Number(body.offset)) ? Math.max(0, Math.floor(Number(body.offset))) : 0;
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  return c.json(await recalibrateProfitDrops(store, admin, llm, cfg, { offset, market: ebayFromEnv(c.env) }));
});

// Undo a no-traffic cull wave: restore products the 30-day performance cull
// archived while the store had essentially no traffic to measure them by
// (2026-07-18 incident). Only cull-attributable archives are touched - agent
// drops and owner archives are excluded by the store query. Owner click.
app.post('/api/profit/restore-culled', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { since?: unknown } = {};
  try { body = await c.req.json(); } catch { /* defaults */ }
  const store = new TenantStore(c.env.DB, s);
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify is not connected' });
  // Default window: the post-recalibration cull waves (agent drops stopped 07-12).
  const since = typeof body.since === 'string' && /^\d{4}-\d{2}-\d{2}/.test(body.since) ? body.since : '2026-07-13';
  const r = await restoreCulledProducts(store, admin, since);
  return c.json({ ok: true, ...r });
});

// --- Privacy-policy wording keeper (2026-07-05): check + one-click apply ---
// PawScout sends consented marketing email and measures engagement; the store
// policy must disclose that. check reads the live policy and reports which of
// the recommended edits are missing; apply writes them (owner click, HITL).
app.post('/api/legal/check', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const admin = await adminForShop(c.env, new TenantStore(c.env.DB, s));
  if (!admin) return c.json({ ok: false, error: 'Shopify connection unavailable' });
  return c.json(await checkPrivacyPolicy(admin));
});
app.post('/api/legal/apply', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const admin = await adminForShop(c.env, new TenantStore(c.env.DB, s));
  if (!admin) return c.json({ ok: false, error: 'Shopify connection unavailable' });
  return c.json(await applyPrivacyPolicy(admin));
});
// One-click setup, fully worker-side (the Resend key never leaves the worker):
// flip open+click tracking on the sending domain, create the events webhook
// pointing back at /webhooks/resend, and seal its signing secret into the
// credential vault. Idempotent - safe to click again.
app.post('/api/email-tracking/setup', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  if (!c.env.RESEND_API_KEY) return c.json({ ok: false, error: 'RESEND_API_KEY secret not set on the Worker' });
  const store = new TenantStore(c.env.DB, s);
  const status = await getTrackingStatus(c.env.RESEND_API_KEY, SENDING_DOMAIN);
  if (!status.ok) return c.json(status);
  if (!status.status.domainId) return c.json({ ok: false, error: `Domain ${SENDING_DOMAIN} not found in Resend` });
  if (!status.status.openTracking || !status.status.clickTracking) {
    const en = await enableTracking(c.env.RESEND_API_KEY, status.status.domainId);
    if (!en.ok) return c.json(en);
  }
  const endpoint = `${c.env.SHOPIFY_APP_URL}/webhooks/resend`;
  const wh = await ensureEventsWebhook(c.env.RESEND_API_KEY, endpoint);
  if (!wh.ok) return c.json(wh);
  let secretStored = !!(await store.getSupplierCredential('resend-webhook'));
  if (wh.created && wh.signingSecret) {
    const tenant = await store.getTenant();
    if (!tenant) return c.json({ ok: false, error: 'Tenant unavailable' });
    const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
    await store.putSupplierCredential('resend-webhook', await vault.seal(tenant.dek_wrapped, wh.signingSecret), 'resend-webhook');
    secretStored = true;
  }
  // Re-read AFTER any enable so the response reports the VERIFIED state, not
  // an assumption (2026-07-12 lesson: 93 delivered / 0 opened events pointed
  // at an enable that never stuck - the button must prove itself).
  const after = await getTrackingStatus(c.env.RESEND_API_KEY, SENDING_DOMAIN);
  const verified = after.ok ? { openTracking: after.status.openTracking, clickTracking: after.status.clickTracking } : null;
  return c.json({ ok: true, tracking: !!(verified && verified.openTracking && verified.clickTracking), verified, webhookCreated: wh.created, secretStored, endpoint });
});
app.post('/api/campaigns/create', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validateCampaignPayload(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  const id = await new TenantStore(c.env.DB, s).insertCampaign(v.value);
  return c.json({ ok: true, id });
});
app.post('/api/campaigns/discard', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  if (typeof body.id !== 'string' || !body.id) return c.json({ ok: false, error: 'id required' }, 400);
  const gone = await new TenantStore(c.env.DB, s).discardCampaign(body.id);
  return c.json(gone ? { ok: true } : { ok: false, error: 'Only unsent drafts can be discarded' });
});
// Draft-only edit: once any batch has gone out, the campaign is immutable
// (part of the audience already saw it) - duplicate instead.
app.post('/api/campaigns/update', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const id = (body as { id?: unknown }).id;
  if (typeof id !== 'string' || !id) return c.json({ ok: false, error: 'id required' }, 400);
  const v = validateCampaignPayload(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  const updated = await new TenantStore(c.env.DB, s).updateCampaignDraft(id, v.value);
  return c.json(updated ? { ok: true } : { ok: false, error: 'Only drafts can be edited. Duplicate a sent or stopped campaign instead' });
});
// Pause an in-flight send: the next batch call refuses until Resume. Any batch
// already in flight finishes (bounded at 25 sends) but cannot un-pause.
app.post('/api/campaigns/pause', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  if (typeof body.id !== 'string' || !body.id) return c.json({ ok: false, error: 'id required' }, 400);
  const done = await new TenantStore(c.env.DB, s).setCampaignStatus(body.id, 'paused', ['sending']);
  return c.json(done ? { ok: true } : { ok: false, error: 'Only a campaign that is currently sending can be paused' });
});
app.post('/api/campaigns/resume', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  if (typeof body.id !== 'string' || !body.id) return c.json({ ok: false, error: 'id required' }, 400);
  const done = await new TenantStore(c.env.DB, s).setCampaignStatus(body.id, 'sending', ['paused']);
  return c.json(done ? { ok: true } : { ok: false, error: 'Only a paused campaign can be resumed' });
});
// Stop for good (terminal). The send ledger stays - recipients who already
// got the email are on record - and the campaign can be duplicated as a draft.
app.post('/api/campaigns/cancel', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  if (typeof body.id !== 'string' || !body.id) return c.json({ ok: false, error: 'id required' }, 400);
  const done = await new TenantStore(c.env.DB, s).setCampaignStatus(body.id, 'cancelled', ['sending', 'paused']);
  return c.json(done ? { ok: true } : { ok: false, error: 'Only a sending or paused campaign can be stopped' });
});
// Reuse any campaign (sent, stopped or draft) as a fresh editable draft.
app.post('/api/campaigns/duplicate', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  if (typeof body.id !== 'string' || !body.id) return c.json({ ok: false, error: 'id required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const src = await store.getCampaign(body.id);
  if (!src) return c.json({ ok: false, error: 'Campaign not found' });
  const id = await store.insertCampaign({ audience: src.audience, subject: src.subject, bodyText: src.body_text });
  return c.json({ ok: true, id });
});
// Live audience sizes so the owner sees who a campaign would reach BEFORE
// sending. Buyer consent is read from Shopify at this moment, never cached.
app.post('/api/campaigns/audiences', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const partners = (await store.listConsentingPartnerEmails()).length;
  let buyers: number | null = null;
  let buyersError: string | undefined;
  try {
    const admin = await adminForShop(c.env, store);
    const aud = await resolveCampaignAudience(store, admin, 'buyers');
    if (aud.ok) buyers = aud.emails.length; else buyersError = aud.error;
  } catch (e) { buyersError = (e as Error).message; }
  return c.json({ ok: true, buyers, partners, ...(buyersError ? { buyersError } : {}) });
});
app.post('/api/campaigns/test', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown; to?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  if (typeof body.id !== 'string' || !body.id) return c.json({ ok: false, error: 'id required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Config unavailable' }, 400);
  const to = typeof body.to === 'string' && body.to.includes('@') ? body.to.trim() : ownerTestAddress(cfg);
  if (!to) return c.json({ ok: false, error: 'Provide a test recipient (or set an alert email in Settings)' });
  const campaign = await store.getCampaign(body.id);
  if (!campaign) return c.json({ ok: false, error: 'Campaign not found' });
  const r = await sendCampaignTest(c.env, store, campaign, to, cfg.inbox.postalAddress ?? '');
  return c.json(r.ok ? { ok: true, to } : r);
});
app.post('/api/campaigns/send', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown } = {};
  try { body = await c.req.json(); } catch {}
  if (typeof body.id !== 'string' || !body.id) return c.json({ ok: false, error: 'id required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Config unavailable' }, 400);
  const postal = (cfg.inbox.postalAddress ?? '').trim();
  if (!postal) return c.json({ ok: false, error: 'Add your business postal address under Sender details first - marketing email must carry it' });
  const campaign = await store.getCampaign(body.id);
  if (!campaign) return c.json({ ok: false, error: 'Campaign not found' });
  const block = campaignSendBlock(campaign.status);
  if (block) return c.json({ ok: false, error: block });
  const admin = campaign.audience === 'buyers' ? await adminForShop(c.env, store) : null;
  const aud = await resolveCampaignAudience(store, admin, campaign.audience as CampaignAudience);
  if (!aud.ok) return c.json({ ok: false, error: aud.error });
  if (!aud.emails.length) return c.json({ ok: false, error: 'No eligible recipients in this audience yet' });
  return c.json(await sendCampaignBatch(c.env, store, campaign, aud.emails, postal));
});
app.post('/api/gb-free-uk', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { on?: boolean } = {};
  try { body = await c.req.json(); } catch {}
  await saveGbFreeUk(c.env.DB, s, body.on === true);
  return c.json({ ok: true });
});
// On-demand GB Local profile create/reconcile (the daily cron also runs this). Reports the
// live zone-isolation check + the sync result so the owner can verify before relying on it.
app.post('/api/gb-sync', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const tenant = await store.getTenant();
  if (!tenant?.access_token_enc) return c.json({ ok: false, error: 'reconnect_required' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const accessToken = await vault.open(tenant.dek_wrapped, tenant.access_token_enc);
  const admin = makeAdminGraphql(s, accessToken);
  try {
    const cfg = await readDeliveryConfig(admin);
    const allZones = cfg.locationGroups.flatMap((g) => g.zones);
    const gbZones = allZones.filter((z) => z.countryCodes.includes('GB'));
    const gbIsolated = gbZones.length > 0 && gbZones.every((z) => z.countryCodes.length === 1 && z.countryCodes[0] === 'GB');
    const tcfg = await store.getConfig();
    const sc = resolveShipConfig(tcfg?.fulfil);
    const l = resolveLogistics(tcfg?.fulfil);
    const result = await syncSignatureProfiles(admin, store, { servedCountries: sc.servedCountries, fx: sc.fx, handlingGbp: sc.handlingGbp, stalenessHours: l.stalenessHours });
    return c.json({ ok: true, gbIsolated, gbZones: gbZones.map((z) => ({ name: z.name, countries: z.countryCodes })), zoneNames: allZones.map((z) => z.name), defaultProfileId: cfg.defaultProfileId, result });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message }, 500);
  }
});
// Owner-triggered catalog de-brand: strip manufacturer/supplier brands (e.g.
// PawHut) from product titles + published article bodies NOW (the daily cron
// also runs this). Idempotent; returns the counts + a few before->after samples.
app.post('/api/catalog/debrand', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const tenant = await store.getTenant();
  if (!tenant?.access_token_enc) return c.json({ ok: false, error: 'reconnect_required' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const accessToken = await vault.open(tenant.dek_wrapped, tenant.access_token_enc);
  const admin = makeAdminGraphql(s, accessToken);
  try {
    return c.json({ ok: true, ...(await debrandCatalog(admin)) });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message }, 500);
  }
});
// Owner-triggered article health: replace dead product links in published
// guides with live congruent ones and refresh stale shop-block picks NOW (the
// nightly cron also runs this). Idempotent; returns counts + samples.
app.post('/api/blog/health', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 400);
  const admin = await adminForShop(c.env, store).catch(() => null);
  if (!admin) return c.json({ ok: false, error: 'Shopify connection unavailable.' }, 400);
  try {
    return c.json({ ok: true, ...(await runArticleHealth(c.env, store, cfg, admin)) });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message }, 500);
  }
});
app.post('/api/connect-cj', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const { apiKey } = await c.req.json<{ apiKey: string }>();
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  return c.json(await connectCj(c.env.DB, vault, s, apiKey, (k) => validateCjKey(k, cjFetchFromEnv(c.env))));
});
app.post('/api/gates', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validateGatesPayload(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  await saveGates(c.env.DB, s, v.value.gates, v.value.target);
  return c.json({ ok: true });
});
app.post('/api/pricing', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validatePricingPayload(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  await savePricing(c.env.DB, s, v.value);
  return c.json({ ok: true });
});
app.post('/api/llm', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validateLlmPayload(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Not configured' }, 400);
  const flags = body as { confirmCost?: unknown; dryRun?: unknown };
  // Only a changed slot is checked (spec 5.6): refusals, then the price
  // confirmation above 3x (a 409 the console asks about), then live tests
  // through our own OpenRouter key. A curation-threshold save changes no slot,
  // so it never reads the feed or calls a model.
  const key = c.env.OPENROUTER_API_KEY;
  const check = await checkModelSave({
    stored: cfg.llm.models,
    requested: v.value.models,
    // The last good copy counts here (spec 5.11): every changed model is still
    // live-tested through OpenRouter, which is what proves it can be called.
    loadFeed: async () => (await readFeed(store))?.models ?? null,
    // The price ratio weighs input and output by this shop's last 30 days of
    // tokens (spec 5.11), leaving out the live tests' own calls.
    loadMix: async () => {
      const t = await store.llmTokensSince(new Date(Date.now() - MIX_WINDOW_DAYS * 86_400_000).toISOString(), 'model-probe');
      return usageMix(t.prompt, t.completion);
    },
    confirmCost: flags.confirmCost === true,
    // A live test that answers after its timeout is logged once it lands
    // (waitUntil keeps that alive past this response); see probeModel.
    probe: key ? (m, mode, effort) => probeModel(new LlmClient({ openrouter: key }), store, m, mode, effort, undefined, (p) => c.executionCtx.waitUntil(p)) : null,
  });
  if (!check.ok) {
    return check.status === 409 ? c.json({ ok: false, held: check.held }, 409) : c.json({ ok: false, error: check.error }, 400);
  }
  // dryRun runs every check, live tests included, and stores nothing: how the
  // real OpenRouter path is verified on production without changing the store.
  if (flags.dryRun === true) return c.json({ ok: true, dryRun: true });
  await saveLlm(c.env.DB, s, v.value);
  return c.json({ ok: true });
});
/** The GET /api/models body (spec 5.4, 5.7, 5.11). Pure, so the no-feed case
 *  is tested without a network call: with no feed the menu holds only the
 *  pins, each marked unavailable, and no slot status is claimed. With the last
 *  good copy, feedStaleSince is its fetch date (YYYY-MM-DD) and the menu and
 *  statuses are read from it. */
export function modelsPayload(feed: Feed | null, llm: LlmConfig, nowMs: number): {
  ok: true; feedAvailable: boolean; feedStaleSince: string | null; groups: MenuGroup[]; menu: ModelMenuConfig;
  selectedStatus: Partial<Record<SlotName, SlotStatus>>;
} {
  return {
    ok: true,
    feedAvailable: feed !== null,
    feedStaleSince: feed?.stale ? new Date(feed.fetchedAt).toISOString().slice(0, 10) : null,
    groups: buildMenu(feed?.models ?? [], llm.menu, Math.floor(nowMs / 1000)),
    menu: effectiveMenu(llm.menu),
    selectedStatus: feed ? selectedStatus(llm.models, feed.models, nowMs) : {},
  };
}
app.get('/api/models', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  return c.json(modelsPayload(await readFeed(store), cfg?.llm ?? DEFAULT_LLM, Date.now()));
});
// The owner's menu controls (providers, pins, hidden models). Stored apart from
// the model selection, so neither save can drop the other (saveModelMenu).
app.post('/api/models/menu', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validateModelMenuPayload(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  if (!(await new TenantStore(c.env.DB, s).getConfig())) return c.json({ ok: false, error: 'Not configured' }, 400);
  await saveModelMenu(c.env.DB, s, v.value);
  return c.json({ ok: true, menu: v.value });
});
// W-FULFIL Stage B: set the fulfilment mode (manual | pawscout | cj).
// 'pawscout' is the money leg - only choose it once the CJ wallet is funded
// AND CJ's native order-import is off (else duplicate CJ orders).
app.post('/api/fulfil', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { mode?: unknown; createOnly?: unknown; alertEmail?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  // Each key is optional and a key left out keeps its stored value, so a press
  // that changes one setting can never change another (F21).
  if (body.mode === undefined && body.createOnly === undefined && body.alertEmail === undefined) {
    return c.json({ ok: false, error: 'Nothing to change' }, 400);
  }
  // One press names one setting. A console tab left open from before the F21
  // fix still sends two together, so refuse that rather than act on the extra.
  const named = [body.mode, body.createOnly, body.alertEmail].filter((v) => v !== undefined).length;
  if (named > 1) {
    return c.json({ ok: false, error: 'This page is out of date. Reload it and try again.' }, 400);
  }
  if (body.mode !== undefined && body.mode !== 'manual' && body.mode !== 'pawscout' && body.mode !== 'cj') {
    return c.json({ ok: false, error: 'Bad mode' }, 400);
  }
  if (body.createOnly !== undefined && typeof body.createOnly !== 'boolean') {
    return c.json({ ok: false, error: 'Bad createOnly' }, 400);
  }
  if (body.alertEmail !== undefined && typeof body.alertEmail !== 'string') {
    return c.json({ ok: false, error: 'Invalid alert email' }, 400);
  }
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Not configured' }, 400);
  const mode = body.mode ?? cfg.fulfil.mode;
  // mode / createOnly / alertEmail: omitted → keep the current value; present → set it.
  const createOnly = body.createOnly === undefined ? (cfg.fulfil.createOnly === true) : body.createOnly === true;
  let alertEmail = cfg.fulfil.alertEmail;
  if (body.alertEmail !== undefined) {
    const v = typeof body.alertEmail === 'string' ? body.alertEmail.trim() : '';
    if (v && !v.includes('@')) return c.json({ ok: false, error: 'Invalid alert email' }, 400);
    alertEmail = v || undefined;
  }
  // Merge into the stored block: saveFulfil replaces the whole column, and a
  // console press names only these three, so every other setting
  // (gbFreeUkLive, logistics, shipFx, servedCountries...) is carried over.
  const { alertEmail: _previousAlert, ...kept } = cfg.fulfil;
  await store.saveFulfil({ ...kept, mode, createOnly, ...(alertEmail ? { alertEmail } : {}) });
  return c.json({ ok: true, mode, createOnly, alertEmail: alertEmail ?? '' });
});
// Resend connectivity test: sends a one-off email using the RESEND_API_KEY
// secret, from inside the Worker (the secret is never exposed outside). Proves
// the key + send path before the awaiting-payment owner alert (W5) is wired in.
app.post('/api/test-email', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  if (!c.env.RESEND_API_KEY) return c.json({ ok: false, error: 'RESEND_API_KEY secret not set on the Worker' }, 200);
  let body: { to?: unknown } = {};
  try { body = await c.req.json(); } catch { /* default recipient */ }
  const to = typeof body.to === 'string' && body.to.includes('@') ? body.to : '';
  if (!to) return c.json({ ok: false, error: 'Provide a recipient email' }, 200);
  const r = await sendEmail(c.env.RESEND_API_KEY, {
    to,
    subject: 'Active Paw - PawScout test email',
    text: `This is a test email from PawScout for ${s}. If you received it, Resend is wired up correctly.`,
    html: `<p>This is a test email from <strong>PawScout</strong> for ${s}.</p><p>If you received it, Resend is wired up correctly - owner alerts (e.g. "order awaiting payment in CJ") can now go to your inbox.</p>`
  });
  return c.json(r.ok ? { ok: true, id: r.id } : { ok: false, error: r.error }, 200);
});
// On-demand order pipeline: same work as the every-15-min cron (create due CJ
// orders + poll tracking), runnable from the console so the owner can force a
// fulfilment run without waiting for the next tick.
app.post('/api/fulfil-run', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  try {
    const r = await runOrderPipelineForShop(c.env, vault, s);
    if (!r) return c.json({ ok: false, error: 'Not configured / CJ not connected' }, 200);
    return c.json({ ok: true, ...r });
  } catch (e) {
    // A rejection with null or undefined would itself throw on a bare
    // `.message` read, and escape this catch as a 500 to the console instead
    // of the answer it was written to give.
    return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 200);
  }
});
// Manual "Sync now": the nightly maintenance pieces, runnable on demand from
// the console. Batched - each call does a slice of the work and tells the
// caller where to resume, so no single request outlives proxy/browser limits.
const SYNC_BATCH = 8; // ~2 paced CJ calls/product ≈ 20s/batch
const REFILL_BATCH = 5;
app.post('/api/sync', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { phase?: string; offset?: number } = {};
  try { body = await c.req.json(); } catch { /* defaults */ }
  const store = new TenantStore(c.env.DB, s);
  const tenant = await store.getTenant();
  const cfg = await store.getConfig();
  if (!tenant?.access_token_enc || !cfg) return c.json({ ok: false, error: 'Not configured' }, 400);
  if (!(await store.getSupplierCredential('cj'))) return c.json({ ok: false, error: 'Connect CJ first' }, 400);

  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const accessToken = await vault.open(tenant.dek_wrapped, tenant.access_token_enc);
  const admin = makeAdminGraphql(s, accessToken);
  const f = cjFetchFromEnv(c.env);
  const tokens = new CjTokenManager(store, vault, f);
  const cj = new CjClient(() => tokens.getToken(), f);

  try {
    if (body.phase === 'refill') {
      const syncLlm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
      const curate = syncLlm.available && cfg.llm.enabled
        ? (d: Parameters<typeof curateProduct>[3], ctx: string) => curateProduct(syncLlm, store, cfg, d, ctx)
        : undefined;
      const pickHero = syncLlm.available && cfg.llm.enabled
        ? (title: string, urls: string[]) => pickHeroImage(syncLlm, store, cfg, title, urls)
        : undefined;
      const syncMarket = ebayFromEnv(c.env);
      const competitorCheck = syncLlm.available && cfg.llm.enabled
        ? (d: { pid: string; nameEn: string }, ourRetailGbp: number) => competitorSignal(syncLlm, store, cfg, { pid: d.pid, title: d.nameEn, ourRetailGbp, market: syncMarket })
        : undefined;
      const imported = await refillCollections(store, cj, admin, cfg, { maxImports: REFILL_BATCH, curate, pickHero, competitorCheck });
      return c.json({ ok: true, phase: 'refill', imported, next: imported >= REFILL_BATCH ? 0 : null });
    }
    const offset = Math.max(0, Math.floor(Number(body.offset) || 0));
    const total = (await store.listImportedLinks()).length;
    const errors: string[] = [];
    const synced = await syncStoreInventory(store, cj, admin, cfg, { maxProducts: SYNC_BATCH, offset, errors });
    const next = offset + SYNC_BATCH;
    // Surface a few per-product failures so the console isn't a black box.
    return c.json({ ok: true, phase: 'inventory', synced, total, errors: errors.slice(0, 3), next: next < total ? next : null });
  } catch (e) {
    console.warn(`manual sync failed: ${(e as Error).message}`);
    return c.json({ ok: false, error: `Sync failed: ${(e as Error).message}` }, 500);
  }
});

app.post('/api/addons', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validateAddonsPayload(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  await saveAddons(c.env.DB, s, v.value);
  // Apply the visibility toggle to existing add-ons immediately (best-effort;
  // the config is already saved and the nightly cron also reconciles).
  try {
    const store = new TenantStore(c.env.DB, s);
    const tenant = await store.getTenant();
    const cfg = await store.getConfig();
    if (tenant?.access_token_enc && cfg) {
      const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
      const accessToken = await vault.open(tenant.dek_wrapped, tenant.access_token_enc);
      c.executionCtx.waitUntil(reconcileAddonVisibility(store, makeAdminGraphql(s, accessToken), cfg));
    }
  } catch (e) {
    console.warn(`addon reconcile (post-save) failed: ${(e as Error).message}`);
  }
  return c.json({ ok: true });
});
// Search diagnostic: compare our CJ listV2 results against CJ's own website
// search (scraped via Firecrawl, which renders from its servers and gets past
// CJ's bot protection). Stores both lists to D1 (diag:* keys) for offline
// comparison. Session-token authed.
app.post('/api/search-diag', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { q?: string } = {};
  try { body = await c.req.json(); } catch { /* defaults */ }
  const q = (body.q || 'dog toy').trim().slice(0, 60);
  const store = new TenantStore(c.env.DB, s);
  if (!(await store.getTenant())) return c.json({ ok: false, error: 'No tenant' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const f = cjFetchFromEnv(c.env);
  const cj = new CjClient(() => new CjTokenManager(store, vault, f).getToken(), f);

  let ours: { title: string; price: number }[] = [];
  try {
    ours = (await cj.search(q)).slice(0, 25).map((i) => ({ title: i.nameEn, price: i.sellPriceUsd }));
  } catch (e) { ours = [{ title: `ERROR: ${(e as Error).message}`, price: 0 }]; }

  let web: { title: string; price?: string }[] = [];
  if (c.env.FIRECRAWL_API_KEY) {
    try { web = (await firecrawlCjSearch(c.env.FIRECRAWL_API_KEY, q)).slice(0, 25); }
    catch (e) { web = [{ title: `ERROR: ${(e as Error).message}` }]; }
  } else {
    web = [{ title: 'FIRECRAWL_API_KEY not set' }];
  }

  await store.putSearchCache(`diag:ours:${q}`, JSON.stringify(ours), 1);
  await store.putSearchCache(`diag:web:${q}`, JSON.stringify(web), 1);
  return c.json({ ok: true, q, oursCount: ours.length, webCount: web.length, ours, web });
});

const SWEEP_BATCH = 6; // LLM/vision sweeps: small batch keeps each call inside the request budget
// Vision hero-image QA, on demand: re-pick the default image for already-listed
// products and promote the best representative shot (fixes "set" listings whose
// default image is a single component). One batch per call (offset cursor) so
// the console can loop with progress; returns counts + `next`.
app.post('/api/hero-images', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { offset?: number } = {};
  try { body = await c.req.json(); } catch { /* defaults */ }
  const store = new TenantStore(c.env.DB, s);
  const tenant = await store.getTenant();
  const cfg = await store.getConfig();
  if (!tenant?.access_token_enc || !cfg) return c.json({ ok: false, error: 'Not configured' }, 400);
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  if (!llm.available || !cfg.llm.enabled) return c.json({ ok: false, error: 'LLM not configured' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const accessToken = await vault.open(tenant.dek_wrapped, tenant.access_token_enc);
  const admin = makeAdminGraphql(s, accessToken);
  const pickHero = (title: string, urls: string[]) => pickHeroImage(llm, store, cfg, title, urls);
  const offset = Math.max(0, Math.floor(Number(body.offset) || 0));
  try {
    const r = await reconcileHeroImages(store, admin, cfg, pickHero, { offset, limit: SWEEP_BATCH });
    return c.json({ ok: true, ...r });
  } catch (e) {
    console.warn(`hero-image sweep failed: ${(e as Error).message}`);
    return c.json({ ok: false, error: `Sweep failed: ${(e as Error).message}` }, 500);
  }
});
// Full-catalog image/title reconcile on demand (the manual fast-clear for the
// nightly catalog-images stage): walks the WHOLE live catalog by cursor, promotes
// a clean shot to primary, re-images all-overlay products from CJ, caps titles,
// and worklist-tags the unfixable. Runs a bounded burst of pages per call and
// returns the opaque cursor; the console loops until nextCursor is null.
app.post('/api/catalog-images', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { cursor?: string | null } = {};
  try { body = await c.req.json(); } catch { /* defaults */ }
  const store = new TenantStore(c.env.DB, s);
  const tenant = await store.getTenant();
  const cfg = await store.getConfig();
  if (!tenant?.access_token_enc || !cfg) return c.json({ ok: false, error: 'Not configured' }, 400);
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  if (!llm.available || !cfg.llm.enabled) return c.json({ ok: false, error: 'LLM not configured' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const accessToken = await vault.open(tenant.dek_wrapped, tenant.access_token_enc);
  const admin = makeAdminGraphql(s, accessToken);
  const f = cjFetchFromEnv(c.env);
  const cj = new CjClient(() => new CjTokenManager(store, vault, f).getToken(), f);
  const pickHero = (title: string, urls: string[], o?: { maxImages?: number }) => pickHeroImage(llm, store, cfg, title, urls, o);
  let cursor: string | null = typeof body.cursor === 'string' && body.cursor ? body.cursor : null;
  const tally = { scanned: 0, titleFixed: 0, reordered: 0, reimaged: 0, worklisted: 0 };
  const budgetUntil = Date.now() + 25_000; // bounded burst; console re-calls with the cursor
  try {
    for (let i = 0; i < 12; i++) {
      const r = await reconcileCatalogImages(admin, cj, pickHero, { after: cursor });
      tally.scanned += r.scanned; tally.titleFixed += r.titleFixed; tally.reordered += r.reordered;
      tally.reimaged += r.reimaged; tally.worklisted += r.worklisted;
      cursor = r.nextCursor;
      if (!cursor || Date.now() >= budgetUntil) break;
    }
    return c.json({ ok: true, ...tally, nextCursor: cursor });
  } catch (e) {
    console.warn(`catalog-image sweep failed: ${(e as Error).message}`);
    return c.json({ ok: false, error: `Sweep failed: ${(e as Error).message}` }, 500);
  }
});
// Clean raw/legacy supplier descriptions on demand: rewrite any listing whose
// description still carries CJ copy (claims, supplier policy, hotlinked images)
// into clean, claim-safe HTML. One batch per call (offset cursor); LLM-gated.
app.post('/api/descriptions', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { offset?: number } = {};
  try { body = await c.req.json(); } catch { /* defaults */ }
  const store = new TenantStore(c.env.DB, s);
  const tenant = await store.getTenant();
  const cfg = await store.getConfig();
  if (!tenant?.access_token_enc || !cfg) return c.json({ ok: false, error: 'Not configured' }, 400);
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  if (!llm.available || !cfg.llm.enabled) return c.json({ ok: false, error: 'LLM not configured' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const accessToken = await vault.open(tenant.dek_wrapped, tenant.access_token_enc);
  const admin = makeAdminGraphql(s, accessToken);
  const rewrite = (title: string, raw: string) => rewriteDescription(llm, store, cfg, title, raw);
  const offset = Math.max(0, Math.floor(Number(body.offset) || 0));
  try {
    const r = await reconcileDescriptions(store, admin, cfg, rewrite, { offset, limit: SWEEP_BATCH });
    return c.json({ ok: true, ...r });
  } catch (e) {
    console.warn(`description sweep failed: ${(e as Error).message}`);
    return c.json({ ok: false, error: `Sweep failed: ${(e as Error).message}` }, 500);
  }
});
// Owner product note: append one owner-approved factual line to ONE product's
// description, for a fact the supplier states only in its images. Body
// { handle, text }; the rules live in src/proxy/product-note.ts.
app.post('/api/products/note', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { handle?: unknown; text?: unknown } = {};
  try { body = await c.req.json(); } catch { /* setProductNote refuses the missing fields */ }
  const store = new TenantStore(c.env.DB, s);
  const tenant = await store.getTenant();
  if (!tenant?.access_token_enc) return c.json({ ok: false, error: 'Not configured' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const accessToken = await vault.open(tenant.dek_wrapped, tenant.access_token_enc);
  const admin = makeAdminGraphql(s, accessToken);
  try {
    const r = await setProductNote(store, admin, body.handle, body.text);
    return r.ok ? c.json(r) : c.json(r, r.status as 400 | 404 | 502);
  } catch (e) {
    console.warn(`product note failed: ${(e as Error).message}`);
    return c.json({ ok: false, error: `Product note failed: ${(e as Error).message}` }, 500);
  }
});
// Category re-audit (LLM-free): re-file products whose title unambiguously
// points at a different collection. One batch per call (offset cursor).
app.post('/api/categories', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { offset?: number } = {};
  try { body = await c.req.json(); } catch { /* defaults */ }
  const store = new TenantStore(c.env.DB, s);
  const tenant = await store.getTenant();
  const cfg = await store.getConfig();
  if (!tenant?.access_token_enc || !cfg) return c.json({ ok: false, error: 'Not configured' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const accessToken = await vault.open(tenant.dek_wrapped, tenant.access_token_enc);
  const admin = makeAdminGraphql(s, accessToken);
  const offset = Math.max(0, Math.floor(Number(body.offset) || 0));
  try {
    const r = await reconcileCategories(store, admin, cfg, { offset, limit: SWEEP_BATCH });
    return c.json({ ok: true, ...r });
  } catch (e) {
    console.warn(`category sweep failed: ${(e as Error).message}`);
    return c.json({ ok: false, error: `Sweep failed: ${(e as Error).message}` }, 500);
  }
});
// W-FULFIL Stage A: the order queue (received / held / queued / submitted).
app.post('/api/orders', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  // cjGone: CJ is known to show the supplier order as gone, so the console no
  // longer offers Delete at CJ for it (src/order-supplier-delete.ts).
  const gone = await store.supplierGoneOrderIds();
  // cancelProven: a cancel and refund has worked on this shop at least once,
  // which is what the combined button waits for. One read for the whole list.
  const cancelProven = await store.hasDeclinedOrder();
  // invoice: the sales invoice on record for the order, if one was made.
  const invoices = await listSalesInvoices(store);
  const listed = await store.listOrders(null, 50);
  // money: each order's stored money view (order flow part 1a, shown only), one read for all.
  // A failed read never fails the list: every order is then shown with no money line.
  let moneyRows: Awaited<ReturnType<TenantStore['listOrderMoney']>> = new Map();
  try {
    moneyRows = await store.listOrderMoney(listed.map((o) => o.shopify_order_id));
  } catch (e) {
    console.warn(`order money: the list could not read the money rows: ${e instanceof Error ? e.name : e === null ? 'null' : typeof e}`);
  }
  const orders = listed.map((o) => {
    const money = moneyView(moneyRows.get(o.shopify_order_id));
    return {
      id: o.shopify_order_id, name: o.order_name, total: o.total_price, currency: o.currency,
      status: o.status, holds: parseHoldReasons(o.hold_reasons), cj: o.cj_order_id, tracking: o.tracking_number,
      ownerPaidAt: o.owner_paid_at ?? null, cjGone: gone.has(o.shopify_order_id),
      // actions: the buttons this order may have now, with their words. The
      // page draws exactly these, and /api/order-action refuses any other.
      actions: allowedOrderActions(o, { cjGone: gone.has(o.shopify_order_id), cancelProven }).map((a) => ({ act: a, label: ORDER_ACTION_LABELS[a] })),
      invoice: invoices.get(o.shopify_order_id) ?? null,
      money, moneyText: moneyRowText(money)
    };
  });
  // Webhook-subscription health (the daily stage, or the console's own
  // "Check order events" button) - null when never checked, unparseable, or
  // shaped wrong; "unknown" (unverified) reads as an explicit error rather
  // than a confident MISSING.
  const hooks = parseStoredHooks(await store.getSearchCache(JOB_STAMP_ORDER_HOOKS));
  return c.json({ ok: true, orders, mode: cfg?.fulfil.mode ?? 'manual', createOnly: cfg?.fulfil.createOnly === true, alertEmail: cfg?.fulfil.alertEmail ?? '', hooks, invoiceSeller: await store.getInvoiceSeller() });
});
// The order trail for one order - the append-only reconstruction of what
// happened to it (received/held/queued/... through cancel/refund/operator
// actions), for the console's per-order detail view.
app.post('/api/order-events', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown } = {};
  try { body = await c.req.json(); } catch { /* id stays undefined -> 400 below */ }
  const store = new TenantStore(c.env.DB, s);
  const r = await orderEventsForOrder(store, body.id);
  return c.json(r.body, r.status);
});
/** What /api/ensure-webhooks stores for consecutiveFailures on a manual
 *  check: a verified check resets to 0, exactly like the nightly stage
 *  (nextConsecutiveFailures in src/jobs.ts). An unverified one does NOT
 *  increment - a button press is not a night, and letting it increment would
 *  both falsify the nightly alert's "N days in a row" text and let a press
 *  silently consume one of that alert's 3/6/9 slots, delaying or even
 *  skipping a genuine outage's email. The previous value is kept unchanged,
 *  defaulting to 0 when there is none or it cannot be read. */
export function manualCheckConsecutiveFailures(previousRaw: string | null, verified: boolean): number {
  if (verified) return 0;
  if (!previousRaw) return 0;
  try {
    const prev = JSON.parse(previousRaw) as { consecutiveFailures?: unknown };
    return typeof prev.consecutiveFailures === 'number' ? prev.consecutiveFailures : 0;
  } catch {
    return 0;
  }
}

// Owner-triggered webhook-subscription check ("Check order events" button):
// runs the same idempotent assurance the daily stage runs, stores the result
// under the same cache key so /api/orders reflects it immediately. Answers
// the same ORDER_EVENT_TOPICS-scoped projection /api/orders does, via
// projectHooks, instead of the raw status - a failed button press during an
// outage must not show the console a confident MISSING list either. A failed
// press leaves consecutiveFailures unchanged rather than incrementing it,
// unlike the nightly stage - see manualCheckConsecutiveFailures above. Never
// emails - only the daily stage does that.
app.post('/api/ensure-webhooks', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const admin = await adminForShop(c.env, store);
  if (!admin) return c.json({ ok: false, error: 'Shopify connection unavailable' });
  const hooks = await ensureWebhooks(admin, c.env.SHOPIFY_APP_URL);
  const consecutiveFailures = manualCheckConsecutiveFailures(await store.getSearchCache(JOB_STAMP_ORDER_HOOKS), hooks.verified);
  await store.putSearchCache(JOB_STAMP_ORDER_HOOKS, JSON.stringify({ ...hooks, consecutiveFailures }), JOB_STAMP_TTL_DAYS);
  return c.json({ ok: true, hooks: projectHooks(hooks) });
});
// Read-only CJ order-API check: lists recent CJ orders to verify the order
// endpoints + field names work, WITHOUT creating or paying anything. Given an
// `orderId` (a CJ order id or the order number PawScout gave CJ), it answers
// CJ's order detail for that one order instead, exactly as CJ sent it: which
// ids CJ's detail call accepts, and what it holds, are only known by asking.
app.post('/api/cj-order-diag', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown = null;
  try { body = await c.req.json(); } catch { body = null; }
  const asked = diagOrderId(body);
  if (!asked.ok) return c.json({ ok: false, error: asked.error }, 400);
  const store = new TenantStore(c.env.DB, s);
  if (!(await store.getSupplierCredential('cj'))) return c.json({ ok: false, error: 'CJ not connected' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const f = cjFetchFromEnv(c.env);
  const cj = new CjClient(() => new CjTokenManager(store, vault, f).getToken(), f);
  try {
    // Never cached: the detail holds the recipient's name and address.
    if (asked.orderId) return c.json({ ok: true, orderId: asked.orderId, detail: await cj.getOrderDetailRaw(asked.orderId) });
    const data = await cj.getOrderList(5);
    await store.putSearchCache('diag:cj-orders', JSON.stringify(data).slice(0, 4000), 1);
    return c.json({ ok: true, sample: data });
  } catch (e) {
    return c.json({ ok: false, error: `CJ order API: ${e instanceof Error ? e.message : String(e)}` }, 200);
  }
});
// Read-only: which CJ account the stored key belongs to, so the owner can tell
// which CJ login holds the supplier orders. Answers the account part of the
// key (never the secret) and, when CJ gives them, the account name and email.
// The two are read apart: the key part still answers when CJ does not.
app.post('/api/cj-account', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const store = new TenantStore(c.env.DB, s);
  const cred = await store.getSupplierCredential('cj');
  if (!cred) return c.json({ ok: false, error: 'CJ not connected' }, 400);
  const tenant = await store.getTenant();
  if (!tenant?.dek_wrapped) return c.json({ ok: false, error: 'Tenant not installed' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const keyAccountId = cjKeyAccountId(await vault.open(tenant.dek_wrapped, cred.api_key_enc));
  const f = cjFetchFromEnv(c.env);
  const cj = new CjClient(() => new CjTokenManager(store, vault, f).getToken(), f);
  let account: { name: string; email: string } | null = null;
  let accountError: string | null = null;
  try { account = await cj.getAccountIdentity(); }
  catch (e) { accountError = e instanceof Error ? e.message : String(e); }
  return c.json({ ok: true, keyAccountId, account, accountError });
});
// Who the sales invoice is from (owner 2026-12-01). An empty body reads the
// stored details; a body with any of the three fields replaces them. Never
// read from Shopify: its billing address is the owner's private one.
app.post('/api/invoice-seller', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: Record<string, unknown> = {};
  try { body = ((await c.req.json()) ?? {}) as Record<string, unknown>; } catch { body = {}; }
  if (body.name === undefined && body.address === undefined && body.email === undefined) {
    return c.json({ ok: true, seller: await new TenantStore(c.env.DB, s).getInvoiceSeller() });
  }
  const v = validateSeller(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  await new TenantStore(c.env.DB, s).saveInvoiceSeller(v.seller, new Date().toISOString());
  return c.json({ ok: true, seller: v.seller });
});
// The sales invoice for one order (owner 2026-12-01). 'open' answers the PDF,
// making the invoice from Shopify's order the first time and reading the
// frozen record after that. 'send' emails the customer their copy, once, and
// only ever on this request: nothing sends an invoice by itself.
app.post('/api/order-invoice', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: unknown; action?: unknown } = {};
  try { body = await c.req.json(); } catch { /* id stays undefined -> 400 below */ }
  const id = typeof body.id === 'string' && /^\d{1,24}$/.test(body.id) ? body.id : '';
  const action = body.action === 'send' ? 'send' : body.action === undefined || body.action === 'open' ? 'open' : '';
  if (!id || !action) return c.json({ ok: false, error: 'Bad request' }, 400);
  const store = new TenantStore(c.env.DB, s);
  if (!(await store.getOrder(id))) return c.json({ ok: false, error: 'Order not found' }, 404);
  const now = new Date().toISOString();
  if (action === 'send') {
    const r = await sendSalesInvoice(store, c.env.RESEND_API_KEY ?? '', id, now);
    if (!r.ok) return c.json({ ok: false, error: r.error }, r.code);
    await store.addOrderEvent(id, 'operator-action', `invoice-sent ${r.number}`);
    return c.json({ ok: true, number: r.number, sentTo: r.sentTo });
  }
  const admin = await adminForShop(c.env, store).catch(() => null);
  if (!admin) return c.json({ ok: false, error: 'Shopify is not connected, so no invoice was made.' }, 409);
  const r = await issueSalesInvoice(store, admin, id, now);
  if (!r.ok) return c.json({ ok: false, error: r.error }, r.code);
  if (r.created) await store.addOrderEvent(id, 'operator-action', `invoice-issued ${r.row.invoice_number}`);
  return c.json({
    ok: true, number: r.row.invoice_number, created: r.created, total: r.row.total, currency: r.row.currency,
    hasEmail: !!r.data.customerEmail, sentAt: r.row.sent_at, sentTo: r.row.sent_to,
    filename: `${r.row.invoice_number}.pdf`, pdf: pdfBase64(renderInvoicePdf(r.data))
  });
});
// Read-only freight quote: what CJ actually charges to ship ONE unit of a
// product to a destination country, cheapest line first. Resolves a
// representative variant + dispatch origin the same way the fulfilment pipeline
// would, so the number reflects a real order. Creates/pays nothing.
app.post('/api/freight-quote', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { pid?: unknown; country?: unknown; qty?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 200); }
  const pid = typeof body.pid === 'string' ? body.pid.trim() : '';
  const country = (typeof body.country === 'string' ? body.country.trim().toUpperCase() : 'GB') || 'GB';
  const qtyRaw = typeof body.qty === 'number' ? body.qty : Number(body.qty);
  const qty = Number.isFinite(qtyRaw) ? Math.min(100, Math.max(1, Math.trunc(qtyRaw))) : 1;
  if (!PID_RE.test(pid)) return c.json({ ok: false, error: 'Enter a CJ product id (the cj-pid-… tag on the product)' }, 200);
  if (!/^[A-Z]{2}$/.test(country)) return c.json({ ok: false, error: 'Country must be a 2-letter code, e.g. ES, US, GB' }, 200);
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Not configured' }, 200);
  if (!(await store.getSupplierCredential('cj'))) return c.json({ ok: false, error: 'CJ not connected' }, 200);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const f = cjFetchFromEnv(c.env);
  const cj = new CjClient(() => new CjTokenManager(store, vault, f).getToken(), f);
  try {
    const detail = await getDetailPreferWarehouse(store, cj, pid);
    if (!detail || !detail.variants.length) return c.json({ ok: false, error: 'Product not found at CJ' }, 200);
    const vid = detail.variants[0].vid;
    const origin = detail.origin ?? chooseOrigin(detail, cfg.floors.stockFloor);
    const options = await cj.freightQuote(vid, origin, country, qty);
    // GBP conversion mirrors the pricing rule's landed-cost FX (rate + buffer).
    const fx = cfg.pricing.fxUsdToGbp * (1 + cfg.pricing.fxBufferPct / 100);
    const out = options.slice(0, 8).map((o) => ({ name: o.name, days: o.days, usd: o.priceUsd, gbp: Math.round(o.priceUsd * fx * 100) / 100 }));
    return c.json({ ok: true, product: detail.nameEn, origin, country, qty, options: out });
  } catch (e) {
    return c.json({ ok: false, error: `CJ freight: ${(e as Error).message}` }, 200);
  }
});
// The owner's buttons on an order: release, hold, stop in PawScout only,
// cancel and refund (with or without deleting an unpaid CJ order first), "I
// paid this" and its undo, and deleting a cancelled order's supplier order at
// CJ. One table (src/order-actions.ts) says which button an order may have in
// which state, and anything else is refused here, whatever the page sends
// (order flow part 1b, spec 7.16).
app.post('/api/order-action', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: string; action?: string } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  // 'cancel', the old wire name of 'stop', is not in the list: a console tab
  // left open from before the rename is answered Bad request, not obeyed.
  const action = ORDER_ACTIONS.find((a) => a === body.action);
  const id = body.id;
  if (!id || !action) return c.json({ ok: false, error: 'Bad request' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const order = await store.getOrder(id);
  if (!order) return c.json({ ok: false, error: 'Order not found' }, 404);
  if (action === 'paid' || action === 'unpaid') {
    // "I paid this" and its undo (aramid 87a8dc74). Each is one conditional
    // write: refused, with nothing changed, unless the row is still waiting
    // for payment in the state the button was shown for. They keep that
    // check, and its wording, instead of the table's.
    const done = action === 'paid'
      ? await store.markOrderPaidByOwner(id, new Date().toISOString())
      : await store.unmarkOrderPaidByOwner(id);
    if (!done) {
      return c.json({ ok: false, error: action === 'paid'
        ? 'This order is no longer waiting for payment with an unmarked supplier order. Reload the list.'
        : 'This order is not marked as paid by you. Reload the list.' }, 409);
    }
    await store.addOrderEvent(id, action === 'paid' ? 'owner-paid' : 'owner-paid-undone', order.cj_order_id);
    return c.json({ ok: true, status: 'awaiting-payment' });
  }
  if (action === 'cj-delete') {
    // "Delete at CJ" (owner 2026-10-09): removes a cancelled order's supplier
    // order at CJ. Cannot be undone, so the row is checked before CJ is asked,
    // and CJ's own state is checked again before the delete is sent. It
    // answers ok only once CJ, read back, shows the order TRASH or CANCELLED.
    // It keeps its own row check, and its wording, instead of the table's.
    const refusal = supplierDeleteRefusal(order);
    if (refusal) return c.json({ ok: false, error: refusal }, 409);
    if (!(await store.getSupplierCredential('cj'))) return c.json({ ok: false, error: 'CJ not connected' }, 409);
    const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
    const f = cjFetchFromEnv(c.env);
    const cj = new CjClient(() => new CjTokenManager(store, vault, f).getToken(), f);
    const r = await deleteSupplierOrder(store, cj, order);
    if (!r.ok) return c.json({ ok: false, error: r.error }, r.code);
    return c.json({ ok: true, status: 'cancelled', cjOrderId: r.cjOrderId, before: r.before, after: r.after });
  }
  // Every other button is in the table, read from the order as it is now.
  const cjGone = (await store.supplierGoneOrderIds()).has(id);
  const cancelProven = await store.hasDeclinedOrder();
  if (!allowedOrderActions(order, { cjGone, cancelProven }).includes(action)) return c.json({ ok: false, error: NOT_ALLOWED_TEXT }, 409);
  if (action === 'cancel-refund' || action === 'cj-delete-cancel-refund') {
    // Cancel and refund (spec 7.8). The cancel refunds the customer in full
    // and cannot be taken back, so everything that can refuse does so BEFORE
    // anything is marked on the order: Shopify must be reachable, PawScout
    // must hold the permission to cancel, and CJ must be connected, because
    // CJ is asked first. Only then is the order taken (inside pressDecline),
    // and only after that is anything asked of CJ or deleted there.
    let admin: Awaited<ReturnType<typeof adminForShop>> = null;
    try { admin = await adminForShop(c.env, store); } catch { admin = null; }
    if (!admin) return c.json({ ok: false, error: 'Shopify connection unavailable' }, 409);
    // "Shopify could not be asked" is not "the permission is missing".
    const probe = await probeGrantedScopes(admin);
    if (!probe.ok) return c.json({ ok: false, error: `Shopify could not be asked which permissions PawScout holds (${probe.error}). Nothing was changed. Try again.` }, 502);
    if (missingScopes(probe.granted, ORDER_CANCEL_SCOPES).length) return c.json({ ok: false, error: CANCEL_SCOPE_MISSING_TEXT }, 409);
    if (!(await store.getSupplierCredential('cj'))) return c.json({ ok: false, error: 'CJ not connected' }, 409);
    const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
    const f = cjFetchFromEnv(c.env);
    const cj = new CjClient(() => new CjTokenManager(store, vault, f).getToken(), f);
    const cfg = await store.getConfig();
    if (!cfg) return c.json({ ok: false, error: 'Tenant not found' }, 404);
    const deps: DeclineDeps = { store, admin, cj, send: (subject, text) => alertOwner(c.env, cfg, subject, text), shop: s };
    const r = await pressDecline(deps, order, action);
    if ('refused' in r) return c.json({ ok: false, error: r.refused === 'busy' ? BUSY_TEXT : MOVED_ON_TEXT }, 409);
    const after = await store.getOrder(id);
    return c.json({ ok: true, state: r.state, text: r.text, status: after?.status ?? order.status });
  }
  // Release, hold and stop each move the order with ONE conditional write, so
  // a press that lands while the order run holds the order, or after the order
  // has left the state the button was drawn for, changes nothing.
  const moves = {
    release: { from: ['held', 'error'], to: 'queued' },
    hold: { from: ['queued'], to: 'held' },
    stop: { from: ['queued', 'held', 'error'], to: 'cancelled' }
  } as const;
  // Every action but these three has answered above; this keeps the types honest.
  if (action !== 'release' && action !== 'hold' && action !== 'stop') return c.json({ ok: false, error: NOT_ALLOWED_TEXT }, 409);
  const move = moves[action];
  const moved = await store.moveOrder(id, move.from, move.to, new Date().toISOString());
  if (moved === 'busy') return c.json({ ok: false, error: BUSY_TEXT }, 409);
  if (moved === 'gone') return c.json({ ok: false, error: MOVED_ON_TEXT }, 409);
  await store.addOrderEvent(id, 'operator-action', action);
  if (action === 'release') await store.addOrderEvent(id, 'released');
  return c.json({ ok: true, status: move.to });
});
app.post('/api/collections', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const v = validateCollectionMap(body);
  if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
  await saveCollectionMap(c.env.DB, s, v.value);
  return c.json({ ok: true });
});
app.post('/api/inbox/threads', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { status?: string } = {};
  try { body = await c.req.json(); } catch { /* defaults */ }
  return c.json(await listInboxThreads(c.env.DB, s, body.status ?? null));
});
app.post('/api/inbox/thread', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: string } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  if (!body.id) return c.json({ ok: false, error: 'id required' }, 400);
  return c.json(await getInboxThread(c.env.DB, s, body.id, { secret: c.env.SHOPIFY_API_SECRET, baseUrl: c.env.SHOPIFY_APP_URL }));
});
app.post('/api/inbox/status', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: string; status?: string } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  if (!body.id) return c.json({ ok: false, error: 'id required' }, 400);
  return c.json(await setInboxStatus(c.env.DB, s, body.id, body.status));
});
app.post('/api/inbox/labels', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: string; labels?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  if (!body.id) return c.json({ ok: false, error: 'id required' }, 400);
  return c.json(await setInboxLabels(c.env.DB, s, body.id, body.labels));
});
app.post('/api/inbox/unblock', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: string; email?: string } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  // From a thread (its id) or from the blocked-senders list (the address).
  if (typeof body.email === 'string' && body.email.trim()) return c.json(await unblockSenderByEmail(c.env.DB, s, body.email));
  if (!body.id) return c.json({ ok: false, error: 'id required' }, 400);
  return c.json(await unblockSender(c.env.DB, s, body.id));
});
app.post('/api/inbox/blocked', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  return c.json(await listBlockedSenders(c.env.DB, s));
});
app.post('/api/inbox/config', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  if (body && Object.keys(body as object).length) return c.json(await saveInboxConfig(c.env.DB, s, body));
  return c.json({ ok: true, inbox: await getInboxConfig(c.env.DB, s) });
});
app.post('/api/inbox/approve', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: string; body?: string } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  if (!body.id) return c.json({ ok: false, error: 'id required' }, 400);
  return c.json(await approveDraft(c.env.DB, s, c.env, body.id, body.body));
});
app.post('/api/inbox/regenerate', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { id?: string } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  if (!body.id) return c.json({ ok: false, error: 'id required' }, 400);
  return c.json(await regenerateDraft(c.env.DB, c.env, s, body.id));
});
// Supplier register (owner decision 2026-09-27): the Suppliers view reads it,
// the owner sets status and notes, and the back-fill button only sets a cursor
// that the 15-minute sweep drains. Draft anyway: the reader found no reply was
// needed and the owner wants one; never sends.
app.post('/api/inbox/suppliers', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  return c.json(await listSuppliersRoute(c.env.DB, s));
});
app.post('/api/inbox/suppliers/update', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: unknown = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  return c.json(await updateSupplierRoute(c.env.DB, s, body));
});
app.post('/api/inbox/suppliers/backfill', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  return c.json(await startSupplierBackfillRoute(c.env.DB, s));
});
app.post('/api/inbox/draft-anyway', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { threadId?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  return c.json(await draftAnyway(c.env.DB, c.env, s, body.threadId));
});
// System states register (2026-07-06): ONE live table of every switch and
// enforcement setting, resolved at request time from the same stores the
// enforcing code reads. Never a copy - see src/system-states.ts.
app.post('/api/system-states', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  return c.json(await collectSystemStates(c.env, new TenantStore(c.env.DB, s)));
});
// Daily AI expense ledger (owner request 2026-07-11): per day x task x model
// rollup from llm_usage, last 14 days, read-only. Every AI call the system
// makes is logged there at the moment it happens, so this is the audit trail.
app.post('/api/llm/usage', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  const since = new Date(Date.now() - 14 * 86400_000).toISOString().slice(0, 10);
  return c.json({ ok: true, since, rows: await new TenantStore(c.env.DB, s).llmUsageDaily(since) });
});
// Template picker (2026-07-06): replace the thread's pending draft with a
// Marketing opt-in flipped from the sender's own thread - where their yes
// actually arrives. Consent only; never changes queue/partner status.
app.post('/api/inbox/partner-consent', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { threadId?: unknown; on?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  return c.json(await setPartnerConsentFromThread(c.env.DB, s, body.threadId, body.on));
});
// Trial-code queue: park a qualified applicant so their code can be issued
// later from Partners. Writes one D1 row; sends nothing.
app.post('/api/inbox/queue-partner', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { threadId?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  return c.json(await queuePartnerFromThread(c.env.DB, s, body.threadId));
});
// canonical, server-rendered template (partnership screening, declines, etc.)
// so the owner never has to paste copy in from outside the Inbox. Never sends.
app.post('/api/inbox/template', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { threadId?: unknown; template?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  return c.json(await applyDraftTemplate(c.env.DB, s, body.threadId, body.template));
});
// W-INBOX-3: invoice build - creates draft order + sends invoice email
app.post('/api/inbox/invoice/build', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { threadId?: unknown; items?: unknown; coverText?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  if (typeof body.threadId !== 'string' || !body.threadId) return c.json({ ok: false, error: 'threadId required' }, 400);
  if (!Array.isArray(body.items) || !body.items.length) return c.json({ ok: false, error: 'items must be a non-empty array' }, 400);
  for (const item of body.items as unknown[]) {
    if (typeof (item as { variantId?: unknown }).variantId !== 'string' || typeof (item as { qty?: unknown }).qty !== 'number') {
      return c.json({ ok: false, error: 'Each item must have variantId (string) and qty (number)' }, 400);
    }
  }
  const store = new TenantStore(c.env.DB, s);
  const coverText = typeof body.coverText === 'string' ? body.coverText : '';
  return c.json(await buildInvoiceForThread(c.env, store, body.threadId, body.items as { variantId: string; qty: number }[], coverText));
});
// W-INBOX-3: invoice discard - marks invoice discarded
app.post('/api/inbox/invoice/discard', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { invoiceId?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  if (typeof body.invoiceId !== 'string' || !body.invoiceId) return c.json({ ok: false, error: 'invoiceId required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  return c.json(await discardInvoice(c.env, store, body.invoiceId));
});
// W-INBOX-3: catalog search - searches Shopify products for the invoice builder
app.post('/api/inbox/catalog', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { q?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const q = typeof body.q === 'string' ? body.q.trim().slice(0, 120) : '';
  if (!q) return c.json({ ok: false, error: 'q required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  return c.json(await searchCatalog(c.env, store, q));
});
// Inquiry sourcing (owner rule 2026-09-30): the owner imports a supplier item a
// customer asked for. Local stock uses the lane alone; China-only stock may be
// imported for a transitional lane with a real route. Every import gate still runs.
app.post('/api/inbox/source-import', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { pid?: unknown; threadId?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const pid = typeof body.pid === 'string' ? body.pid.trim() : '';
  const threadId = typeof body.threadId === 'string' ? body.threadId.trim() : '';
  if (!PID_RE.test(pid) || !threadId) return c.json({ ok: false, error: 'pid and threadId required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const tenant = await store.getTenant();
  const cfg = await store.getConfig();
  if (!tenant?.access_token_enc || !cfg) return c.json({ ok: false, error: 'Not configured' }, 400);
  const dest = (await inquiryDestination(store, threadId)) ?? 'GB';
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const admin = makeAdminGraphql(s, await vault.open(tenant.dek_wrapped, tenant.access_token_enc));
  const f = cjFetchFromEnv(c.env);
  const cj = new CjClient(() => new CjTokenManager(store, vault, f).getToken(), f);
  const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
  const on = llm.available && cfg.llm.enabled;
  const curate = on ? (d: CjDetail, ctx: string) => curateProduct(llm, store, cfg, d, ctx) : undefined;
  const pickHero = on ? (title: string, urls: string[]) => pickHeroImage(llm, store, cfg, title, urls) : undefined;
  const market = ebayFromEnv(c.env);
  const competitorCheck = on
    ? (d: { pid: string; nameEn: string }, ourRetailGbp: number) => competitorSignal(llm, store, cfg, { pid: d.pid, title: d.nameEn, ourRetailGbp, market })
    : undefined;
  return c.json(await startInquiryImport({
    store, cj, cfg,
    waitUntil: (p) => c.executionCtx.waitUntil(p),
    runImport: (detail, localWarehouses) => confirmAndImport(store, cj, admin, cfg, detail, undefined, curate, pickHero, { competitorCheck, localWarehouses }),
  }, pid, dest));
});
app.post('/api/inbox/source-status', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { pid?: unknown; threadId?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const pid = typeof body.pid === 'string' ? body.pid.trim() : '';
  const threadId = typeof body.threadId === 'string' ? body.threadId.trim() : '';
  if (!PID_RE.test(pid)) return c.json({ ok: false, error: 'pid required' }, 400);
  const store = new TenantStore(c.env.DB, s);
  const status = await inquiryImportStatus(store, pid);
  // The held offer was drafted before the item existed: once it lands, redraft
  // it so the reply links the product page; once it is refused, redraft it so
  // the reply stops offering it (aramid 53d7292e). A failed redraft keeps the
  // old draft and never fails the status the console is waiting on.
  const draftRefreshed = (status.state === 'imported' || status.state === 'failed') && threadId
    ? await refreshSourcingDraft(store, threadId, pid, async (id) => (await regenerateDraft(c.env.DB, c.env, s, id)).ok).catch(() => false)
    : false;
  return c.json({ ...status, draftRefreshed });
});
// Supplier results under the inbox catalog search (inquiry sourcing, part B).
// Separate from /api/inbox/catalog so our own catalog answers at once; this
// one makes paced CJ calls and can take several seconds.
app.post('/api/inbox/supplier-search', async (c) => {
  const s = await shopOf(c); if (typeof s !== 'string') return s;
  let body: { q?: unknown; threadId?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }, 400); }
  const q = typeof body.q === 'string' ? body.q.trim().slice(0, 120) : '';
  if (!q) return c.json({ ok: false, error: 'q required' }, 400);
  const threadId = typeof body.threadId === 'string' && body.threadId ? body.threadId : null;
  const store = new TenantStore(c.env.DB, s);
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Not configured' }, 400);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const f = cjFetchFromEnv(c.env);
  const cj = new CjClient(() => new CjTokenManager(store, vault, f).getToken(), f);
  return c.json(await supplierSearchForThread({ store, cj, cfg }, q, threadId));
});

// --- /proxy/* : storefront-facing via Shopify App Proxy (HMAC-signed) ---
//
// IMPORTANT: every /proxy/* response is HTTP 200 with an `ok` flag. Shopify's
// App Proxy replaces non-2xx responses with a generic "There was an error in
// the third-party application" page, which hides the JSON from both the theme
// and anyone debugging. The theme checks the `ok` field, never the status.

interface ProxyCtx { store: TenantStore; cfg: TenantConfig; tenant: TenantRow; vault: Vault }

async function proxyCtx(c: Context<{ Bindings: Env }>): Promise<ProxyCtx | Response> {
  const auth = await verifyAppProxy(new URL(c.req.url), c.env.SHOPIFY_API_SECRET);
  if (!auth.ok) return c.json({ ok: false, error: auth.error });
  const store = new TenantStore(c.env.DB, auth.shop);
  const tenant = await store.getTenant();
  if (!tenant || tenant.status !== 'active' || !tenant.access_token_enc) {
    return c.json({ ok: false, error: 'App not installed' });
  }
  const cfg = await store.getConfig();
  if (!cfg) return c.json({ ok: false, error: 'Not configured' });
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  return { store, cfg, tenant, vault };
}

function cjFor(env: Env, p: ProxyCtx): CjClient {
  const f = cjFetchFromEnv(env);
  const tokens = new CjTokenManager(p.store, p.vault, f);
  return new CjClient(() => tokens.getToken(), f);
}

const PID_RE = /^[\w-]{1,64}$/;

app.get('/proxy/search', async (c) => {
  const p = await proxyCtx(c); if (p instanceof Response) return p;
  const q = c.req.query('q') ?? '';
  const have = Math.max(0, Number(c.req.query('have')) || 0);
  const limit = Math.min(Math.max(1, Number(c.req.query('limit')) || 12), 12);
  // CJ pids already rendered on the search page - excluded so a ghost never
  // duplicates a card the visitor can already see.
  const exclude = (c.req.query('exclude') ?? '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 50);
  // Buyer's storefront country (theme passes localization.country) - drives
  // the local-for-local suggestion filter. Malformed values fall back to GB.
  const ccRaw = (c.req.query('country') ?? '').trim().toUpperCase();
  const buyerCountry = /^[A-Z]{2}$/.test(ccRaw) ? ccRaw : 'GB';
  try {
    // LLM + execution ctx let searchBackfill lazy-fill a semantic-library miss
    // in the background (never the hot path); the same client classifies the keyword.
    const llm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
    // overseas=1: the theme renders the "ships from overseas" note, so China-hub
    // ghost cards may be added (inquiry sourcing, part D). Absent, nothing changes.
    const overseas = overseasFlag(c.env, c.req.query('overseas')) === '1';
    const products = await searchBackfill(p.store, cjFor(c.env, p), p.cfg, q, have, limit, { exclude, llm, ctx: c.executionCtx, buyerCountry, overseas });
    // Pricing sync: noprice=1 (sent by a theme that shows no price on search
    // cards) drops the price; the product page is the first price a shopper sees.
    const noPrice = c.req.query('noprice') === '1';
    // W3: classify new keywords in the background (cached 30d) - the NEXT
    // search for this term benefits from category + synonyms. Never hot-path.
    if (llm.available && p.cfg.llm.enabled) {
      c.executionCtx.waitUntil(classifyKeyword(llm, p.store, p.cfg, normalizeKeyword(q)));
    }
    return c.json({ ok: true, products: noPrice ? stripCardPrices(products) : products });
  } catch (e) {
    const detail = (e as Error).message; // CJ/auth failure reasons - never secret-bearing
    console.warn(`search backfill failed: ${detail}`);
    return c.json({ ok: false, error: `Search backfill unavailable: ${detail}` });
  }
});

// Preview detail. Reaching this IS the qualifying signal: records a view and
// starts the background import so the real PDP exists moments later.
app.get('/proxy/product', async (c) => {
  const p = await proxyCtx(c); if (p instanceof Response) return p;
  const pid = (c.req.query('pid') ?? '').trim();
  if (!PID_RE.test(pid)) return c.json({ ok: false, error: 'Bad pid' });
  try {
    const cj = cjFor(c.env, p);
    let detail = await getDetailPreferWarehouse(p.store, cj, pid);
    if (!detail) return c.json({ ok: false, error: 'Product unavailable' });

    // Curate images for the preview (drop incongruent, hero first) + cache the
    // result so the search grid reuses it. Cached/best-effort; never blocks.
    const previewLlm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
    const previewHero = previewLlm.available && p.cfg.llm.enabled
      ? (title: string, urls: string[]) => pickHeroImage(previewLlm, p.store, p.cfg, title, urls)
      : undefined;
    detail = (await curateDetailImages(p.store, detail, previewHero)).detail;

    // An overseas card's click (overseas=1 + the buyer's country) may import on
    // the lane plus CN, but only after live stock and a fresh route say so; the
    // query string alone widens nothing (inquiry sourcing, part D).
    const plan = await overseasClickPlan(p.store, cj, p.cfg, detail, c.req.query('country'), overseasFlag(c.env, c.req.query('overseas')));
    // Pricing sync: the price a shopper first sees is this page's, quoted per size
    // from the dispatch origin (at most 3 sizes, cached), BEFORE the background
    // import starts so the import reuses the quotes and both agree.
    detail = await previewPricedDetail(p.store, cj, p.cfg, plan.detail);

    let link = await p.store.getLink(pid);
    // A stale 'importing' row was cut off mid-import (see isStaleImporting): retry it.
    if (!link || link.state === 'ghost' || link.state === 'failed' || link.state === 'archived' || isStaleImporting(link)) {
      await p.store.putLink({ cjPid: pid, state: 'importing' });
      const accessToken = await p.vault.open(p.tenant.dek_wrapped, p.tenant.access_token_enc);
      const admin = makeAdminGraphql(p.store.shop, accessToken);
      // Background: curation gate + live stock confirm, then import.
      const importLlm = new LlmClient({ openrouter: c.env.OPENROUTER_API_KEY, openai: c.env.OPENAI_API_KEY });
      const curate = importLlm.available && p.cfg.llm.enabled
        ? (d: typeof detail, ctx: string) => curateProduct(importLlm, p.store, p.cfg, d, ctx)
        : undefined;
      const pickHero = importLlm.available && p.cfg.llm.enabled
        ? (title: string, urls: string[]) => pickHeroImage(importLlm, p.store, p.cfg, title, urls)
        : undefined;
      const importMarket = ebayFromEnv(c.env);
      const competitorCheck = importLlm.available && p.cfg.llm.enabled
        ? (d: { pid: string; nameEn: string }, ourRetailGbp: number) => competitorSignal(importLlm, p.store, p.cfg, { pid: d.pid, title: d.nameEn, ourRetailGbp, market: importMarket })
        : undefined;
      c.executionCtx.waitUntil(confirmAndImport(p.store, cj, admin, p.cfg, detail, undefined, curate, pickHero, { competitorCheck, localWarehouses: plan.localWarehouses }));
      link = await p.store.getLink(pid);
    }
    await p.store.recordEvent(pid, 'view');
    const handle = link?.state === 'imported' ? link.handle : null;
    const preview = buildPreview(detail, p.cfg, link?.state ?? 'importing', handle);
    if (plan.delivery !== undefined) preview.delivery = plan.delivery;
    return c.json({ ok: true, product: preview });
  } catch (e) {
    console.warn(`product preview failed for ${pid}: ${(e as Error).message}`);
    return c.json({ ok: false, error: 'Product unavailable' });
  }
});

app.get('/proxy/import-status', async (c) => {
  const p = await proxyCtx(c); if (p instanceof Response) return p;
  const pid = (c.req.query('pid') ?? '').trim();
  if (!PID_RE.test(pid)) return c.json({ ok: false, error: 'Bad pid' });
  const link = await p.store.getLink(pid);
  const url = link?.state === 'imported' && link.handle ? `/products/${link.handle}` : null;
  return c.json({ ok: true, state: link?.state ?? 'unknown', url });
});

// W-ADDON: hidden basket-filler handles for the PDP add-on row and the cart
// drawer's free-delivery nudge. Returns handles only - the theme fetches
// /products/{handle}.js itself (price/image/variant stay Shopify-fresh).
app.get('/proxy/addons', async (c) => {
  const p = await proxyCtx(c); if (p instanceof Response) return p;
  if (!p.cfg.addons.enabled) return c.json({ ok: true, addons: [] });
  const limit = Math.min(Math.max(1, Number(c.req.query('limit')) || 3), 6);
  const addons = await p.store.listAddonHandles(limit);
  return c.json({ ok: true, addons });
});

// Performance beacons from the theme (JS-only, which filters most crawlers).
app.post('/proxy/event', async (c) => {
  const p = await proxyCtx(c); if (p instanceof Response) return p;
  let body: { pid?: string; event?: string };
  try { body = await c.req.json(); } catch { return c.json({ ok: false, error: 'Invalid JSON body' }); }
  const pid = (body.pid ?? '').trim();
  const event = body.event ?? '';
  if (!PID_RE.test(pid) || (event !== 'view' && event !== 'atc')) {
    return c.json({ ok: false, error: 'Bad event' });
  }
  if (!(await p.store.getLink(pid))) return c.json({ ok: false, error: 'Unknown product' });
  await p.store.recordEvent(pid, event);
  return c.json({ ok: true });
});

// Affiliate self-serve marketplace, Stage 0 (2026-07-12): public, unauthenticated
// apply form. Ships DARK behind cfg.selfServe.enabled (default false) - both
// routes are thin adapters over src/affiliate/apply.ts's testable core.
// GET pages under /proxy/affiliate are served as `Content-Type:
// application/liquid`: Shopify renders the returned BODY FRAGMENT inside the
// live theme's layout (real Active Paw header/nav/footer) - see
// src/affiliate/pages.ts for the fragment + Liquid-injection contract. The
// POST route below keeps its plain-JSON contract untouched.
const LIQUID_CT = { 'Content-Type': 'application/liquid' } as const;

app.get('/proxy/affiliate/apply', async (c) => {
  const p = await proxyCtx(c); if (p instanceof Response) return p;
  try {
    // ?preview=1: owner review of the real form while the funnel is dark.
    // GET-only by construction - the POST route stays gated on enabled.
    const html = await renderApplyForm(p.cfg, c.env, Date.now(), { preview: c.req.query('preview') === '1' });
    return c.body(html, 200, LIQUID_CT);
  } catch (e) {
    // Every /proxy/* response MUST be HTTP 200 - Shopify's App Proxy replaces
    // any non-2xx response with a generic error page (see sibling routes
    // /proxy/search, /proxy/product). Minimal 200 fallback, same fragment
    // shape as renderApplyForm's own dark-state page.
    console.warn(`affiliate apply form render failed: ${(e as Error).message}`);
    return c.body(`<p>Applications are not currently open. Please check back soon.</p>`, 200, LIQUID_CT);
  }
});

// Terms page linked from the apply form's checkbox. Not gated on
// cfg.selfServe.enabled - see renderTermsPage's doc comment - so it stays
// reachable (for owner review, and for anyone who bookmarks the link) even
// while the funnel itself is dark.
app.get('/proxy/affiliate/terms', async (c) => {
  const p = await proxyCtx(c); if (p instanceof Response) return p;
  return c.body(renderTermsPage(p.cfg), 200, LIQUID_CT);
});

app.post('/proxy/affiliate/apply', async (c) => {
  const p = await proxyCtx(c); if (p instanceof Response) return p;
  let raw: Record<string, string | File>;
  try { raw = await c.req.parseBody(); } catch { raw = {}; }
  const fields: ApplyFields = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') (fields as Record<string, string>)[k] = v;
  const ip = c.req.header('cf-connecting-ip') ?? '';
  try {
    const result = await handleAffiliateApply({ store: p.store, cfg: p.cfg, env: c.env, fields, ip });
    return c.json(result.body);
  } catch (e) {
    // Same 200-always contract as the GET handler above. CRITICAL: the catch
    // body must be INDISTINGUISHABLE from the normal uniform success body
    // (handleAffiliateApply's own GENERIC_OK) - a distinguishable error body
    // here would itself be an enumeration/oracle leak (a D1 hiccup mid-flow
    // must never read differently from a normal "check your email" outcome).
    console.warn(`affiliate apply failed: ${(e as Error).message}`);
    return c.json({ ok: true, message: GENERIC_APPLY_MESSAGE });
  }
});

// Affiliate self-serve marketplace, Stage 1 (Task 4): the magic-link click
// target. On the WORKER's own domain (NOT /proxy - see apply.ts's
// issueVerifyLink, which points straight at `${SHOPIFY_APP_URL}/affiliate/verify`),
// so there is no App Proxy signature to verify here. No shop is encoded in the
// link (same single-active-shop resolution as /webhooks/resend and
// handleInboundEmail above). `Referrer-Policy: no-referrer` on every response -
// the page must never leak the (now-spent) token URL via a Referer header.
// Gated on cfg.selfServe.enabled (minor fix, 2026-07-13 final review) for
// symmetry with /affiliate/portal and /proxy/affiliate/apply, which already
// refuse when the funnel is dark - this route previously did not check cfg
// at all and would happily claim a token even with the funnel switched off.
app.get('/affiliate/verify', async (c) => {
  const headers = { 'Referrer-Policy': 'no-referrer' } as const;
  try {
    const shops = await listActiveShops(c.env.DB);
    const shop = shops[0];
    if (!shop) return c.html(AFFILIATE_VERIFY_EXPIRED_HTML, 200, headers);
    const store = new TenantStore(c.env.DB, shop);
    const cfg = await store.getConfig();
    if (!cfg?.selfServe?.enabled) return c.html(AFFILIATE_VERIFY_EXPIRED_HTML, 200, headers);
    const token = c.req.query('token') ?? '';
    const r = await handleAffiliateVerify(store, token);
    return c.html(r.html, 200, headers);
  } catch (e) {
    console.warn(`affiliate verify failed: ${(e as Error).message}`);
    return c.html(AFFILIATE_VERIFY_EXPIRED_HTML, 200, headers);
  }
});

// Affiliate self-serve marketplace, Task 5: the partner self-serve portal.
// On the WORKER's own domain (NOT /proxy - the App Proxy strips Cookie/
// Set-Cookie, so a real httpOnly session cookie only works here), same
// single-active-shop resolution as /affiliate/verify above. GET /affiliate/
// portal does triple duty (see src/affiliate/portal.ts's module doc): a
// `token` query param claims a login link and mints the session cookie
// (this is the SAME URL apply.ts's issueLoginLink already emails to an
// existing live partner who tries to re-apply); otherwise a valid session
// cookie renders the dashboard; otherwise the login form.
app.get('/affiliate/portal', async (c) => {
  try {
    const shops = await listActiveShops(c.env.DB);
    const shop = shops[0];
    if (!shop) return c.html(PORTAL_DARK_HTML, 200, { 'Referrer-Policy': 'no-referrer' });
    const store = new TenantStore(c.env.DB, shop);
    const cfg = await store.getConfig();
    const token = c.req.query('token') ?? '';
    const sessionCookie = getCookie(c, SESSION_COOKIE_NAME);
    const r = await handlePortalGet({ store, cfg, secret: c.env.SHOPIFY_API_SECRET, token, sessionCookie });
    if (r.redirect) {
      if (r.setCookie) {
        setCookie(c, SESSION_COOKIE_NAME, r.setCookie, {
          httpOnly: true, secure: true, sameSite: 'Lax', path: SESSION_COOKIE_PATH, maxAge: SESSION_MAX_AGE_SECONDS
        });
      }
      c.header('Referrer-Policy', r.headers['Referrer-Policy']);
      return c.redirect(r.redirect, 302);
    }
    return c.html(r.html, 200, r.headers);
  } catch (e) {
    console.warn(`affiliate portal failed: ${(e as Error).message}`);
    return c.html(PORTAL_DARK_HTML, 200, { 'Referrer-Policy': 'no-referrer' });
  }
});

app.post('/affiliate/portal/login', async (c) => {
  try {
    const shops = await listActiveShops(c.env.DB);
    const shop = shops[0];
    if (!shop) return c.html(PORTAL_DARK_HTML, 200);
    const store = new TenantStore(c.env.DB, shop);
    const cfg = await store.getConfig();
    let raw: Record<string, string | File>;
    try { raw = await c.req.parseBody(); } catch { raw = {}; }
    const email = typeof raw.email === 'string' ? raw.email : '';
    const r = await handlePortalLogin({ store, cfg, env: c.env, email });
    return c.html(r.html, 200);
  } catch (e) {
    // Same uniformity rule as /proxy/affiliate/apply's POST catch: the body
    // here must be INDISTINGUISHABLE from the normal uniform response - a
    // D1 hiccup mid-flow must never read differently from a normal "check
    // your email" outcome.
    console.warn(`affiliate portal login failed: ${(e as Error).message}`);
    return c.html(GENERIC_LOGIN_HTML, 200);
  }
});

app.get('/affiliate/portal/data', async (c) => {
  try {
    const shops = await listActiveShops(c.env.DB);
    const shop = shops[0];
    if (!shop) return c.json({ ok: false, error: 'The partner portal is not currently available.' });
    const store = new TenantStore(c.env.DB, shop);
    const cfg = await store.getConfig();
    const sessionCookie = getCookie(c, SESSION_COOKIE_NAME);
    const r = await handlePortalData({ store, cfg, secret: c.env.SHOPIFY_API_SECRET, sessionCookie });
    return c.json(r.body, r.status as 200 | 401);
  } catch (e) {
    console.warn(`affiliate portal data failed: ${(e as Error).message}`);
    return c.json({ ok: false, error: 'The partner portal is not currently available.' });
  }
});

// --- uninstall webhook ---
app.post('/webhooks/uninstall', async (c) => {
  const shopify = makeShopify(c.env);
  const body = await c.req.text();
  const valid = await shopify.webhooks.validate({ rawBody: body, rawRequest: c.req.raw });
  if (!valid.valid) return c.text('invalid', 401);
  const shop = c.req.header('X-Shopify-Shop-Domain') ?? '';
  await handleUninstall(c.env.DB, shop);
  return c.text('ok');
});

// --- orders/paid webhook (W-FULFIL Stage A: receive + validate, no money leg).
// A bad signature still answers 401; a body that is not JSON, or has no
// usable order id, or a shop with no config, answers 200 with nothing written
// - it can never succeed, so asking for a retry is pointless. Anything else
// that throws gets whatever handleOrderWebhookFailure/onWebhookFailure
// decides, instead of always 200 - see webhook-retry.ts. ---
app.post('/webhooks/orders-paid', async (c) => {
  const shopify = makeShopify(c.env);
  const body = await c.req.text();
  const valid = await shopify.webhooks.validate({ rawBody: body, rawRequest: c.req.raw });
  if (!valid.valid) return c.text('invalid', 401);
  const shop = c.req.header('X-Shopify-Shop-Domain') ?? '';
  const webhookId = c.req.header('X-Shopify-Webhook-Id') ?? null;
  const store = new TenantStore(c.env.DB, shop);
  let cfg: TenantConfig | null = null;
  let orderId = '';
  try {
    cfg = await store.getConfig();
    if (!cfg) return c.text('ok'); // not configured - ack so Shopify stops retrying
    let parsedBody: unknown;
    try { parsedBody = JSON.parse(body); } catch { return c.text('ok'); } // not JSON - can never succeed, no retry
    const order = parseOrderWebhook(parsedBody);
    orderId = order.shopifyOrderId;
    if (!orderId) return c.text('ok');
    const { holds, lineItems } = await validateOrder(order, store, cfg);
    const fulfilAfter = new Date(Date.now() + FULFIL_GRACE_MINUTES * 60_000).toISOString();
    const isNew = await store.insertOrderIfNew({
      shopifyOrderId: order.shopifyOrderId,
      orderName: order.orderName || null,
      totalPrice: order.totalPrice,
      currency: order.currency,
      financialStatus: order.financialStatus || null,
      riskLevel: order.riskLevel,
      status: holds.length ? 'held' : 'queued',
      holdReasons: holds,
      addressJson: order.address ? JSON.stringify(order.address) : null,
      lineItemsJson: JSON.stringify(lineItems),
      fulfilAfter: holds.length ? null : fulfilAfter
    });
    if (isNew) console.log(`order ${order.orderName} ${holds.length ? 'HELD (' + holds.join(',') + ')' : 'queued'}`);
    // Order trail (phase 2): received, then held/queued - recorded only on
    // first receipt (isNew) so webhook retries never double the trail. Detail
    // carries only the hold reasons or the fulfil-after time, never anything
    // from the payload (no name, address, email or phone).
    if (isNew) {
      await store.addOrderEvent(order.shopifyOrderId, 'received');
      if (holds.length) {
        await store.addOrderEvent(order.shopifyOrderId, 'held', holds.join(','));
      } else {
        await store.addOrderEvent(order.shopifyOrderId, 'queued', `fulfil after ${fulfilAfter}`);
      }
    } else {
      // The row already existed, which usually means a genuine duplicate
      // delivery. But a prior delivery can also have inserted the row and
      // then never got to write the trail, because it died or timed out
      // before it answered - Shopify only redelivers a request that never
      // got a response, not one that answered while a write on its own side
      // silently failed (addOrderEvent swallows its own errors, so that kind
      // of gap cannot be healed from here). An empty trail is how the
      // half-done insert is told apart from a real duplicate, and the healed
      // trail is built from the STORED row only, never from this delivery's
      // own payload, so it matches whatever the successful insert actually
      // wrote. The money observer's money-read lines are left out of that
      // test: it reads a new order within 15 minutes, whatever the delivery
      // managed to write.
      const existingTrail = (await store.listOrderEvents(order.shopifyOrderId)).filter((e) => e.kind !== 'money-read');
      if (existingTrail.length === 0) {
        const storedOrder = await store.getOrder(order.shopifyOrderId);
        if (storedOrder) {
          await store.addOrderEvent(order.shopifyOrderId, 'received');
          if (storedOrder.status === 'held') {
            let reasons: string[] = [];
            // Keep the array check and the stringify INSIDE the guard, the
            // same way hasFraudHoldHistory treats this column in
            // fulfil-run.ts: a stored value that parses cleanly to something
            // other than an array must still fall back to an empty list
            // instead of crashing the join below.
            try {
              const parsed = JSON.parse(storedOrder.hold_reasons ?? '[]');
              reasons = Array.isArray(parsed) ? parsed.map((r: unknown) => String(r)) : [];
            } catch { /* best-effort detail only */ }
            await store.addOrderEvent(order.shopifyOrderId, 'held', reasons.join(','));
          } else if (storedOrder.status === 'queued') {
            const detail = storedOrder.fulfil_after ? `fulfil after ${storedOrder.fulfil_after}` : null;
            await store.addOrderEvent(order.shopifyOrderId, 'queued', detail);
          }
        }
      }
    }
    // Real ORDER events feed the deterministic "Selling fast" badge and the 30-day
    // cull. Recorded only on first receipt (isNew) so webhook retries never double
    // count; best-effort, never blocks the ack.
    if (isNew) {
      for (const li of lineItems) {
        if (li.cjPid) c.executionCtx.waitUntil(store.recordEvent(li.cjPid, 'order').catch(() => undefined));
      }
    }
    c.executionCtx.waitUntil(attributePaidOrder(store, order).then(() => undefined));
    // A paying customer is never left in the spam pile (aramid b4b33fbf,
    // 2026-10-07): a sender block on the buyer's address lifts. Best-effort,
    // and idempotent across redeliveries.
    if (order.customerEmail) await store.unblockContact(order.customerEmail.trim().toLowerCase()).catch(() => undefined);
  } catch (e) {
    return handleOrderWebhookFailure(c, store, cfg, webhookId, 'orders/paid', orderId, e);
  }
  return c.text('ok');
});

// --- orders/cancelled webhook: applies the cancel decision to our order row
// and alerts the owner when needed, wired to the outside world.
// Same shape as orders-paid: validate, read the shop, one try block, log,
// answer per the failure contract above. applyCancel writes its own trail
// (cancel-received) and dedupes on it, so redelivery of the same event is a
// no-op here; the alert it returns is delivered and confirmed separately,
// through sendOrderAlert. ---
app.post('/webhooks/orders-cancelled', async (c) => {
  const shopify = makeShopify(c.env);
  const body = await c.req.text();
  const valid = await shopify.webhooks.validate({ rawBody: body, rawRequest: c.req.raw });
  if (!valid.valid) return c.text('invalid', 401);
  const shop = c.req.header('X-Shopify-Shop-Domain') ?? '';
  const webhookId = c.req.header('X-Shopify-Webhook-Id') ?? null;
  const store = new TenantStore(c.env.DB, shop);
  let cfg: TenantConfig | null = null;
  let orderId = '';
  try {
    cfg = await store.getConfig();
    if (!cfg) return c.text('ok'); // not configured - ack so Shopify stops retrying
    let parsedBody: unknown;
    try { parsedBody = JSON.parse(body); } catch { return c.text('ok'); } // not JSON - can never succeed, no retry
    orderId = cancelledOrderId(parsedBody);
    if (!orderId) return c.text('ok');
    const outcome = await applyCancel(store, orderId);
    if (outcome.alert) await sendOrderAlert(c, store, cfg, orderId, outcome.alert);
  } catch (e) {
    return handleOrderWebhookFailure(c, store, cfg, webhookId, 'orders/cancelled', orderId, e);
  }
  return c.text('ok');
});

// --- refunds/create webhook, wired to the outside world.
// Same shape as orders-cancelled. applyRefund writes its own trail
// (refund-received) and dedupes on the refund's own identity read from the
// whole trail, so any number of redeliveries change nothing after the
// first; the alert it returns is delivered and confirmed separately,
// through sendOrderAlert. ---
app.post('/webhooks/refunds-create', async (c) => {
  const shopify = makeShopify(c.env);
  const body = await c.req.text();
  const valid = await shopify.webhooks.validate({ rawBody: body, rawRequest: c.req.raw });
  if (!valid.valid) return c.text('invalid', 401);
  const shop = c.req.header('X-Shopify-Shop-Domain') ?? '';
  const webhookId = c.req.header('X-Shopify-Webhook-Id') ?? null;
  const store = new TenantStore(c.env.DB, shop);
  let cfg: TenantConfig | null = null;
  let orderId = '';
  try {
    cfg = await store.getConfig();
    if (!cfg) return c.text('ok'); // not configured - ack so Shopify stops retrying
    let parsedBody: unknown;
    try { parsedBody = JSON.parse(body); } catch { return c.text('ok'); } // not JSON - can never succeed, no retry
    const info = refundInfo(parsedBody);
    orderId = info.orderId;
    if (!orderId) return c.text('ok');
    const outcome = await applyRefund(store, info);
    if (outcome.alert) await sendOrderAlert(c, store, cfg, orderId, outcome.alert);
  } catch (e) {
    return handleOrderWebhookFailure(c, store, cfg, webhookId, 'refunds/create', orderId, e);
  }
  return c.text('ok');
});

// --- GDPR mandatory webhooks (HMAC-verified; all return 200) ---
async function gdprWebhook(c: Context<{ Bindings: Env }>, handle: (store: TenantStore, payload: Record<string, unknown>) => Promise<void>): Promise<Response> {
  const shopify = makeShopify(c.env);
  const body = await c.req.text();
  const valid = await shopify.webhooks.validate({ rawBody: body, rawRequest: c.req.raw });
  if (!valid.valid) return c.text('invalid', 401);
  const shop = c.req.header('X-Shopify-Shop-Domain') ?? '';
  try {
    await handle(new TenantStore(c.env.DB, shop), JSON.parse(body) as Record<string, unknown>);
  } catch (e) {
    console.warn(`gdpr webhook failed for ${shop}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return c.text('ok');
}
/** Finish the R2 side of an erasure after the response (design 2026-11-14,
 * 5.8). The owed prefixes were recorded in the redact's own D1 batch, so a
 * failure or timeout here is picked up by the daily file-erasures stage. */
function finishFileErasure(c: Context<{ Bindings: Env }>, shop: string): void {
  const bucket = c.env.INBOX_FILES;
  if (!bucket) return;
  const p = eraseOwedFiles(bucket, c.env.DB, shop)
    .then((r) => console.log(`gdpr file erasure for ${shop}: ${r.deleted} file(s) deleted, ${r.remaining} prefix(es) left for the daily stage`))
    .catch((e) => console.warn(`gdpr file erasure failed for ${shop}: ${e instanceof Error ? e.message : String(e)}`));
  try { c.executionCtx.waitUntil(p); } catch { /* no execution context (tests): the promise still runs */ }
}
// What personal data we hold for a customer = the shipping address on their orders.
app.post('/webhooks/customers-data-request', (c) =>
  gdprWebhook(c, async (store, p) => {
    const ids = Array.isArray(p.orders_requested) ? p.orders_requested.map(String) : [];
    console.log(`customers/data_request: shop holds order shipping data for orders [${ids.join(',')}] - operator to provide to the data subject`);
    const email = ((p.customer as { email?: string } | undefined)?.email ?? '').toString();
    if (email) {
      const s = await store.inboxDataSummary(email);
      console.log(`customers/data_request: shop also holds ${s.threads} inbox thread(s) / ${s.messages} message(s) / ${s.attachments} file(s) for ${email} - operator to provide to the data subject`);
    }
  }));
// Erase the PII we hold for the named orders.
app.post('/webhooks/customers-redact', (c) =>
  gdprWebhook(c, async (store, p) => {
    const ids = Array.isArray(p.orders_to_redact) ? p.orders_to_redact.map(String) : [];
    const n = await store.redactOrders(ids);
    const email = ((p.customer as { email?: string } | undefined)?.email ?? '').toString();
    // The affiliate self-serve buyer hash (affiliate_orders.buyer_email_hash,
    // written by attributeAffiliateOrders via hashBuyerEmail) can only be
    // found/nulled by redactContact when the SAME hash is supplied - compute
    // it here the identical way the attribution sweep does (Task 2 built the
    // hash, Task 1 built the optional param; this is the missing wire).
    const inboxRemoved = email ? await store.redactContact(email, await hashBuyerEmail(email, c.env.SHOPIFY_API_SECRET)) : 0;
    console.log(`customers/redact: erased ${n} order row(s) + ${inboxRemoved} inbox row(s)`);
    if (email) finishFileErasure(c, store.shop);
  }));
// Purge ALL data for the shop (~48h after uninstall).
app.post('/webhooks/shop-redact', (c) =>
  gdprWebhook(c, async (store) => {
    await store.redactShop();
    console.log('shop/redact: shop data purged');
    finishFileErasure(c, store.shop);
  }));

// --- Email engagement events: Resend webhook (svix-signed) ---
// Stores delivered/opened/clicked/bounced/complained events against the active
// shop; spam complaints and permanent bounces feed the suppression list. The
// signing secret lives sealed in the credential vault (stored by
// /api/email-tracking/setup); unconfigured or bad-signature requests get 401.
// Public storewide-event feed (2026-07-06): tells the storefront welcome modal
// which code event is running RIGHT NOW, so the modal tears itself down when
// the event ends (or re-points to a new code) without a theme edit. Public by
// design - the payload is the same marketing info already printed on the
// storefront. Cached 10 minutes so storefront traffic never hammers Shopify;
// CORS * because the theme fetches cross-origin from activepaw.co.uk.
app.get('/public/event', async (c) => {
  const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=120' };
  const shops = await listActiveShops(c.env.DB);
  if (!shops.length) return c.json({ error: 'unavailable' }, 503, headers);
  const store = new TenantStore(c.env.DB, shops[0]);
  const cached = await store.getSearchCache('public:event');
  if (cached) {
    try { return c.json(JSON.parse(cached), 200, headers); } catch { /* recompute below */ }
  }
  const admin = await adminForShop(c.env, store).catch(() => null);
  if (!admin) return c.json({ error: 'unavailable' }, 503, headers);
  const probe = await fetchActiveOrderPromos(admin);
  if (!probe.ok) return c.json({ error: 'unavailable' }, 503, headers);
  const payload = await buildPublicEventFeed(store, probe.promos, Date.now(), admin);
  await store.putSearchCache('public:event', JSON.stringify(payload), 10 / 1440);
  return c.json(payload, 200, headers);
});
app.post('/webhooks/resend', async (c) => {
  const raw = await c.req.text();
  const shops = await listActiveShops(c.env.DB);
  const shop = shops[0];
  if (!shop) return c.json({ ok: false, error: 'no active shop' });
  const store = new TenantStore(c.env.DB, shop);
  const cred = await store.getSupplierCredential('resend-webhook');
  const tenant = await store.getTenant();
  if (!cred || !tenant) return c.json({ ok: false, error: 'not configured' }, 401);
  const vault = await Vault.fromMasterKey(c.env.PAWSCOUT_MASTER_KEY);
  const secret = await vault.open(tenant.dek_wrapped, cred.api_key_enc);
  const svixId = c.req.header('svix-id');
  const valid = await verifySvixSignature(secret, {
    id: svixId, timestamp: c.req.header('svix-timestamp'), signature: c.req.header('svix-signature')
  }, raw);
  if (!valid || !svixId) return c.json({ ok: false, error: 'invalid signature' }, 401);
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { return c.json({ ok: false, error: 'invalid JSON' }, 400); }
  const event = parseResendEvent(payload);
  // Non-email or malformed events are acknowledged (200) so svix stops retrying.
  if (!event) return c.json({ ok: true, ignored: true });
  const r = await applyResendEvent(store, svixId, event);
  return c.json({ ok: true, ...r });
});

// --- W-INBOX: inbound email handler (Cloudflare Email Routing → Worker) ---
// Reads the raw message, parses + stores it against the (first-party) active
// shop. Classification runs later on the cron sweep, not here.
// A message that cannot be stored is kept in the inbox files bucket and retried
// by the 15-minute run (src/inbox/dead-letter.ts); one the parser cannot read is
// held there and the owner is alerted. Before 2026-12-06 both were only logged,
// so the email was lost (inbox audit 2026-12-05, theme T01).
export async function handleInboundEmail(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext): Promise<void> {
  let raw: ArrayBuffer | null = null;
  let shop: string | null = null;
  try {
    // Parsed once, before the shop check, so the part summary also reaches the
    // log on staging (no shop) - the only place a delivered MIME can be seen.
    raw = await new Response(message.raw).arrayBuffer();
    const parsed = await parseInbound(raw);
    if (parsed.attachments?.length) console.log(`inbound parts: ${describeParts(parsed)}`);
    const shops = await listActiveShops(env.DB);
    shop = shops[0] ?? null;
    if (!shop) { console.warn('inbound email: no active shop configured'); return; }
    if (parsed.parseFailed) {
      const kept = await keepUnstoredInbound(env, raw, 'parse', new Error('the message could not be parsed'), message.from ?? null, shop);
      if (!kept) bounceUnkept(message);
      return;
    }
    const store = new TenantStore(env.DB, shop);
    const r = await ingestParsed(store, parsed, { files: env.INBOX_FILES });
    console.log(`inbound email stored: thread ${r.threadId}${r.deduped ? ' (dup)' : ''}`);
    // W-INBOX-1 rollback net: also forward a copy to the owner until capture is trusted.
    if (env.INBOX_FORWARD_TO) {
      try { await message.forward(env.INBOX_FORWARD_TO); }
      catch (e) { console.warn(`inbound forward failed: ${(e as Error).message}`); }
    }
  } catch (e) {
    console.warn(`inbound email handler failed: ${(e as Error).message}`);
    const kept = raw ? await keepUnstoredInbound(env, raw, 'store', e, message.from ?? null, shop) : null;
    if (!kept) bounceUnkept(message);
  }
}

/** When an email could be neither stored nor kept, refuse it so the sender's
 * server returns it to them: a bounce they can act on beats a silent loss. Only
 * then: a message that was kept is retried and must not also bounce. */
function bounceUnkept(message: ForwardableEmailMessage): void {
  try {
    message.setReject('We could not accept your message right now. Please try again later or email contact@activepaw.co.uk.');
  } catch (e) {
    console.warn(`inbound email could not be rejected either: ${(e as Error).message}`);
  }
}

const DAILY_CRON = '17 4 * * *';
const worker: ExportedHandler<Env> = {
  fetch: (req, env, ctx) => app.fetch(req, env, ctx),
  scheduled: (controller, env, ctx) => {
    // Daily cron → start the staged maintenance chain; the 15-min cron → order
    // pipeline + inbox classify sweep + market-visibility reconcile (pulls a
    // freshly published cross-lane product out of the wrong markets within one
    // sweep) + resume of any in-flight daily chain (the nightly outgrew one
    // 15-minute invocation, so it completes across ticks).
    ctx.waitUntil(
      controller.cron === DAILY_CRON
        ? Promise.all([runDailyMaintenance(env), maybeAffiliatePayoutReminder(env)]).then(() => undefined)
        : Promise.all([runOrderPipeline(env), retryDeadLetteredInbound(env), runInboxClassifySweep(env), runMarketVisibilityReconcile(env), runProfitAgentSweep(env), runSyndicationSweep(env), runAffiliateScreenSweep(env), runScopeWatch(env), resumeDailyMaintenance(env)]).then(() => undefined)
    );
  },
  email: (message, env, ctx) => handleInboundEmail(message, env, ctx)
};

export default worker;
