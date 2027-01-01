// Stage 0 apply route: the PUBLIC, unauthenticated affiliate self-serve
// signup surface. Deterministic gates only - no LLM, no judging spend (see
// docs/superpowers/specs/2026-07-12-affiliate-self-serve-marketplace-design.md,
// "Stage 0"). Ships DARK behind cfg.selfServe.enabled (default false).
//
// This module exports a testable CORE (`handleAffiliateApply`,
// `renderApplyForm`) that takes its dependencies as plain arguments (store,
// cfg, env, fetchImpl) rather than a Hono Context. src/index.ts wires a thin
// adapter on top via proxyCtx(). The core is what tests/affiliate-apply.test.ts
// drives directly for the `selfServe.enabled=true` scenarios - cfg.selfServe
// has no DB persistence yet (a later task owns that; see src/types.ts), so
// there is no way to reach an enabled state through the real
// proxyCtx -> store.getConfig() path today. Two HTTP-level tests
// (app.request + a signed proxy signature) cover what the real, currently-dark
// wiring can exercise: a bad signature, and the enabled=false refusal.

import type { Env, TenantConfig } from '../types';
import { DEFAULT_SELF_SERVE } from '../types';
import {
  TenantStore, AFFILIATE_STAGE_SUBMITTED, AFFILIATE_STAGE_OWNER_QUEUE, AFFILIATE_STAGE_VERIFIED,
  AFFILIATE_STAGE_JUDGING, AFFILIATE_STAGE_APPROVED_PENDING_ISSUE
} from '../tenant-store';
import { defaultFetch } from '../safe-fetch';
import { sendEmail } from '../email';
import { sanitizeOutbound } from '../inbox/draft';
import {
  PARTNERSHIP_FROM, PARTNERSHIP_ADDRESS, STANDARD_COMMISSION_PCT, TIER_MAX_PCT,
  TRIAL_PCT_OFF_DEFAULT, COMMISSION_COMPUTATION_SENTENCE, COMMISSION_TIMING_SENTENCE, COMMISSION_PAYOUT_SENTENCE, COMMISSION_TIERS_SENTENCE
} from '../inbox/partnership';
import { hmacHex } from '../retention';
import {
  validEmailSyntax, isDisposableDomain, isMainstreamEmailDomain, channelHostAllowed, channelKey, channelLookupHosts, normalizeChannelUrl,
  honeypotOk, signTimestamp, verifyTimestamp, validateFields, APPLY_FIELD_LIMITS, MIN_SUBMIT_MS, TIMESTAMP_MAX_AGE_MS,
  type ApplicationFieldsInput, type ApplyFieldKey
} from './gates';
import { LIQUID_STYLE, liquidHero } from './pages';

// --- Rate-limit + token-lifetime constants --------------------------------

const IP_DAILY_CAP = 5;
const DOMAIN_DAILY_CAP_DEFAULT = 8;
// Mainstream consumer providers (gmail.com etc.) share one domain across
// thousands of unrelated legitimate applicants - a much higher bucket so the
// domain counter can never DoS them (see gates.ts's isMainstreamEmailDomain).
const DOMAIN_DAILY_CAP_MAINSTREAM = 500;
// do not re-send a verify link more than once per 5 minutes. Exported so
// tests can compute a safely-past-cooldown offset without hardcoding a
// duplicate magic number.
export const RESEND_COOLDOWN_MS = 5 * 60 * 1000;
const VERIFY_TOKEN_TTL_MS = 48 * 60 * 60 * 1000; // 48h, per the design spec's Stage 1
const LOGIN_TOKEN_TTL_MS = 48 * 60 * 60 * 1000;
/** The verify link's lifetime as the applicant reads it, in the email and on
 *  the page after a submit: one value, so the two can never disagree. */
const VERIFY_LINK_HOURS = VERIFY_TOKEN_TTL_MS / (60 * 60 * 1000);
/** "Active Paw Partnerships", the display name every applicant email is sent under. */
const PARTNERSHIP_SENDER_NAME = PARTNERSHIP_FROM.replace(/\s*<[^>]*>\s*$/, '');

const NON_TERMINAL_RESEND_STAGES: ReadonlySet<string> = new Set([
  AFFILIATE_STAGE_SUBMITTED, AFFILIATE_STAGE_VERIFIED, AFFILIATE_STAGE_JUDGING, AFFILIATE_STAGE_APPROVED_PENDING_ISSUE
]);

// --- Uniform (no-enumeration) response -------------------------------------

export const GENERIC_APPLY_MESSAGE = 'Thanks - check your email for next steps.';
const GENERIC_OK: ApplyResult = { status: 200, body: { ok: true, message: GENERIC_APPLY_MESSAGE } };

// --- Types ------------------------------------------------------------------

/** Raw form fields as submitted by the HTML <form> (all strings; a plain HTML
 *  form POST has no booleans/numbers). Field names match the GET-rendered form. */
export interface ApplyFields {
  name?: string;
  email?: string;
  channel_url?: string;
  audience?: string;
  plan?: string;
  terms?: string;   // 'on' when the checkbox is checked, absent otherwise
  /** Honeypot - must stay empty. Named so no autofill or password manager
   *  recognises it (it was `website`, a field some fill from a contact card). */
  apaff_hp?: string;
  ts?: string;       // signed form-render timestamp (gates.ts signTimestamp)
  'cf-turnstile-response'?: string; // injected by the Turnstile widget
}

export interface ApplyDeps {
  store: TenantStore;
  cfg: TenantConfig;
  env: Env;
  fields: ApplyFields;
  ip: string; // client IP (cf-connecting-ip); '' if unavailable
  nowMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ApplyResult {
  status: number;
  /** `field` names the form field an error is about, so the page can mark and
   *  focus it; absent when nothing on the form can fix the error. */
  body: { ok: boolean; error?: string; message?: string; field?: ApplyFieldKey };
}

/** What an applicant is told when a field fails validateFields: the question
 *  in the form's own words and what it needs, true for too short and too long
 *  alike (it used to be "Please check the plan field.", naming an internal key
 *  no label shows). */
export function applyFieldError(field: ApplyFieldKey): string {
  const L = APPLY_FIELD_LIMITS;
  switch (field) {
    case 'name': return `Please enter your name (up to ${L.name.max} characters).`;
    case 'email': return `Please enter your email address (up to ${L.email.max} characters).`;
    case 'channel_url': return `Please enter your channel URL (up to ${L.channel_url.max} characters).`;
    case 'audience': return `Please tell us about your audience in ${L.audience.min} to ${L.audience.max} characters.`;
    case 'plan': return `Please tell us how you would promote Active Paw in ${L.plan.min} to ${L.plan.max} characters.`;
    case 'terms': return 'Please tick the box to agree to the Partner Program terms.';
  }
}

const fieldError = (field: ApplyFieldKey, error: string): ApplyResult => ({ status: 200, body: { ok: false, error, field } });

/** One wording for a malformed address, from the server and from the page's
 *  own check before submit. */
const EMAIL_FORMAT_ERROR = 'Please enter a valid email address.';
/** A link creators can type as it is (normalizeChannelUrl adds the https://). */
const CHANNEL_EXAMPLE = 'instagram.com/yourname';
/** One wording for a channel that is not a link (a handle, a bare word), from
 *  the server and from the page's own check before submit. */
export const CHANNEL_FORMAT_ERROR = `Please enter your channel URL, for example ${CHANNEL_EXAMPLE}.`;

// --- Small crypto/network helpers -------------------------------------------

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomTokenHex(): string {
  const bytes = new Uint8Array(32); // 256 bits, per the design spec's Stage 1
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface MxResult { exists: boolean; failOpen: boolean }

/** MX existence via DNS-over-HTTPS (cloudflare-dns.com). Any network/parse
 *  failure, or a malformed response, FAILS OPEN (exists:true, failOpen:true) -
 *  a DoH outage must never block a legitimate applicant; the flag records
 *  that the check did not actually run so it can be reviewed later. */
export async function mxExists(domain: string, fetchImpl: typeof fetch = defaultFetch): Promise<MxResult> {
  try {
    const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`;
    const resp = await fetchImpl(url, { headers: { Accept: 'application/dns-json' } });
    if (!resp.ok) return { exists: true, failOpen: true };
    const data = (await resp.json()) as { Status?: number; Answer?: { type: number }[] };
    if (typeof data.Status !== 'number') return { exists: true, failOpen: true };
    const mxAnswers = (data.Answer ?? []).filter((a) => a.type === 15); // DNS type 15 = MX
    return { exists: mxAnswers.length > 0, failOpen: false };
  } catch {
    return { exists: true, failOpen: true };
  }
}

/** Server-side Cloudflare Turnstile verification. Never throws - a network
 *  failure here reads as "not verified" (reject), the safe direction for a
 *  bot gate (unlike mxExists, which fails open by design). */
export async function verifyTurnstile(
  token: string, secret: string, ip: string, fetchImpl: typeof fetch = defaultFetch
): Promise<boolean> {
  if (!token) return false;
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set('remoteip', ip);
    const resp = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    if (!resp.ok) return false;
    const data = (await resp.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    return false;
  }
}

// --- Outbound email ----------------------------------------------------------

function escHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);
}

function buildVerifyEmail(name: string, url: string): { subject: string; html: string; text: string } {
  const greeting = name ? `Hi ${name},` : 'Hi there,';
  const subject = 'Verify your email to continue your Active Paw Partner application';
  const text = `${greeting}\n\nThanks for applying to the Active Paw Partner Program. Click the link below within ${VERIFY_LINK_HOURS} hours to verify your email and continue your application.\n\n${url}\n\nIf you did not request this, you can safely ignore this email.\n\n- Active Paw Partnerships`;
  const html = `<p>${escHtml(greeting)}</p><p>Thanks for applying to the Active Paw Partner Program. Click below within ${VERIFY_LINK_HOURS} hours to verify your email and continue your application.</p><p><a href="${url}">Verify your email</a></p><p>If you did not request this, you can safely ignore this email.</p><p>- Active Paw Partnerships</p>`;
  return { subject, html, text };
}

function buildLoginEmail(name: string, url: string): { subject: string; html: string; text: string } {
  const greeting = name ? `Hi ${name},` : 'Hi there,';
  const subject = 'Log in to your Active Paw Partner dashboard';
  const text = `${greeting}\n\nYou already have an Active Paw Partner account. Click the link below within 48 hours to log in to your dashboard.\n\n${url}\n\nIf you did not request this, you can safely ignore this email.\n\n- Active Paw Partnerships`;
  const html = `<p>${escHtml(greeting)}</p><p>You already have an Active Paw Partner account. Click below within 48 hours to log in to your dashboard.</p><p><a href="${url}">Log in</a></p><p>If you did not request this, you can safely ignore this email.</p><p>- Active Paw Partnerships</p>`;
  return { subject, html, text };
}

/** Every applicant-facing send bypasses the inbox pipeline, so this is the
 *  ONE call site: sanitizeOutbound on every field, From/Reply-To =
 *  PARTNERSHIP_FROM (so a reply routes into isPartnershipLane). */
async function sendApplicantEmail(
  env: Env, email: string, msg: { subject: string; html: string; text: string }, fetchImpl: typeof fetch
): Promise<void> {
  const result = await sendEmail(env.RESEND_API_KEY ?? '', {
    to: email,
    subject: sanitizeOutbound(msg.subject),
    html: sanitizeOutbound(msg.html),
    text: sanitizeOutbound(msg.text),
    from: PARTNERSHIP_FROM,
    replyTo: PARTNERSHIP_FROM
  }, fetchImpl);
  if (!result.ok) console.warn(`[affiliate-apply] outbound email failed: ${result.error}`);
}

async function issueVerifyLink(
  store: TenantStore, env: Env, applicationId: string, name: string, email: string, fetchImpl: typeof fetch, nowMs: number
): Promise<void> {
  const raw = randomTokenHex();
  const tokenHash = await sha256Hex(raw);
  await store.insertToken({ tokenHash, kind: 'verify', subjectId: applicationId, expiresAt: new Date(nowMs + VERIFY_TOKEN_TTL_MS).toISOString() });
  const url = `${env.SHOPIFY_APP_URL}/affiliate/verify?token=${raw}`;
  await sendApplicantEmail(env, email, buildVerifyEmail(name, url), fetchImpl);
}

/** Exported so src/affiliate/portal.ts's `POST /affiliate/portal/login` (Task 5)
 *  can issue the exact same 'login' token + magic-link email as the
 *  "existing live partner tries to re-apply" branch above - one token
 *  lifetime, one email template, one URL shape
 *  (`${SHOPIFY_APP_URL}/affiliate/portal?token=...`), never duplicated. */
export async function issueLoginLink(
  store: TenantStore, env: Env, partnerId: string, name: string, email: string, fetchImpl: typeof fetch, nowMs: number
): Promise<void> {
  const raw = randomTokenHex();
  const tokenHash = await sha256Hex(raw);
  await store.insertToken({ tokenHash, kind: 'login', subjectId: partnerId, expiresAt: new Date(nowMs + LOGIN_TOKEN_TTL_MS).toISOString() });
  const url = `${env.SHOPIFY_APP_URL}/affiliate/portal?token=${raw}`;
  await sendApplicantEmail(env, email, buildLoginEmail(name, url), fetchImpl);
}

// --- The core handler ---------------------------------------------------------

/**
 * Stage 0: validate, gate, dedupe, rate-limit, then admit a new application.
 * Gate order: Turnstile -> honeypot/timestamp -> field validation -> email
 * gates -> channel FORMAT gate -> former-partner -> dedupe by email
 * (uniform response) -> channel-REGISTERED DB check (new applicant only) ->
 * rate-limit (uniform response) -> insert + issue verify token + send one
 * email. The channel-registered DB check runs AFTER the email-keyed dedupe
 * decision, not alongside the other channel gates: the channel lookup
 * matches a submitter's OWN prior application/partner row too (see
 * tenant-store.ts channelUrlsContaining), so a real applicant retrying with
 * the same email AND the same channel_url must be identified by email FIRST
 * or the mid-application/live-partner branches below are unreachable, always
 * shadowed by a "channel already linked" rejection against themselves. Every
 * branch that depends on whether this email has any account/application
 * history returns the exact same `GENERIC_OK` body (live partner,
 * mid-application, new applicant, former partner, and over-rate-limit) so
 * the endpoint is never an enumeration oracle - only the emailed content
 * differs.
 */
export async function handleAffiliateApply(deps: ApplyDeps): Promise<ApplyResult> {
  const { store, cfg, env } = deps;
  const nowMs = deps.nowMs ?? Date.now();
  const fetchImpl = deps.fetchImpl ?? defaultFetch;
  const fields = deps.fields ?? {};
  const sc = cfg.selfServe ?? DEFAULT_SELF_SERVE;

  // Everything ships dark behind cfg.selfServe.enabled.
  if (!sc.enabled) {
    return { status: 200, body: { ok: false, error: 'Applications are not currently open.' } };
  }

  // 1. Turnstile - MANDATORY once enabled. A missing secret hard-fails (never
  //    silently skips the bot gate); this is an owner-alert-worthy misconfig.
  if (!env.TURNSTILE_SECRET) {
    console.error(
      `[affiliate-apply] TURNSTILE_SECRET is unset while selfServe.enabled=true for ${store.shop} - ` +
      `hard-failing the apply route (owner action required to restore self-serve signups)`
    );
    return { status: 200, body: { ok: false, error: 'Applications are temporarily unavailable. Please try again later.' } };
  }
  const turnstileOk = await verifyTurnstile(fields['cf-turnstile-response'] ?? '', env.TURNSTILE_SECRET, deps.ip, fetchImpl);
  if (!turnstileOk) {
    return { status: 200, body: { ok: false, error: 'We could not verify you are human. Please try again.' } };
  }

  // 2. Honeypot + signed min-time-to-submit. Both failure modes are SILENT -
  //    the bot sees the exact same body a real success would return. Each is
  //    logged with its reason and nothing personal: if autofill or a page
  //    left open too long ever drops a real applicant, it shows up in Workers
  //    Logs instead of nowhere (theme agent audit, 2026-11-20).
  const formRenderedAtMs = await verifyTimestamp(fields.ts ?? '', env.SHOPIFY_API_SECRET, nowMs);
  if (formRenderedAtMs === null || !honeypotOk({ honeypot: fields.apaff_hp, formRenderedAtMs }, nowMs)) {
    const why = formRenderedAtMs === null
      ? 'form timestamp missing, tampered or over its lifetime'
      : (fields.apaff_hp ?? '').trim() ? 'hidden field filled' : `too fast (under ${MIN_SUBMIT_MS}ms)`;
    console.warn(`[affiliate-apply] silent reject: ${why}`);
    return GENERIC_OK;
  }

  // 3. Field validation (required + length caps).
  const termsAccepted = fields.terms === 'on' || fields.terms === 'true' || fields.terms === '1';
  const fieldsIn: ApplicationFieldsInput = {
    name: fields.name, email: fields.email, channelUrl: fields.channel_url,
    audience: fields.audience, plan: fields.plan, termsAccepted
  };
  const fv = validateFields(fieldsIn);
  if (!fv.ok) return fieldError(fv.reason, applyFieldError(fv.reason));

  const name = fields.name!.trim();
  const email = fields.email!.trim().toLowerCase();
  // What creators type ("instagram.com/name") gets its https:// here.
  const channelInput = normalizeChannelUrl(fields.channel_url!);

  // 4. Email gates: syntax, disposable-domain blocklist, MX (fail-open).
  if (!validEmailSyntax(email)) return fieldError('email', EMAIL_FORMAT_ERROR);
  const emailDomain = email.split('@')[1] ?? '';
  if (isDisposableDomain(emailDomain)) return fieldError('email', 'Please use a permanent email address.');
  const mx = await mxExists(emailDomain, fetchImpl);
  if (!mx.exists && !mx.failOpen) return fieldError('email', EMAIL_FORMAT_ERROR);
  const dohFailOpen = mx.failOpen;

  // 5. Channel URL FORMAT gate only: http(s)+parseable, not coupon/deal/
  //    cashback, not an activepaw domain. The DB "already registered to
  //    someone else" check is deliberately NOT run here - see step 8.
  const ch = channelHostAllowed(channelInput);
  if (ch.reason === 'platform_root') {
    return fieldError('channel_url', `Please enter the link to your own channel or profile, for example ${CHANNEL_EXAMPLE}.`);
  }
  const channel = channelKey(channelInput);
  if (!ch.ok || !ch.host || !channel) return fieldError('channel_url', CHANNEL_FORMAT_ERROR);
  // Stored parsed (lower-case host, punycode, escapes resolved by the URL
  // parser), so a later lookup's host prefilter always finds it.
  const channelUrlRaw = new URL(channelInput).href;

  // Minor fix (2026-07-13 final review): keyed HMAC, not a bare SHA-256 - a
  // raw hash of an IP is brute-forceable offline (the whole IPv4 space is
  // ~4 billion guesses) back to the plaintext address; keying with the
  // worker's own Shopify app secret makes that infeasible without it.
  const ipHash = deps.ip ? await hmacHex(deps.ip, env.SHOPIFY_API_SECRET) : null;
  const answersJson = JSON.stringify({ audience: fields.audience!.trim(), plan: fields.plan!.trim() });
  const flagsJson = JSON.stringify(dohFailOpen ? { doh_failopen: true } : {});

  // 6. Former-partner gate: NEVER auto-approve later - route straight to
  //    owner_queue regardless of anything else. Uniform response. Skips a
  //    second owner_queue insert if one is already pending for this email
  //    (a repeat submission from a former partner shouldn't flood the queue).
  const poolState = await store.partnerPoolState(email);
  if (poolState === 'former') {
    const pendingQueue = await store.applicationByEmail(email);
    if (!pendingQueue || pendingQueue.stage !== AFFILIATE_STAGE_OWNER_QUEUE) {
      await store.insertApplication({ email, name, channelUrl: channelUrlRaw, answersJson, stage: AFFILIATE_STAGE_OWNER_QUEUE, flagsJson, ipHash });
    }
    return GENERIC_OK;
  }

  // 7. Dedupe: live partner / mid-application / new applicant. This MUST run
  //    before any channel-registered lookup (step 8) - a real applicant's
  //    retry submits the SAME email AND the SAME channel_url, and
  //    the channel lookup matches their own prior application/partner
  //    row, so deciding identity by email FIRST is the only way the
  //    mid-application resend path (and the live-partner login path) is ever
  //    reachable rather than dead code shadowed by "channel already linked".
  //    The first two branches short-circuit here with the SAME uniform
  //    response; only the emailed content differs (login link vs resend vs
  //    new-application verify link).
  if (poolState === 'live') {
    const partnerId = await store.partnerIdByEmail(email);
    if (partnerId) await issueLoginLink(store, env, partnerId, name, email, fetchImpl, nowMs);
    return GENERIC_OK;
  }

  const existing = await store.applicationByEmail(email);
  if (existing) {
    if (existing.stage === AFFILIATE_STAGE_OWNER_QUEUE) {
      return GENERIC_OK; // already pending mandatory human review - no new token, no new email
    }
    if (NON_TERMINAL_RESEND_STAGES.has(existing.stage)) {
      const lastUpdateMs = Date.parse(existing.updated_at);
      if (!Number.isFinite(lastUpdateMs) || nowMs - lastUpdateMs >= RESEND_COOLDOWN_MS) {
        await issueVerifyLink(store, env, existing.id, name, email, fetchImpl, nowMs);
      }
      return GENERIC_OK;
    }
    // Terminal (approved/declined/deflected) - fall through and treat this as
    // a brand new application (their circumstances may have changed).
  }

  // 8. Channel-registered DB check - ONLY reached for a genuinely new
  //    applicant (no former/live/in-flight record under their own email), so
  //    a hit here means the channel belongs to SOMEONE ELSE. This branch is
  //    also reached via the terminal-stage fallthrough (step 7's "approved/
  //    declined/deflected -> treat as new" comment) - excludeEmail=email
  //    keeps that path from matching the submitter's OWN prior terminal row
  //    (which would otherwise leak a distinguishable "already linked" body,
  //    an enumeration oracle - see tenant-store.ts's channelUrlsContaining doc).
  //    Same channel = same channelKey: the account on a shared platform, the
  //    host elsewhere, never a substring of either.
  //    The prefilter is the platform's hosts, never the account, so it can
  //    never be narrower than the key comparison.
  const candidates = (await Promise.all(channelLookupHosts(channel).map((h) => store.channelUrlsContaining(h, email)))).flat();
  if (candidates.some((u) => channelKey(u) === channel)) {
    return fieldError('channel_url', 'This channel is already linked to another application.');
  }

  // 9. Rate limits (new-applicant path only - the expensive, abusable action).
  //    Mainstream providers get a much higher domain bucket (gates.ts).
  const sinceIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  if (ipHash) {
    const ipCount = await store.countApplicationsToday(sinceIso, { ipHash });
    if (ipCount >= IP_DAILY_CAP) return GENERIC_OK;
  }
  const domainCap = isMainstreamEmailDomain(emailDomain) ? DOMAIN_DAILY_CAP_MAINSTREAM : DOMAIN_DAILY_CAP_DEFAULT;
  const domainCount = await store.countApplicationsToday(sinceIso, { emailDomain });
  if (domainCount >= domainCap) return GENERIC_OK;

  // 10. New applicant: insert (stage submitted), issue a verify token, send one email.
  const applicationId = await store.insertApplication({
    email, name, channelUrl: channelUrlRaw, answersJson, stage: AFFILIATE_STAGE_SUBMITTED, flagsJson, ipHash
  });
  await issueVerifyLink(store, env, applicationId, name, email, fetchImpl, nowMs);
  return GENERIC_OK;
}

// --- GET: the worker-rendered apply form -------------------------------------

/** Worker-rendered HTML string (no build step, no framework) - the Turnstile
 *  widget, honeypot field, and signed timestamp all live here. Always 200 -
 *  Shopify's App Proxy replaces any non-2xx response with a generic error page. */
export interface RenderApplyOpts {
  /** Render the real form even while selfServe.enabled is false, so the owner
   *  can review the page before launch (`?preview=1` on the GET route).
   *  GET-only and harmless by construction: the POST route stays strictly
   *  gated on cfg.selfServe.enabled, so a previewed form cannot submit. */
  preview?: boolean;
}

const APPLY_DONE_TITLE = 'Check your email to finish applying';
/** The tab's name for the open form (the theme names app pages after the shop). */
const APPLY_PAGE_TITLE = 'Apply to the Partner Program - Active Paw';

/** What to do after a submit, shown twice: in the success dialog and in the
 *  note left where the form was (theme agent, 2026-11-20, owner's request).
 *  The POST answers every case with the same {ok:true} so it is never an
 *  enumeration oracle, which means the page cannot know which email, if any,
 *  went out: a new applicant gets a verify link, a live partner a login link
 *  (also 48h), an owner-queue, former-partner or rate-limited one nothing.
 *  So the copy gives instructions and never says "we've sent", and the sales@
 *  line covers every case where nothing arrives. (Applying again with a
 *  corrected address is NOT offered: the first application already holds the
 *  channel, so step 8 would answer "already linked".) Static HTML only; the
 *  script fills the .apaff-done-email span with the typed address, as text. */
function applyDoneMessageHtml(): string {
  const addr = escHtml(PARTNERSHIP_ADDRESS);
  return `<p>Look for an email to <span class="apaff-done-email"></span> from ${escHtml(PARTNERSHIP_SENDER_NAME)} (${addr}).</p>
<p>Click the link in it within ${VERIFY_LINK_HOURS} hours. We can't review your application until you do.</p>
<p>Can't find it? Check your spam or junk folder. It can take a few minutes to arrive.</p>
<p>If nothing arrives, or the address above is wrong, email <a href="mailto:${addr}">${addr}</a>.</p>`;
}

/** BODY FRAGMENT (no doctype/head/body): served as `application/liquid` so
 *  Shopify renders it inside the live theme layout - see pages.ts's module
 *  doc for the brand/Liquid-safety contract. */
export async function renderApplyForm(cfg: TenantConfig, env: Env, nowMs: number = Date.now(), opts: RenderApplyOpts = {}): Promise<string> {
  const sc = cfg.selfServe ?? DEFAULT_SELF_SERVE;
  if (!sc.enabled && !opts.preview) {
    return `${LIQUID_STYLE}
<div class="apaff">
${liquidHero('Active Paw Partner Program', 'Applications open soon', 'Applications are not currently open. Please check back soon.')}
</div>`;
  }
  const tsToken = await signTimestamp(nowMs, env.SHOPIFY_API_SECRET);
  const siteKey = env.TURNSTILE_SITE_KEY ?? '';
  const L = APPLY_FIELD_LIMITS;
  const addr = escHtml(PARTNERSHIP_ADDRESS);
  const previewBanner = !sc.enabled && opts.preview
    ? `<p class="apaff-preview">Preview - applications are not open to the public yet; submitting is disabled.</p>\n`
    : '';
  // Each field carries the server's own message (applyFieldError) for the
  // page's check before submit, so the two can never word it differently,
  // and has an empty slot after it where that message, or the server's, is
  // shown (theme agent audit 2026-11-20: errors only coloured the border).
  const errorOf = (k: ApplyFieldKey) => `data-error="${escHtml(applyFieldError(k))}"`;
  const slot = (id: string) => `<p class="apaff-field-error" id="${id}-error" hidden></p>`;
  // Fix 5 (2026-07-13 final review): the POST route's contract is (and stays)
  // c.json({ok,...}) - required by the App Proxy / any future non-browser
  // caller - but a plain <form method="post"> with no JS navigated a real
  // applicant's browser straight to that raw JSON after submitting. This
  // inline script intercepts the submit instead. Without JS the form cannot
  // work at all (no Turnstile widget, so no token, and step 1 refuses), so
  // the <noscript> says so and hides the form.
  // Plain string concatenation, no backticks/${} inside the emitted script -
  // this whole function body is itself a TS template literal (see
  // docs/superpowers's console-page-template-literal-gotcha note / this
  // repo's own src/console/page.ts convention).
  return `${LIQUID_STYLE}
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<div class="apaff">
${previewBanner}${liquidHero(
    '',
    'Join the Active Paw Partner Program',
    'Recommend pet products you love and earn commission on every tracked order from your audience.',
    `<ul class="apaff-chips">
    <li>Earn ${escHtml(String(STANDARD_COMMISSION_PCT))}%, rising to ${escHtml(String(TIER_MAX_PCT))}% for performers</li>
    <li>${escHtml(String(TRIAL_PCT_OFF_DEFAULT))}% off for your audience</li>
    <li>Open to creators of any size</li>
  </ul>
  <p class="apaff-hero-cta"><a class="button button-primary" href="#apply">Apply now</a></p>`
  )}
<div class="apaff-layout">
<section class="apaff-card apaff-apply" id="apply" aria-labelledby="apaff-apply-title">
<h2 id="apaff-apply-title">Apply now</h2>
<p class="apaff-req">All fields are required.</p>
<noscript><style>#applyForm { display: none; }</style><p class="apaff-noscript">JavaScript is needed to apply, because the security check uses it. Please turn it on and reload this page.</p></noscript>
<div id="applyResult" class="apaff-result" role="status" aria-live="polite"></div>
<p id="apaff-error-summary" class="apaff-result error" hidden></p>
<div id="apaff-done-note" class="apaff-done-note" tabindex="-1" hidden>
<h3>${APPLY_DONE_TITLE}</h3>
${applyDoneMessageHtml()}
</div>
<form method="post" id="applyForm" class="apaff-form">
  <div class="apaff-field"><label for="apaff-name">Your name</label><input id="apaff-name" type="text" name="name" maxlength="${L.name.max}" required autocomplete="name" ${errorOf('name')}>${slot('apaff-name')}</div>
  <div class="apaff-field"><label for="apaff-email">Email address</label><input id="apaff-email" type="email" name="email" maxlength="${L.email.max}" required autocomplete="email" spellcheck="false" autocapitalize="off" ${errorOf('email')} data-error-format="${escHtml(EMAIL_FORMAT_ERROR)}">${slot('apaff-email')}</div>
  <div class="apaff-field"><label for="apaff-channel">Channel URL (blog, YouTube, Instagram, etc.)</label><p class="apaff-hint" id="apaff-channel-hint">For example ${CHANNEL_EXAMPLE}, your YouTube channel or your blog's address.</p><input id="apaff-channel" type="text" inputmode="url" name="channel_url" maxlength="${L.channel_url.max}" required autocomplete="url" spellcheck="false" autocapitalize="off" aria-describedby="apaff-channel-hint" ${errorOf('channel_url')} data-error-format="${escHtml(CHANNEL_FORMAT_ERROR)}">${slot('apaff-channel')}</div>
  <div class="apaff-field"><label for="apaff-audience">Tell us about your audience</label><p class="apaff-hint" id="apaff-audience-hint">At least ${L.audience.min} characters.</p><textarea id="apaff-audience" name="audience" minlength="${L.audience.min}" maxlength="${L.audience.max}" required aria-describedby="apaff-audience-hint" ${errorOf('audience')}></textarea>${slot('apaff-audience')}</div>
  <div class="apaff-field"><label for="apaff-plan">How would you promote Active Paw?</label><p class="apaff-hint" id="apaff-plan-hint">At least ${L.plan.min} characters.</p><textarea id="apaff-plan" name="plan" minlength="${L.plan.min}" maxlength="${L.plan.max}" required aria-describedby="apaff-plan-hint" ${errorOf('plan')}></textarea>${slot('apaff-plan')}</div>
  <div class="apaff-field"><label class="apaff-agree"><input type="checkbox" id="apaff-terms" name="terms" required ${errorOf('terms')}> <span>I agree to the <a href="/apps/pawscout/affiliate/terms" target="_blank" rel="noopener">Active Paw Partner Program terms<span class="apaff-sr-only"> (opens in a new tab)</span></a>.</span></label>${slot('apaff-terms')}</div>
  <div style="position:absolute;left:-9999px" aria-hidden="true">
    <label>Leave this field blank<input type="text" name="apaff_hp" tabindex="-1" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore data-form-type="other"></label>
  </div>
  <input type="hidden" name="ts" value="${escHtml(tsToken)}">
  <div class="cf-turnstile" id="apaff-turnstile" data-sitekey="${escHtml(siteKey)}"></div>
  <p><button type="submit" class="button button-primary">Apply</button></p>
</form>
</section>
<section class="apaff-how" aria-labelledby="apaff-how-title">
<h2 id="apaff-how-title">How it works</h2>
<ol class="apaff-steps">
  <li><h3>Apply in two minutes</h3><p>Tell us about your channel and how you would promote Active Paw.</p></li>
  <li><h3>Verify your email</h3><p>Click the link in the email we send you. We then check your channel and answers, and our team reviews some applications too. Either way, we email you the outcome.</p></li>
  <li><h3>Get your code</h3><p>Approved partners receive a discount code for their audience and a live results dashboard.</p></li>
</ol>
</section>
</div>
<p class="apaff-foot">Questions? Email <a href="mailto:${addr}">${addr}</a>.</p>
<dialog id="apaff-done" class="apaff-dialog" aria-labelledby="apaff-done-title" aria-describedby="apaff-done-msg">
<h2 id="apaff-done-title" tabindex="-1">${APPLY_DONE_TITLE}</h2>
<div id="apaff-done-msg">
${applyDoneMessageHtml()}
</div>
<p class="apaff-dialog-actions"><button type="button" class="apaff-dialog-close">Got it</button></p>
</dialog>
</div>
<script>
(function(){
  var form = document.getElementById('applyForm');
  var result = document.getElementById('applyResult');
  var summary = document.getElementById('apaff-error-summary');
  if (!form || !result) { return; }
  // The theme names every app page after the shop; this one says what it is.
  document.title = '${APPLY_PAGE_TITLE}';
  // The page checks the fields itself, in the server's words, so the
  // browser's own bubbles never show.
  form.setAttribute('novalidate', '');
  // The form's signed timestamp is good for a fixed time, and past it the
  // server drops the submit silently behind a success, so a page left open
  // that long asks for a reload instead (10 minutes early).
  var LOADED_AT = Date.now();
  var STALE_AFTER_MS = ${TIMESTAMP_MAX_AGE_MS - 10 * 60 * 1000};
  // Every field the server can name in body.field, by element id.
  var FIELD_IDS = { name: 'apaff-name', email: 'apaff-email', channel_url: 'apaff-channel', audience: 'apaff-audience', plan: 'apaff-plan', terms: 'apaff-terms' };
  var busy = false;
  // An error that is not about one field: the live region announces it.
  function show(text) {
    result.textContent = text;
    result.className = 'apaff-result error';
  }
  function slotOf(el) {
    return document.getElementById(el.id + '-error');
  }
  function clearInvalid() {
    result.textContent = '';
    result.className = 'apaff-result';
    if (summary) { summary.textContent = ''; summary.hidden = true; }
    Object.keys(FIELD_IDS).forEach(function(key){
      var el = document.getElementById(FIELD_IDS[key]);
      if (!el) { return; }
      el.removeAttribute('aria-invalid');
      var s = slotOf(el);
      if (s) { s.textContent = ''; s.hidden = true; }
      var ids = (el.getAttribute('aria-describedby') || '').split(' ').filter(function(id){ return id && id !== el.id + '-error'; });
      if (ids.length) { el.setAttribute('aria-describedby', ids.join(' ')); } else { el.removeAttribute('aria-describedby'); }
    });
  }
  // A field error shows under its field and, as plain text, at the top. It
  // is read out once: focus moves to the first field, which its own error
  // describes, and the live region stays quiet.
  function markInvalid(errors) {
    var first = null;
    var marked = 0;
    errors.forEach(function(e){
      if (!e.key || !Object.prototype.hasOwnProperty.call(FIELD_IDS, e.key)) { return; }
      var el = document.getElementById(FIELD_IDS[e.key]);
      if (!el) { return; }
      el.setAttribute('aria-invalid', 'true');
      var s = slotOf(el);
      if (s) {
        s.textContent = e.message;
        s.hidden = false;
        var described = el.getAttribute('aria-describedby');
        el.setAttribute('aria-describedby', described ? described + ' ' + s.id : s.id);
      }
      marked += 1;
      if (!first) { first = el; }
    });
    if (!first) { return false; }
    if (summary) {
      summary.textContent = marked === 1 ? errors[0].message : 'Please fix the ' + marked + ' fields marked below.';
      summary.hidden = false;
    }
    first.focus();
    return true;
  }
  // The server's channel shape (normalizeChannelUrl, then channelHostAllowed's
  // link, login and dotted-host tests), so a handle such as "@name" is refused
  // here, not after a human check. Never stricter than the server: the coupon,
  // own-domain and platform-account tests stay server-side. (Backslashes are
  // doubled: this script is a TypeScript template literal.)
  function channelShapeOk(raw) {
    var s = String(raw || '').trim();
    if (/^[a-z0-9-]+(?:\\.[a-z0-9-]+)+(?::\\d+)?(?:[/?#]\\S*)?$/i.test(s)) { s = 'https://' + s; }
    else if (s.indexOf('//') === 0) { s = 'https:' + s; }
    var u;
    try { u = new URL(s); } catch (e) { return false; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') { return false; }
    var host = u.hostname.toLowerCase().replace(/\\.+$/, '');
    var authority = s.replace(/^[a-z][a-z0-9+.-]*:\\/\\//i, '').split(/[/?#]/)[0] || '';
    if (u.username || u.password || authority.indexOf('@') > -1) { return false; }
    return host.indexOf('.') > -1;
  }
  // The server's rules (validateFields, then the address's shape), checked
  // before anything is sent, so a missing answer never spends a human check.
  function checkFields() {
    var errors = [];
    Object.keys(FIELD_IDS).forEach(function(key){
      var el = document.getElementById(FIELD_IDS[key]);
      if (!el) { return; }
      var bad = '';
      if (el.type === 'checkbox') {
        if (!el.checked) { bad = el.getAttribute('data-error'); }
      } else {
        var n = el.value.trim().length;
        var min = Number(el.getAttribute('minlength') || 1);
        var max = Number(el.getAttribute('maxlength') || 100000);
        if (n < min || n > max) { bad = el.getAttribute('data-error'); }
        else if (el.type === 'email' && el.validity && el.validity.typeMismatch) { bad = el.getAttribute('data-error-format'); }
        else if (key === 'channel_url' && !channelShapeOk(el.value)) { bad = el.getAttribute('data-error-format'); }
      }
      if (bad) { errors.push({ key: key, message: bad }); }
    });
    return errors;
  }
  // A human-check token is single use and the server spends it first, so every
  // failed submit gets a fresh one, and an empty one is never posted.
  function humanToken() {
    var input = form.querySelector('input[name="cf-turnstile-response"]');
    return input ? input.value : '';
  }
  function resetHumanCheck() {
    try { if (window.turnstile) { window.turnstile.reset('#apaff-turnstile'); } } catch (e) { }
  }
  // Success: the next steps in a modal dialog, and the same text in a note
  // where the form was, which takes focus once the dialog closes (Got it or
  // Escape both arrive as the close event). Nothing closes it on a timer. The
  // live region stays empty so it is not announced over the dialog.
  var done = document.getElementById('apaff-done');
  var note = document.getElementById('apaff-done-note');
  function focusNote() {
    if (note) { note.focus(); }
  }
  if (done) {
    done.addEventListener('close', focusNote);
    var gotIt = done.querySelector('.apaff-dialog-close');
    if (gotIt) { gotIt.addEventListener('click', function(){ done.close(); }); }
  }
  function showDone() {
    var emailInput = form.querySelector('input[name="email"]');
    var typed = emailInput ? emailInput.value.trim() : '';
    // The applicant's own input: only ever set as text.
    Array.prototype.forEach.call(document.querySelectorAll('.apaff-done-email'), function(el){ el.textContent = typed; });
    form.style.display = 'none';
    result.textContent = '';
    result.className = 'apaff-result';
    if (note) { note.hidden = false; }
    if (done && typeof done.showModal === 'function') {
      try {
        done.showModal();
        var title = document.getElementById('apaff-done-title');
        if (title) { title.focus(); }
        return;
      } catch (e) { }
    }
    focusNote();
  }
  form.addEventListener('submit', function(evt){
    evt.preventDefault();
    if (busy) { return; }
    clearInvalid();
    if (Date.now() - LOADED_AT > STALE_AFTER_MS) {
      show('This page has been open too long to send. Please copy your answers, reload this page and apply again.');
      return;
    }
    if (markInvalid(checkFields())) { return; }
    if (!humanToken()) {
      show('Please wait for the security check above the Apply button to finish, then press Apply again.');
      return;
    }
    busy = true;
    var fd = new FormData(form);
    fetch(window.location.href, { method: 'POST', body: fd }).then(function(r){
      return r.json();
    }).then(function(body){
      busy = false;
      if (body && body.ok) { showDone(); return; }
      resetHumanCheck();
      if (body && body.field && markInvalid([{ key: body.field, message: body.error || '' }])) { return; }
      show((body && body.error) || 'Something went wrong. Please try again.');
    }).catch(function(){
      busy = false;
      show('Something went wrong. Please try again.');
      resetHumanCheck();
    });
  });
})();
</script>`;
}

/** Terms page linked from the apply form's checkbox
 *  (`/apps/pawscout/affiliate/terms`, App Proxy). BODY FRAGMENT served as
 *  `application/liquid` - see pages.ts. Every figure here is a real code
 *  constant (STANDARD_COMMISSION_PCT/TIER_REVIEW_ORDERS/TIER_MAX_PCT/
 *  TRIAL_PCT_OFF_DEFAULT from ../inbox/partnership, the SAME values the
 *  earned-tier reminder in a live approval email quotes) or a read of the
 *  applicant-facing config (`starterUsageLimit`) - never an invented number.
 *  Not gated on cfg.selfServe.enabled: showing the terms is harmless
 *  pre-launch and the owner needs to review this exact page before flipping
 *  the funnel on. */
export function renderTermsPage(cfg: TenantConfig): string {
  const sc = cfg.selfServe ?? DEFAULT_SELF_SERVE;
  return `${LIQUID_STYLE}
<div class="apaff">
${liquidHero('Active Paw', 'Partner Program Terms', 'Plain-language terms with real numbers - the same ones our system enforces automatically. By applying, you agree to them.')}
<section class="apaff-card">
<h2>How commission works</h2>
<p>Once approved, you get a unique discount code. When a customer enters it at checkout, we track the order against your account. ${escHtml(COMMISSION_COMPUTATION_SENTENCE)}</p>
</section>
<section class="apaff-card">
<h2>Your starter code</h2>
<p>Your first code gives customers ${escHtml(String(TRIAL_PCT_OFF_DEFAULT))}% off and can be used up to ${escHtml(String(sc.starterUsageLimit))} times.</p>
</section>
<section class="apaff-card">
<h2>Growing your rate</h2>
<p>${escHtml(COMMISSION_TIERS_SENTENCE)}</p>
</section>
<section class="apaff-card">
<h2>Orders you place yourself</h2>
<p>An order placed using your own name, email, or address earns no commission, even if it uses your code.</p>
</section>
<section class="apaff-card">
<h2>Who can't apply</h2>
<p>Coupon, deal, and cashback-aggregator sites are not eligible for the program.</p>
</section>
<section class="apaff-card">
<h2>Ending the partnership</h2>
<p>Active Paw may deactivate a partner code at any time, for any reason, including suspected misuse.</p>
</section>
<section class="apaff-card">
<h2>Getting paid</h2>
<p>${escHtml(COMMISSION_TIMING_SENTENCE)} ${escHtml(COMMISSION_PAYOUT_SENTENCE)} Once you are approved, reply to your approval email with your PayPal address.</p>
<p>You can see what has cleared and what is still maturing any time in your partner dashboard. Questions about a payment? Email ${escHtml(PARTNERSHIP_ADDRESS)} or reply to any partner email.</p>
</section>
<section class="apaff-card">
<h2>Your data</h2>
<p>We use your application and order data only to run the program. You can ask us to delete your account data at any time by emailing ${escHtml(PARTNERSHIP_ADDRESS)}.</p>
</section>
<section class="apaff-card">
<h2>Changes</h2>
<p>We may update these terms from time to time. Continuing to use your partner code after a change means you accept the update.</p>
</section>
<section class="apaff-card apaff-cta">
<h2>Ready to join?</h2>
<p class="apaff-lede">The application takes about two minutes.</p>
<p><a class="button button-primary" href="/apps/pawscout/affiliate/apply">Apply now</a></p>
</section>
<p class="apaff-foot">Questions? Email ${escHtml(PARTNERSHIP_ADDRESS)}.</p>
</div>`;
}
