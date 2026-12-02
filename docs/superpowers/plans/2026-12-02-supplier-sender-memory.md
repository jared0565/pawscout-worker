# Supplier replies remember the sender: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a supplier reply never re-asks what that address already told us on
any thread. Replies get shorter after the first, become one final close, then
go quiet.

**Architecture:** the supplier agent's grounding gains the register facts and
N, the number of replies we have sent to the address on any thread. From those
it picks a touch: `first`, `follow_up` or `final_close`. The drafter enforces
the touch (word caps, the unowed-question removal), and the sweep keys the
final close and goes quiet once a close has been sent.

**Tech stack:** TypeScript on Cloudflare Workers, D1, vitest with
`@cloudflare/vitest-pool-workers`.

**Spec:** `docs/superpowers/specs/2026-12-02-supplier-sender-memory-design.md`

## Global constraints

- No em or en dashes in any code, test or customer text (memory `no-em-dash`).
- Only `src/tenant-store.ts` may call `.prepare(`/`.batch(` (`tests/guard.test.ts`).
- Decline wording is "not this time" or "at the moment", never a permanent no.
- Auto-send stays off and nothing here sends a reply.
- Supplier lane only (`agent.category === 'supplier'`). Customer lanes are untouched.
- Word caps: `follow_up` 60, `final_close` 40. N counts SENT outbound only.

## Review focus

1. **A supplier who asks a real question after two replies** (`openAsks` not
   empty) gets a short answer, NOT the close. Pinned in Task 1 (`supplierTouch`).
2. **A register read that fails** degrades to `first`, with no facts claimed
   and never a thrown draft. Pinned in Task 1.
3. **An owner who edits the close before sending.** Quiet keys on
   `meta.template`, not on the text. Pinned in Task 3 (store test, edited body).
4. **A first message on a new thread from a sender we have closed** gets no
   draft (cross-thread quiet), and Draft anyway (`force`) still drafts.
   Pinned in Task 3.
5. **The model asks "your website" while the register holds it.** The
   question is removed, and the rest of the reply is kept word for word.
   Pinned in Task 2.

Found while planning: design step 4 (partnership lane) needs no code. The
sweep already re-routes a reader-identified supplier from the partnership,
affiliate and other lanes to the supplier lane (`src/inbox/sweep.ts:388-401`,
`SUPPLIER_REROUTE_FROM`). The design doc gets a note saying so (Task 4).

---

### Task 1: Touch and on-file facts in the supplier grounding

**Files:**
- Modify: `src/inbox/agents/types.ts` (`AgentContext`)
- Modify: `src/inbox/agents/supplier.ts`
- Modify: `src/inbox/sweep.ts:488-491` (the `ctx` literal)
- Test: `tests/agents/supplier-agent.test.ts`

**Interfaces:**
- Produces:
  - `export type SupplierTouch = 'first' | 'follow_up' | 'final_close'`
  - `export function supplierTouch(sentCount: number, openAsks: readonly string[] | null | undefined): SupplierTouch`
    returns `first` when sentCount is 0; `final_close` when sentCount is 2 or
    more AND `openAsks` is an empty array; otherwise `follow_up`. A
    null/undefined `openAsks` counts as unknown, so it gives `follow_up`,
    never the close.
  - `export function supplierOnFileText(row: SupplierRow | null, sentCount: number): string`
    gives one plain paragraph: "On file: their website <url>" or "their store
    link", and "they said they offer dropshipping" / "they said they do not
    dropship". Then "Do not ask for anything on file." and "We have replied to
    this sender N time(s) before." It returns '' when there is no row and N is 0.
  - `export function supplierTouchOf(g: Grounding): SupplierTouch` reads
    `g.data.touch`, defaulting to `first`.
  - `AgentContext.reading?: ThreadReading | null` (optional; the sweep passes
    its `reading`).
  - `supplierAgent.ground` returns `data: { offNiche, touch, sentCount }` and
    `facts: supplierOnFileText(...)`. `promptFragment(g)` appends
    `FOLLOW_UP_SUPPLIER_PROMPT` or `FINAL_CLOSE_SUPPLIER_PROMPT` to
    `SUPPLIER_PROMPT` for those touches. Off-niche is unchanged.
- Consumes: `store.getSupplier(email)`,
  `store.outboundBodiesForContact(email)` (N = its length).

- [ ] **Step 1: Write the failing tests** in `tests/agents/supplier-agent.test.ts`:
  - `supplierTouch(0, [])` is 'first'
  - `supplierTouch(1, [])` is 'follow_up'
  - `supplierTouch(2, [])` is 'final_close'
  - `supplierTouch(3, ['do you need samples?'])` is 'follow_up'
  - `supplierTouch(2, null)` is 'follow_up'
  - `supplierOnFileText` with `website: 'https://x.test/'` and `dropship: 'no'`
    at N=3 contains `https://x.test/`, `do not dropship`, `Do not ask` and
    `3 times`
  - `supplierOnFileText(null, 0)` is ''
  - ground() with a store whose `getSupplier` throws gives touch 'first' and
    facts ''
  - `promptFragment` for final_close contains 'at most 40 words' and 'Ask no
    question'; for follow_up it contains 'only what is new'.

- [ ] **Step 2: Run** `npx vitest run tests/agents/supplier-agent.test.ts`.
  Expected: FAIL (the exports are missing).

- [ ] **Step 3: Implement** in `src/inbox/agents/supplier.ts`.
  - `FINAL_CLOSE_SUPPLIER_PROMPT`: "This is our last reply to this sender.
    Thank them in a few words. If they asked to move to WhatsApp, a call or a
    meeting, say we keep supplier contact on email, not this time. Say their
    details are on file. Ask no question, invite nothing, promise nothing. At
    most 40 words."
  - `FOLLOW_UP_SUPPLIER_PROMPT`: "We have replied to this sender before. Answer
    only what is new in their latest message, in at most 60 words, and repeat
    no invitation or question from earlier replies."
  - Add `reading` to `AgentContext`, and pass `reading` in the sweep's `ctx`.

- [ ] **Step 4: Run** the same test file. Expected: PASS. Then run
  `npx tsc --noEmit`. Expected: clean.

- [ ] **Step 5: Commit** `feat(inbox): supplier grounding knows what is on file and how often we replied`.

### Task 2: Remove unowed questions, and word caps by touch

**Files:**
- Modify: `src/inbox/draft-quality.ts` (near `appendSupplierAsks`, around lines 531-537)
- Modify: `src/inbox/draft.ts:501-531`
- Test: `tests/inbox-draft-quality.test.ts`, `tests/inbox-draft.test.ts`

**Interfaces:**
- Consumes: `SupplierOwed`, `asksSupplierLink`, `asksDropship`,
  `sentenceSpans`, `supplierTouchOf` (Task 1).
- Produces:
  - `export function stripUnowedSupplierAsks(bodyText: string, owed: SupplierOwed): string`
    removes each sentence that asks for the link while `!owed.link`, or asks
    about dropshipping while `!owed.dropship`. Every other sentence is kept
    byte-identical, and empty paragraphs collapse. A sentence counts as a
    question only when it contains "?" or starts with "Could/Can/Please/Do
    you/Would". This keeps "we have your website on file" safe.
  - `DraftQualityContext.supplierOwes` is unchanged. A new issue fires when
    `supplierLane && supplierOwes` and the body asks an unowed question: "This
    supplier has already told us <the website / whether they dropship>, so do
    not ask again. Remove that question and keep the rest of the reply as it
    is."
  - In `draftReply`, `maxWords` is `OFF_NICHE_MAX_WORDS` for off-niche;
    otherwise 40 for `final_close`, 60 for `follow_up`, and `DRAFT_MAX_WORDS`
    for the rest. For `final_close`, `supplierOwes` is forced to
    `{ link: false, dropship: false }`, so nothing is appended. After
    `appendSupplierAsks`, the body passes through `stripUnowedSupplierAsks`.

- [ ] **Step 1: Write the failing tests** in `tests/inbox-draft-quality.test.ts`:
  - `stripUnowedSupplierAsks('Thanks.\n\nDo you also offer dropshipping, meaning single orders? We keep your details on file.', {link:false, dropship:false})`
    equals `'Thanks.\n\nWe keep your details on file.'`
  - "We have your website on file." survives with `link:false`
  - a link question survives when `link:true`
  - the quality check lists the "already told us" issue for a body asking
    about dropshipping with `dropship:false`, and does not list it with
    `dropship:true`.

  In `tests/inbox-draft.test.ts`, use the file's existing fake-LLM pattern:
  - a supplier draft whose grounding is `touch: 'final_close'` and whose model
    output carries a dropship question comes back without it;
  - a 60-plus-word follow_up triggers the length revision.

- [ ] **Step 2: Run** `npx vitest run tests/inbox-draft-quality.test.ts tests/inbox-draft.test.ts`.
  Expected: FAIL.

- [ ] **Step 3: Implement** `stripUnowedSupplierAsks`, the new issue, and the
  `draftReply` wiring described above.

- [ ] **Step 4: Run** the two files. Expected: PASS.

- [ ] **Step 5: Commit** `feat(inbox): drop supplier questions already answered, shorter follow-ups`.

### Task 3: Key the final close; quiet once a close was sent

**Files:**
- Modify: `src/tenant-store.ts` (beside `hasSentTemplateDraft`, line ~2481)
- Modify: `src/inbox/sweep.ts`:
  - `draftMetaFromGrounding`;
  - a supplier quiet check after `const agent = agentFor(...)` (~line 484)
    and before `agent.ground`.
- Test: `tests/inbox-drafts-store.test.ts`, `tests/inbox-sweep.test.ts`

**Interfaces:**
- Consumes: `supplierTouchOf` (Task 1).
- Produces:
  - `export const SUPPLIER_CLOSE_TEMPLATE = 'supplier_close'` in
    `src/inbox/agents/supplier.ts`.
  - `TenantStore.hasSentTemplateDraftForContact(email: string, templates: readonly string[]): Promise<boolean>`.
    It has the same SQL shape as `hasSentTemplateDraft`, joined to
    `inbox_threads` on `contact_email` (lowercased).
  - `draftMetaFromGrounding(grounding)` returns `{ template: 'supplier_close' }`
    when `supplierTouchOf(grounding) === 'final_close'`. The `sourcingPid`
    case is kept as it is.
  - Quiet: when `agent.category === 'supplier' && !opts.force && await store.hasSentTemplateDraftForContact(t.contact_email, [SUPPLIER_CLOSE_TEMPLATE])`,
    set the status to `'awaiting_customer'` and return `{ noReply: true }`.
    There is no owner alert.

- [ ] **Step 1: Write the failing tests.**
  - `tests/inbox-drafts-store.test.ts`:
    - a sent draft with `meta.template 'supplier_close'` on thread A of
      x@y.test makes `hasSentTemplateDraftForContact('X@y.test', ['supplier_close'])`
      true;
    - the same with status 'pending' is false;
    - a sent draft whose `body_text` was edited still counts.
  - `tests/inbox-sweep.test.ts`, using the file's existing seeding and fake LLM:
    - a supplier with 2 sent replies on other threads and a reading with
      `openAsks: []` gets a pending draft whose `meta_json` has
      `template: 'supplier_close'`;
    - after that draft is marked sent, a new message on a third thread gets
      no draft, and the status is `awaiting_customer`;
    - the same with `force: true` drafts.

- [ ] **Step 2: Run** `npx vitest run tests/inbox-drafts-store.test.ts tests/inbox-sweep.test.ts`.
  Expected: FAIL.

- [ ] **Step 3: Implement** the store method, the meta key and the quiet check.

- [ ] **Step 4: Run** the two files, plus `tests/guard.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(inbox): supplier final close is keyed; quiet once it was sent`.

### Task 4: Console template, docs, full gate

**Files:**
- Modify: `src/inbox/partnership.ts` (`supplierAckBody`, `buildSupplierAck`, the `supplier_ack` second touch)
- Modify: `src/inbox/routes.ts:323-327`
- Modify: `docs/superpowers/specs/2026-12-02-supplier-sender-memory-design.md`
  (step 4 note), `docs/RUNBOOK-INBOX.md` if a supplier section exists
- Test: `tests/partnership-compose.test.ts`

**Interfaces:**
- Produces: `buildSupplierAck(name, opts: { filesHeld?: boolean; linkOnFile?: boolean; dropshipKnown?: boolean })`.
  - The link half of `SUPPLIER_ACK_ASKS` is dropped when `linkOnFile`.
  - The dropship half is dropped when `dropshipKnown`.
  - Both are dropped when both are known.
  - `buildSecondTouch('supplier_ack', name, opts?)` leaves out its "If you
    have not sent it yet..." sentence when both are known.
  - `routes.ts` reads `store.getSupplier(contact_email)` (a failure means
    both are unknown).

- [ ] **Step 1: Write the failing tests:**
  - `buildSupplierAck('Allen', { linkOnFile: true, dropshipKnown: true })`
    matches neither `/website|alibaba/i` nor `/dropship/i`, and keeps
    "Thank you for informing us!";
  - with `linkOnFile` only, it still asks about dropshipping.

- [ ] **Step 2: Run** `npx vitest run tests/partnership-compose.test.ts`.
  Expected: FAIL.

- [ ] **Step 3: Implement**, then add the design-doc note on step 4.

- [ ] **Step 4: Full gate:**
  - `npx tsc --noEmit` clean, and `npm run lint` clean.
  - `npm test` (run in the background, which takes 8 to 11 minutes), with
    every file passing.
  - A dash check on `git diff` (`String.fromCharCode(0x2013, 0x2014)`), with
    no hits.

- [ ] **Step 5: Commit** `feat(inbox): console supplier ack skips what is on file`. Run `aramid check --staged` first.

- [ ] **Step 6: Investigate, report, change nothing.** Allen's register row
  shows `message_count: 1` after four inbound messages. Read `mergeSupplier`'s
  `inboundCount` use and report whether it is per-thread by design.
