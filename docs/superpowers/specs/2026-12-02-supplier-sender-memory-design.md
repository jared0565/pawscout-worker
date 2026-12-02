# Supplier replies remember the sender (design, 2026-12-02)

Size: a small change. Owner picked approach A on 2026-12-02.

## Why

A supplier who writes again is often on a NEW thread, because their subject
line changed: 7 of the 38 suppliers in the register have more than one thread.
HoneybabyPet (one address, four threads, 25 Nov to 2 Dec) got four replies.
Each re-asked for things already answered: the website was given on 30 Nov,
"no dropshipping" on 1 Dec. The owner's rules are broken by that: never send
the same message twice, a second touch is shorter, and once our position is
stated there is ONE final answer, then quiet (memory
`never-resend-same-message`).

## What exists today (read 2026-12-02)

- `supplier_register` keeps one row per supplier address, merged from every
  thread's reading. Allen's row has the website and `dropship: no`.
- `draftReply` (`src/inbox/draft.ts:501-531`) merges the reading with that row
  (`supplierFactsFor`). With our replies on every thread to that address
  (`outboundBodiesForContact`), it works out which questions are still owed
  (`supplierAsksOwed`), and `appendSupplierAsks` ADDS an owed question that
  the draft left out.

## The gaps

1. **The model is never told the merged facts.** `SUPPLIER_PROMPT` says "unless
   the thread reading says…", and the thread reading covers this thread only.
   Nothing REMOVES a question that is not owed. Draft `dfddd3f3` asked about
   dropshipping although the register said `no`.
2. **How short a reply should be, and whether it is the last, is judged on
   this thread only.** "A follow-up gets a shorter reply" sees only the
   current thread's transcript.
3. **There is no final close and no quiet for suppliers.** The partnership lane
   has both (`finalAnswerGiven`, `quiet()`); the supplier lane has neither.

## Approaches

- **A. Use the supplier register and our replies to the address (picked).**
  Small, and it reuses data that is already right.
- B. Load the sender's other threads into the prompt. It would work for every
  category, but the prompts are larger and cost more, and the model would have
  to work out what is known. Rejected.
- C. Merge threads by sender. It fixes the split, but changes ingest for every
  customer. Too large a change for a supplier problem. Rejected.

## Design

Supplier lane only: agent category `supplier`, including mail to sales@ that
the classifier files as `supplier`.

1. **The facts on file go into the prompt.** The supplier grounding gets two
   things: the merged facts (website or store link on file, the dropshipping
   answer), and N, the number of replies we have SENT to this address on any
   thread. The prompt states them plainly, for example: "On file: their
   website; they said they do not dropship. Do not ask for either. We have
   replied to this sender 3 times before."
2. **A question that is not owed is removed.** It mirrors `appendSupplierAsks`.
   If the draft asks for the link, or about dropshipping, while
   `supplierAsksOwed` says it is not owed, the revision loop is told to drop
   it. If it is still there after the revisions, the sentence is removed
   deterministically.
3. **Touches across threads, using N:**
   - N = 0: the full first reply, as today.
   - N >= 1: answer only what is new, shorter (word cap 60), and repeat no
     invitation or question.
   - N >= 2, and the reading shows no open question (`openAsks` empty): the
     **final close**. It thanks them, answers any request to move to WhatsApp,
     a call or a meeting with "we keep supplier contact on email, not this
     time" (decline tone per memory `decline-tone-not-this-time`), and says
     their details are on file. No questions, at most 40 words. The draft is
     keyed `supplier_close`.
   - Once a `supplier_close` has been SENT to the address, on any thread: no
     draft. The thread takes the same quiet path as the partnership lane and
     stays visible in the console. The owner can still press Draft anyway.
4. **Partnership lane (sales@ mail filed as partnership or affiliate):** the
   goods-supplier part of the stance gets the same facts on file, so it does
   not ask for them again. Only 2 sales@ threads have ever been filed as
   `supplier`, so most sales@ supplier mail is already covered by step 1.
5. **The console `supplier_ack` second-touch template** leaves out its "if you
   have not sent it yet, your website… dropshipping" sentence when both are on
   file.

## Non-goals and anti-goals

- No thread merging, and no change to customer categories.
- Auto-send stays off. Every draft still waits for the owner.
- Anti-goals: never claim a fact that is not on file; never go quiet on a
  customer (supplier lane only); no em or en dashes in any text.

## Checks

- Unit tests:
  - removing a question that is not owed;
  - the word caps;
  - the final close condition;
  - quiet after a sent close.
- A replay of HoneybabyPet's four inbound messages as a fixture. Expected:
  - the second reply asks nothing already answered;
  - the courtesy message (thank you plus WhatsApp) gets the final close;
  - a later message gets no draft.
- Staging has no shop. An end-to-end email test recreates the staging-inbox@
  route only if needed, and deletes it afterwards (owner, 2026-12-02).

## Builder's calls (marked as mine)

- Word caps 60 and 40, and N counting SENT outbound messages only (drafts
  that were never sent do not count).
- No owner alert when a supplier thread goes quiet. Supplier mail is not
  urgent.
- To check while building: Allen's register row shows `message_count: 1`
  after four inbound messages. Find out whether that is a counting bug; it
  does not block this design.

## Found while building (2026-12-02)

- **Step 4 needed no code.** Before drafting, the sweep moves a thread the
  reader says is from a supplier out of the partnership, affiliate and other
  lanes and into the supplier lane (`src/inbox/sweep.ts`,
  `SUPPLIER_REROUTE_FROM`). Steps 1 to 3 therefore cover sales@ supplier mail
  as well. A lane that already names a customer need keeps its agent, as the
  owner ruled on 2026-09-28.
- **`message_count` is not a counting bug.** `mergeSupplier` keeps the
  LARGEST inbound count seen on any one thread
  (`Math.max(existing, inboundCount)`, and `MAX(...)` in the upsert). It does
  not add up the counts across threads. Allen wrote four threads with one
  message each, so the row reads 1. The number means "most messages on one
  thread", not "messages from this address". Nothing reads it for a decision;
  the console only displays it. Left as it is; whether it should be a total
  across threads is open.
- **Step 5 went further than designed.** The console `supplier_ack` FIRST
  touch also asks only what is not on file: the link question, the
  dropshipping question, or neither. With nothing on file the text is
  unchanged.
