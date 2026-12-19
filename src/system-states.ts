import type { Env } from './types';
import { DEFAULT_LOGISTICS, DEFAULT_GATES, DEFAULT_PRICING, DEFAULT_ADDONS, DEFAULT_SEMANTIC } from './types';
import type { TenantStore } from './tenant-store';
import { DEFAULT_INBOX, INBOX_LABELS } from './inbox/types';
import { resolveAgents } from './inbox/agents/config';
import { getTrackingStatus } from './resend-events';
import { SENDING_DOMAIN } from './email';
import { JOB_STAMP_DAILY, JOB_STAMP_PIPELINE, JOB_STAMP_MARKETS } from './jobs';
import { defaultFetch } from './safe-fetch';
import { adminForShop } from './inbox/invoice-routes';
import { probeGrantedScopes, missingScopes, REDIRECT_SCOPES, ORDER_CANCEL_SCOPES } from './shopify-scopes';

/**
 * System states register (2026-07-06, owner request after the stale
 * "Turn on tracking" nagging): ONE live table of every switch and enforcement
 * setting in the system, so "is this toggle on?" has a single quick answer.
 *
 * Design rule: this register READS, it never stores. Every value is resolved
 * at request time from the exact store the enforcing code reads (tenant_config
 * columns, credential vault presence, event tables, job stamps, live Resend
 * probe). A materialised copy would go stale the moment the owner acted - the
 * precise failure this register exists to end. docs/STATES.md carries the
 * same map as a quick reference for direct D1 checks; a test pins the two
 * together so a state cannot be added without documenting where it lives.
 */

export interface SystemState {
  key: string;            // stable slug, e.g. 'inbox.autosend'
  label: string;          // owner-readable name
  value: string;          // rendered current value ('On', 'Manual (HITL)', '80', ...)
  on: boolean | null;     // chip colour: true=active, false=off/missing, null=informational
  detail?: string;        // context ('effective only with the master on', last-event time, ...)
  source: string;         // the authoritative store this value was read from
}

export interface SystemStatesReport {
  ok: true;
  checkedAt: string;
  groups: { title: string; states: SystemState[] }[];
}

const onOff = (b: boolean) => (b ? 'On' : 'Off');

function marketsStampSummary(raw: string | null): { value: string; on: boolean | null; detail?: string } {
  if (!raw) return { value: 'never', on: false };
  try {
    const j = JSON.parse(raw) as { at?: string };
    if (j.at) return { value: j.at, on: null, detail: raw.length > 140 ? raw.slice(0, 140) + '…' : raw };
  } catch { /* plain-string stamp */ }
  return { value: raw.length > 40 ? 'recorded' : raw, on: null, detail: raw.length > 140 ? raw.slice(0, 140) + '…' : raw };
}

export async function collectSystemStates(
  env: Env, store: TenantStore, fetchImpl: typeof fetch = defaultFetch
): Promise<SystemStatesReport | { ok: false; error: string }> {
  const cfg = await store.getConfig();
  if (!cfg) return { ok: false, error: 'Tenant not found' };
  const inbox = { ...DEFAULT_INBOX, ...cfg.inbox };
  const agents = resolveAgents(inbox);
  const fulfil = cfg.fulfil ?? { mode: 'manual' as const };
  const logistics = { ...DEFAULT_LOGISTICS, ...(fulfil.logistics ?? {}) };
  const gates = { ...DEFAULT_GATES, ...cfg.gates };
  const pricing = { ...DEFAULT_PRICING, ...cfg.pricing };
  const addons = { ...DEFAULT_ADDONS, ...cfg.addons };
  const semantic = { ...DEFAULT_SEMANTIC, ...(cfg.semantic ?? {}) };

  // Fails soft: a states page that 500s because a roll-up query broke is worse
  // than one missing a line, and every other row here is still useful.
  const funnel = await store.failureReasonCounts().catch(() => []);
  // Same fail-soft contract as the counts above: this register must never 500
  // because one diagnostic read failed.
  const funnelDetails = await store.failureDetails(200).catch(() => []);
  const tenant = await store.getTenant();
  const cjCred = await store.getSupplierCredential('cj');
  const webhookCred = await store.getSupplierCredential('resend-webhook');
  const pulse = await store.emailEventPulse();
  const suppressed = await store.countUnsubscribes();
  const consentingPartners = (await store.listConsentingPartnerEmails()).length;
  const recurringRows = await store.listRecurringEvents();
  const enabledEvents = recurringRows.filter((r) => r.enabled === 1).map((r) => r.key);
  const dailyStamp = await store.getSearchCache(JOB_STAMP_DAILY);
  const pipelineStamp = await store.getSearchCache(JOB_STAMP_PIPELINE);
  const marketsStamp = marketsStampSummary(await store.getSearchCache(JOB_STAMP_MARKETS));

  // Email tracking: the ground truth is evidence, in two layers. The Resend
  // domain flags (live probe) say tracking WILL be measured; the sealed webhook
  // secret + stored events say the reporting pipeline HAS worked end-to-end.
  let trackingValue = 'Unknown';
  let trackingOn: boolean | null = null;
  const trackingBits: string[] = [];
  if (env.RESEND_API_KEY) {
    const probe = await getTrackingStatus(env.RESEND_API_KEY, SENDING_DOMAIN, fetchImpl);
    if (probe.ok) {
      const flagged = probe.status.openTracking && probe.status.clickTracking;
      trackingBits.push(`domain open/click: ${flagged ? 'on' : 'off'}`);
      trackingOn = flagged && !!webhookCred;
      trackingValue = trackingOn ? 'On' : 'Off';
    } else trackingBits.push(`domain probe failed: ${probe.error}`);
  } else trackingBits.push('RESEND_API_KEY not set: domain flags not probed');
  if (trackingOn === null && webhookCred && pulse.total > 0) { trackingValue = 'On (events flowing)'; trackingOn = true; }
  trackingBits.push(webhookCred ? 'webhook secret sealed' : 'webhook secret NOT stored');
  trackingBits.push(pulse.total > 0 ? `${pulse.total} events, latest ${pulse.latestAt}` : 'no events stored yet');

  // GRANTED SCOPES, ASKED OF SHOPIFY. `tenants.scopes` is a stale record of the
  // last token write, not what the app holds - it was measured on 2026-07-31
  // still reading its 2026-07-03 value, missing write_content, which the blog
  // pipeline uses nightly. Dev Dashboard grants arrive by token exchange and
  // never touch that column. So the register asks the live API, exactly as it
  // does for Resend tracking, rather than reporting our own notes back to us.
  let scopesValue = 'Not probed';
  let scopesOn: boolean | null = null;
  let scopesDetail = 'no Shopify token stored';
  let redirectValue = 'Unknown';
  let redirectOn: boolean | null = null;
  let redirectDetail = 'granted scopes could not be read';
  // Cancel and refund needs write_orders (order flow part 1b). Read from the
  // same probe; a probe that fails is "Probe failed", never "MISSING".
  let cancelValue = 'Not probed';
  let cancelOn: boolean | null = null;
  let cancelDetail = 'no Shopify token stored';
  const admin = tenant ? await adminForShop(env, store, fetchImpl).catch(() => null) : null;
  if (admin) {
    const probe = await probeGrantedScopes(admin);
    if (probe.ok) {
      scopesValue = `${probe.granted.length} granted`;
      scopesOn = null;
      scopesDetail = probe.granted.join(', ');
      const missing = missingScopes(probe.granted, REDIRECT_SCOPES);
      redirectOn = missing.length === 0;
      redirectValue = redirectOn ? 'Granted' : 'NOT GRANTED';
      redirectDetail = redirectOn
        ? 'archives can create a URL redirect; the no-movement cull is able to act'
        : `missing ${missing.join(', ')} - every archive refuses with 'missing-scope' and the cull is dormant. Add both in the Dev Dashboard, then reload this page to re-probe.`;
      const cancelMissing = missingScopes(probe.granted, ORDER_CANCEL_SCOPES);
      cancelOn = cancelMissing.length === 0;
      cancelValue = cancelOn ? 'Granted' : 'MISSING';
      cancelDetail = cancelOn
        ? 'Cancel and refund can cancel an order in Shopify and refund it in full'
        : `${cancelMissing.join(', ')} is not granted: Cancel and refund answers that it has no permission. Add it in the app's Versions page, then click Update in the shop.`;
    } else {
      // An unreachable API is NOT the same fact as a missing scope, and saying
      // so is the whole point. Leaving these null keeps the chip informational.
      scopesValue = 'Probe failed';
      scopesDetail = probe.error;
      redirectDetail = `probe failed: ${probe.error}`;
      cancelValue = 'Probe failed';
      cancelDetail = `probe failed: ${probe.error}`;
    }
  } else if (tenant) {
    scopesDetail = 'token could not be opened from the vault';
    redirectDetail = scopesDetail;
    cancelDetail = scopesDetail;
  }

  const groups: SystemStatesReport['groups'] = [
    {
      title: 'Reply automation',
      states: [
        { key: 'inbox.enabled', label: 'Inbox processing', value: onOff(inbox.enabled), on: inbox.enabled, source: 'tenant_config.inbox.enabled' },
        { key: 'inbox.autosend', label: 'Reply mode master', value: inbox.autosend ? 'Automatic' : 'Manual (HITL)', on: inbox.autosend, detail: 'nothing sends alone unless this AND the lane switch are on', source: 'tenant_config.inbox.autosend' },
        ...INBOX_LABELS.map((l) => ({
          key: `inbox.agents.${l}.autosend`, label: `Auto-send: ${l}`, value: onOff(agents[l].autosend), on: agents[l].autosend,
          detail: 'effective only with the master on', source: `tenant_config.inbox.agents.${l}.autosend`
        })),
        { key: 'inbox.autoConfidenceThreshold', label: 'Auto-send confidence floor', value: String(inbox.autoConfidenceThreshold), on: null, source: 'tenant_config.inbox.autoConfidenceThreshold' },
        { key: 'inbox.intentThreshold', label: 'Hot-lead alert floor', value: String(inbox.intentThreshold), on: null, source: 'tenant_config.inbox.intentThreshold' },
        { key: 'inbox.alertEmail', label: 'Owner alert address', value: inbox.alertEmail || fulfil.alertEmail || 'not set', on: !!(inbox.alertEmail || fulfil.alertEmail), detail: 'inbox value, falling back to the fulfilment one', source: 'tenant_config.inbox.alertEmail / fulfil.alertEmail' }
      ]
    },
    {
      title: 'Invoicing',
      states: [
        { key: 'inbox.autoInvoice', label: 'Auto-invoice', value: onOff(inbox.autoInvoice), on: inbox.autoInvoice, source: 'tenant_config.inbox.autoInvoice' },
        { key: 'inbox.invoiceConfidenceThreshold', label: 'Auto-invoice confidence floor', value: String(inbox.invoiceConfidenceThreshold), on: null, source: 'tenant_config.inbox.invoiceConfidenceThreshold' },
        { key: 'inbox.invoiceValueCeiling', label: 'Auto-invoice value ceiling (GBP)', value: String(inbox.invoiceValueCeiling), on: null, source: 'tenant_config.inbox.invoiceValueCeiling' },
        { key: 'inbox.invoiceRateLimit', label: 'Invoices per contact per day', value: String(inbox.invoiceRateLimit), on: null, source: 'tenant_config.inbox.invoiceRateLimit' }
      ]
    },
    {
      title: 'Partnerships',
      states: [
        { key: 'inbox.affiliateMode', label: 'Partnership approaches', value: inbox.affiliateMode, on: null, detail: 'signup_page = point at the self-serve application form; funnel_voucher = screen over email for a code trial; decline_all = the old policy', source: 'tenant_config.inbox.affiliateMode' },
        { key: 'inbox.autoIssueVoucher', label: 'Auto-issue voucher trials', value: onOff(inbox.autoIssueVoucher === true), on: inbox.autoIssueVoucher === true, detail: 'also requires the reply-mode master', source: 'tenant_config.inbox.autoIssueVoucher' },
        { key: 'partners.consenting', label: 'Partners opted in to updates', value: String(consentingPartners), on: null, detail: 'the Campaigns partner audience', source: 'affiliate_partners.marketing_consent = 1 (status active or queued)' }
      ]
    },
    {
      title: 'Marketing email',
      states: [
        { key: 'inbox.postalAddress', label: 'Business postal address', value: inbox.postalAddress ? 'Set' : 'MISSING', on: !!inbox.postalAddress, detail: inbox.postalAddress ? inbox.postalAddress : 'campaigns refuse to send without it', source: 'tenant_config.inbox.postalAddress' },
        { key: 'email.tracking', label: 'Email engagement tracking', value: trackingValue, on: trackingOn, detail: trackingBits.join('; '), source: 'Resend domain flags + supplier_credentials resend-webhook + email_events' },
        { key: 'email.suppressed', label: 'Suppression list size', value: String(suppressed), on: null, detail: 'unsubscribes, spam complaints, permanent bounces', source: 'email_unsubscribes' },
        { key: 'events.recurring', label: 'Yearly events enabled', value: String(enabledEvents.length), on: enabledEvents.length ? true : null, detail: enabledEvents.length ? enabledEvents.join(', ') : 'none enabled - see the Events view', source: 'recurring_events (enabled = 1); occurrence dates live in the Shopify discounts' }
      ]
    },
    {
      title: 'Fulfilment and shipping',
      states: [
        { key: 'fulfil.mode', label: 'Fulfilment mode', value: fulfil.mode, on: null, detail: 'manual = queue only; pawscout = create+pay+track; cj = CJ app owns it', source: 'tenant_config.fulfil.mode' },
        { key: 'fulfil.createOnly', label: 'Create-only (no auto-pay)', value: onOff(fulfil.createOnly === true), on: fulfil.createOnly === true, source: 'tenant_config.fulfil.createOnly' },
        { key: 'fulfil.gbFreeUkLive', label: 'Free-UK-delivery claim live', value: onOff(fulfil.gbFreeUkLive === true), on: fulfil.gbFreeUkLive === true, detail: 'shipping agent may state free UK delivery for GB stock only when on', source: 'tenant_config.fulfil.gbFreeUkLive' },
        { key: 'fulfil.logistics', label: 'Delivery-time envelope (days)', value: `processing ${logistics.processingDaysMin}-${logistics.processingDaysMax}, customs ${logistics.customsDaysMax}, slack ${logistics.transitSlackDays}`, on: null, detail: `matrix staleness hedge ${logistics.stalenessHours}h`, source: 'tenant_config.fulfil.logistics' },
        { key: 'fulfil.shipCost', label: 'Freight conversion', value: `fx ${fulfil.shipFx ?? 0.82}, handling GBP ${fulfil.shipHandlingGbp ?? 0}`, on: null, source: 'tenant_config.fulfil.shipFx / shipHandlingGbp' },
        { key: 'fulfil.servedCountries', label: 'Served destinations', value: fulfil.servedCountries?.length ? `${fulfil.servedCountries.length} configured` : 'default set', on: null, detail: fulfil.servedCountries?.join(', '), source: 'tenant_config.fulfil.servedCountries' }
      ]
    },
    {
      title: 'Catalog gates and pricing',
      states: [
        { key: 'llm.enabled', label: 'AI curation', value: onOff(cfg.llm.enabled), on: cfg.llm.enabled, detail: `relevance floor ${cfg.llm.scoreThreshold}`, source: 'tenant_config.llm' },
        { key: 'gates', label: 'Import gates', value: `popularity ${gates.popularityFloor}, price $${gates.priceMin}-$${gates.priceMax}, ${gates.relevance}`, on: null, source: 'tenant_config.gates' },
        { key: 'pricing', label: 'Pricing chain', value: `${pricing.multiplier}x, floor ${pricing.floor}x, min margin GBP ${pricing.minMarginGbp}` + (pricing.maxMarginGbp != null ? `, cap GBP ${pricing.maxMarginGbp}` : ''), on: null, detail: `fx ${pricing.fxUsdToGbp} +${pricing.fxBufferPct}% buffer`, source: 'tenant_config.pricing' },
        { key: 'addons.enabled', label: 'Add-on lane', value: onOff(addons.enabled), on: addons.enabled, detail: `$${addons.priceMinUsd}-$${addons.priceMaxUsd}, pool ${addons.poolSize}, ${addons.suppressFromBrowse ? 'hidden from browse' : 'visible'}`, source: 'tenant_config.addons' },
        { key: 'semantic.enabled', label: 'Semantic term library', value: onOff(semantic.enabled), on: semantic.enabled, detail: `max ${semantic.maxExpansions} expansions, ttl ${semantic.ttlDays}d`, source: 'tenant_config.semantic' },
        { key: 'target', label: 'Per-collection target', value: String(cfg.target), on: null, source: 'tenant_config.target' },
        // WHICH gate is actually binding. Without this the only visible fact is
        // that the catalog is small, which says nothing about whether that is
        // discipline or a misconfigured floor. Read it before moving any
        // threshold above. 'unrecorded' is the pre-0037 backlog, not a fault.
        {
          key: 'catalog.funnel',
          label: 'Rejected at admission',
          value: funnel.length
            ? funnel.map((f) => `${f.reason} ${f.n}`).join(', ')
            : 'none rejected',
          on: null,
          detail: 'why products never entered the catalog; tune the binding gate, not the total',
          source: 'product_links.fail_reason'
        },
        // HOW HARD the binding gate binds. The counts above cannot separate
        // "missed the floor by 20p" from "missed it by GBP 5", and those imply
        // opposite decisions. One worked example per gate is enough to tell them
        // apart at a glance; the full set is in product_links.fail_detail.
        {
          key: 'catalog.funnel.detail',
          label: 'How far each rejection missed',
          value: funnelDetails.length
            ? `${funnelDetails.length} recorded`
            : 'not yet recorded (fills in as the nightly sweep re-screens)',
          on: null,
          detail: funnelDetails.length
            ? [...new Map(funnelDetails.map((d) => [d.reason, d])).values()]
                .slice(0, 4)
                .map((d) => `${d.reason}: ${(d.detail ?? '').slice(0, 90)}`)
                .join(' | ')
            : 'no product has been re-screened since migration 0038',
          source: 'product_links.fail_detail'
        }
      ]
    },
    {
      title: 'Connections',
      states: [
        { key: 'conn.shopify', label: 'Shopify', value: tenant ? 'Connected' : 'NOT CONNECTED', on: !!tenant, detail: tenant ? 'granted scopes are probed live below; the tenants row records only the last token write' : undefined, source: 'tenants row' },
        { key: 'conn.shopify.scopes', label: 'Granted scopes (live)', value: scopesValue, on: scopesOn, detail: scopesDetail, source: 'Admin API currentAppInstallation.accessScopes (NOT tenants.scopes, which is stale)' },
        { key: 'conn.shopify.redirects', label: 'Archive redirect scopes', value: redirectValue, on: redirectOn, detail: redirectDetail, source: 'Admin API currentAppInstallation.accessScopes' },
        { key: 'conn.shopify.orderCancel', label: 'Cancel and refund permission', value: cancelValue, on: cancelOn, detail: cancelDetail, source: 'Admin API currentAppInstallation.accessScopes' },
        { key: 'conn.cj', label: 'CJ supplier key', value: cjCred ? 'Stored' : 'Not stored', on: !!cjCred, source: "supplier_credentials supplier='cj'" },
        { key: 'conn.resend', label: 'Resend API key', value: env.RESEND_API_KEY ? 'Present' : 'MISSING', on: !!env.RESEND_API_KEY, detail: 'worker secret; email cannot send without it', source: 'worker secret RESEND_API_KEY' },
        { key: 'conn.openrouter', label: 'LLM API key', value: env.OPENROUTER_API_KEY ? 'Present' : 'MISSING', on: !!env.OPENROUTER_API_KEY, detail: 'worker secret; drafting and curation need it', source: 'worker secret OPENROUTER_API_KEY' }
      ]
    },
    {
      title: 'Background jobs',
      states: [
        { key: 'job.daily', label: 'Nightly maintenance last completed', value: dailyStamp ?? 'never', on: dailyStamp ? null : false, source: `search_cache '${JOB_STAMP_DAILY}'` },
        { key: 'job.pipeline', label: 'Order pipeline last ran', value: pipelineStamp ?? 'never', on: pipelineStamp ? null : false, detail: 'runs every 15 minutes', source: `search_cache '${JOB_STAMP_PIPELINE}'` },
        { key: 'job.markets', label: 'Market exclusions last ran', value: marketsStamp.value, on: marketsStamp.on, detail: marketsStamp.detail, source: `search_cache '${JOB_STAMP_MARKETS}'` }
      ]
    }
  ];

  return { ok: true, checkedAt: new Date().toISOString(), groups };
}
