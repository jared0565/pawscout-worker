// src/inbox/agents/supplier.ts
//
// The supplier lane (owner decision 2026-09-27). The 2026-09-26 audit found
// eight suppliers answered by the general drafter: some were told we would not
// review a catalogue, one was offered the affiliate programme. The owner's own
// edits asked each for their website or Alibaba store, and one asked whether
// they dropship, because the store runs on dropshipping. So a supplier is
// thanked for what they offered, welcomed to send more, asked for their link
// and whether they dropship, and promised nothing. The thread reading in the
// system prompt says whether the link or the dropshipping answer is already on
// the thread. draft-quality.ts holds the reply to the no-promises rule.
// Owner 2026-11-20: a "no" is worded as not for now ("not this time", "at the
// moment"), never as a permanent no; the 2026-09-27 ban on "for now" is lifted.
import type { CategoryAgent, Grounding } from './types';
import type { SupplierRow } from '../supplier-register';

export const SUPPLIER_PROMPT =
  'This sender offers to SUPPLY US goods, packaging or materials, or supply-chain services such as warehousing, fulfilment or logistics. They are a supplier, not a customer and not a partnership. ' +
  'Write a few short sentences that: (1) answer any direct question they asked, from the store facts only; if they ask what we are sourcing, restocking or need, say we have nothing specific to request at the moment, never that we have no need for their range; ' +
  '(2) mention the range or service they described in a few words (for example "your pet grooming tools"), not a list of every product, and without thanking them again, because the opening thank-you covers that; ' +
  '(3) if the conversation shows a "Files with this message" line, acknowledge those files briefly by name and do not ask for a catalogue; if they mention a file but none arrived, or a "Files sent but not kept" line shows, follow that instead; otherwise say they are welcome to email over their catalogue, price list, specifications or product listing; ' +
  '(4) unless the thread reading says a website or store link is already given, ask for the link to their website or their Alibaba or other online store, for our reference; ' +
  '(5) unless the thread reading says a dropshipping answer is already given, and only for goods or packaging, ask whether they offer dropshipping, meaning sending single orders directly to our customers; ' +
  '(6) say we keep supplier details on file for future reference, and nothing more. ' +
  'Never promise or suggest an order, a review, a reply, a meeting, a call, a trial, samples, a partnership or any next step on our side. Never mention the affiliate programme, a discount code or commission. ' +
  'Whenever the reply says we are not doing something (not ordering, not arranging samples, calls or custom work, not naming styles, no set volume), word it as not for now, in whatever words read naturally, such as "not this time", "at the moment", "for now" or "at present", never as a permanent no; never say when or whether it will change. ' +
  'If they ask for a call, a meeting, WhatsApp or to send samples, say we keep supplier contact on email and are not arranging samples or calls at the moment. ' +
  'For a logistics, warehousing or fulfilment service: keep their service details and website on file, do not ask about dropshipping, and never share our products, order volumes or any detail of the business for a quote. ' +
  'A follow-up gets a shorter reply that acknowledges only what is new and does not ask again for anything they already gave.';

// Off-niche suppliers (design 2026-11-14, 8.2; the owner's ruling): a sender
// whose range is outside dog and cat products is told only that their details
// are noted and kept. No catalogue invitation, no questions, nothing on files.
export const OFF_NICHE_SUPPLIER_PROMPT =
  'This sender offers goods or services outside our range (dog and cat products). Write one or two short sentences after the opener: say we have noted their details and keep them on file for future reference. ' +
  'If they ask what we need or whether we want it, say in a friendly way that we have no need for it at the moment, naming it in a word or two (for example "caps or hats"); never answer that with the privacy reply. ' +
  'Answer any other direct question only from the store facts. Do not invite a catalogue or any file, do not ask for links, do not ask about dropshipping, do not mention files, and promise nothing.';

/** True when the supplier grounding says the register files this sender off-niche. */
export function isOffNicheGrounding(g: Grounding): boolean {
  return (g.data as { offNiche?: unknown } | undefined)?.offNiche === true;
}

// Design 2026-12-02 (supplier sender memory): one address often writes on
// several threads, because a changed subject line opens a new one. What is on
// file and how often we replied are counted for the ADDRESS, on every thread.

/** Which reply this is to the address: the full first one, a short follow-up,
 *  or the final close (owner rule: once our position is stated, ONE final
 *  answer, then quiet). A real open question is answered, never closed, and
 *  unknown open questions (no reading) never close either. */
export type SupplierTouch = 'first' | 'follow_up' | 'final_close';

export function supplierTouch(sentCount: number, openAsks: readonly string[] | null | undefined): SupplierTouch {
  if (sentCount <= 0) return 'first';
  if (sentCount >= 2 && Array.isArray(openAsks) && openAsks.length === 0) return 'final_close';
  return 'follow_up';
}

/** The touch the supplier grounding chose; 'first' when it carries none. */
export function supplierTouchOf(g: Grounding): SupplierTouch {
  const t = (g.data as { touch?: unknown } | undefined)?.touch;
  return t === 'follow_up' || t === 'final_close' ? t : 'first';
}

function storeLinksOf(row: SupplierRow): string[] {
  try {
    const v = JSON.parse(row.store_links ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : [];
  } catch { return []; }
}

/** What the drafter is told is on file for this address, and how often we
 *  replied. Plain facts only; '' when there is nothing to say. Pure. */
export function supplierOnFileText(row: SupplierRow | null, sentCount: number): string {
  const onFile: string[] = [];
  if (row?.website) onFile.push(`their website ${row.website}`);
  else if (row && storeLinksOf(row).length) onFile.push('their store link');
  if (row?.dropship === 'yes') onFile.push('they said they offer dropshipping');
  if (row?.dropship === 'no') onFile.push('they said they do not dropship');
  const parts: string[] = [];
  if (onFile.length) parts.push(`On file for this sender: ${onFile.join('; ')}. Do not ask for anything on file.`);
  if (sentCount > 0) parts.push(`We have replied to this sender ${sentCount} ${sentCount === 1 ? 'time' : 'times'} before, on this or other threads.`);
  return parts.join(' ');
}

/** DraftMeta.template on the final close: once one is sent to an address, the
 *  supplier lane goes quiet for that address on every thread. */
export const SUPPLIER_CLOSE_TEMPLATE = 'supplier_close';

export const FOLLOW_UP_SUPPLIER_PROMPT =
  'We have replied to this sender before. Answer only what is new in their latest message, in at most 60 words, and repeat no invitation or question from earlier replies.';

// Standalone, like the off-niche prompt: the full prompt's catalogue invitation
// and questions must never reach the last reply, because the address goes
// quiet after it.
export const FINAL_CLOSE_SUPPLIER_PROMPT =
  'This sender is a supplier we have already replied to more than once, and this is our last reply to them. Thank them in a few words. If they asked to move to WhatsApp, a call or a meeting, say we keep supplier contact on email, not this time. Say their details are on file. ' +
  'Do not invite a catalogue or any file, do not ask for links or about dropshipping, and do not mention files. Ask no question, invite nothing, promise nothing. At most 40 words.';

/** The same grounding with another touch (the sweep steps a close down to a
 *  follow-up while a file sentence is still owed). */
export function withSupplierTouch(g: Grounding, touch: SupplierTouch): Grounding {
  return { ...g, data: { ...(g.data as Record<string, unknown> | undefined), touch } };
}

export const supplierAgent: CategoryAgent = {
  category: 'supplier',
  displayName: 'Suppliers',
  description: 'Supplier and logistics offers: thanks, welcomes information, asks for their link and about dropshipping, promises nothing',
  department: 'sourcing',
  commercial: false,
  // Reads the register row, freshly merged from this thread's reading just
  // before. Only "off-niche" shortens the reply: "adjacent", no row, or a read
  // failure keep the full flow, and a failure never throws.
  // Also our sent replies to the address on every thread (design 2026-12-02):
  // either read failing degrades to a first reply with nothing claimed.
  async ground(ctx): Promise<Grounding> {
    let row: SupplierRow | null = null;
    try {
      row = await ctx.store.getSupplier(ctx.contactEmail);
    } catch (e) {
      console.warn(`supplier register read failed in ground: ${(e as Error).message}`);
    }
    let sentCount = 0;
    try {
      sentCount = (await ctx.store.outboundBodiesForContact(ctx.contactEmail)).length;
    } catch (e) {
      console.warn(`supplier outbound read failed in ground: ${(e as Error).message}`);
    }
    const offNiche = row?.niche_fit === 'off-niche';
    const touch = supplierTouch(sentCount, ctx.reading?.openAsks);
    return { confident: true, facts: supplierOnFileText(row, sentCount), quotesFigure: false, data: { offNiche, touch, sentCount } };
  },
  promptFragment(g: Grounding): string {
    if (isOffNicheGrounding(g)) return OFF_NICHE_SUPPLIER_PROMPT;
    const touch = supplierTouchOf(g);
    if (touch === 'final_close') return FINAL_CLOSE_SUPPLIER_PROMPT;
    if (touch === 'follow_up') return `${SUPPLIER_PROMPT} ${FOLLOW_UP_SUPPLIER_PROMPT}`;
    return SUPPLIER_PROMPT;
  },
  deterministicAppendix(): string | null { return null; }
};
