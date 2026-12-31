import type { CategoryAgent, Grounding } from './types';
import { partnershipPolicyFor, programmeData } from '../programme';

export const otherAgent: CategoryAgent = {
  category: 'other',
  displayName: 'General',
  description: 'General enquiries; safe generic handling',
  department: 'service',
  commercial: false,
  async ground(ctx): Promise<Grounding> { return { confident: true, facts: '', quotesFigure: false, data: programmeData(ctx) }; },
  promptFragment(g: Grounding): string {
    // 2026-07-04 owner directive (the azanwatch3 "Collaboration Opportunity" /
    // "Is your store ready for order?" case): judge pitch-vs-question by the
    // MESSAGE TEXT alone - the subject line tripped the old decline branch and
    // produced a non-sequitur ("not something we are looking into") to a message
    // that asked a plain question. Ambiguous messages get their question
    // answered (the owner's 50/50 rule); a neutral answer costs nothing even if
    // the sender turns out to be a pitcher - the follow-up re-classification
    // routes the real pitch to the affiliate decline lane when it arrives.
    // 2026-12-31: the service-offer rule lives in the shared scaffolding only, and
    // the partnership policy comes in only when the sender asked about it. This
    // prompt used to carry both, first, which made the programme the answer to
    // everything (20 of 25 December drafts).
    return 'Handle this general enquiry. ' + (partnershipPolicyFor(g) ? partnershipPolicyFor(g) + ' ' : '')
      + 'Judge the message by what the MESSAGE TEXT actually says: the subject line is context, never the question, and never enough on its own to treat a message as a pitch. If the message asks a genuine question, answer ONLY that question, in the first sentence, grounded strictly in the store facts, and hedge anything you do not know rather than guessing. When the message is ambiguous (for example a vague one-liner under a marketing-sounding subject), still answer the question it asks, warmly and neutrally, and invite a question about our products or an order: never a pre-emptive decline of an offer the message has not actually made, which reads as a non-sequitur. Worked example: subject "Collaboration Opportunity", message "Is your store ready for order?" gets a reply that we are open and taking orders plus a warm invitation to browse or share more detail, NOT a decline. '
      + 'GOODS SUPPLIERS: an offer to SUPPLY US products, packaging or materials, or warehousing, fulfilment or logistics services, belongs to the supplier lane; if one reaches you here, thank them for what they offered; if the conversation shows a "Files with this message" line, acknowledge those files briefly by name and do not ask for a catalogue; if they mention a file but none arrived, or a "Files sent but not kept" line shows, follow that instead; otherwise say they are welcome to email their catalogue or product information; ask for their website or online store link, and commit to nothing: no order, no meeting, no next step, and no mention of the affiliate programme.';
  },
  deterministicAppendix(): string | null { return null; }
};
