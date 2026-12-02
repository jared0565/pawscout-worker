import { describe, it, expect } from 'vitest';
import {
  buildQualifyingEmail, buildPartnershipDecline, buildFormInvite, buildVoucherInvite, buildHoldingAck,
  buildServiceProveFirst, buildSupplierAck, buildAccessDecline, buildSignupInvite, buildOperationsDecline, buildKeepToEmail, buildSecondTouch,
  buildCollaborationDecline, detectAlternativeCollaboration, detectAccessRequest, countProgrammeIntroductions,
  TOUCH_TEMPLATES, QUALIFYING_MARKER, AFFILIATE_APPLY_URL, PARTNERSHIP_STANCE, STANDARD_COMMISSION_PCT, TIER_REVIEW_ORDERS, TIER_MAX_PCT
} from '../src/inbox/partnership';
import { countWords, promisesSupplier } from '../src/inbox/draft-quality';

describe('partnership composers', () => {
  it('qualifying email greets by name and asks the six screening questions', () => {
    const body = buildQualifyingEmail('Jane');
    expect(body.startsWith('Hi Jane,')).toBe(true);
    expect(body).toMatch(/where would you promote/i);   // Q1 channel
    expect(body).toMatch(/audience/i);                    // Q2
    expect(body).toMatch(/how would you plan to promote/i); // Q3 method
    expect(body).toMatch(/partnered with brands/i);       // Q4 experience
    expect(body).toMatch(/performance-based/i);           // Q6 terms
    expect(body).toMatch(/#ad/);                          // disclosure
    expect(body).toContain('Active Paw Partnerships');    // sign-off
  });
  it('falls back to a generic greeting when no name', () => {
    expect(buildQualifyingEmail(null).startsWith('Hi there,')).toBe(true);
  });
  // 2026-09-07: the decline goes out automatically to self-serve applicants the
  // hard gate turns down and on the owner's Decline click, so it must be true
  // under the OPEN programme: their application is not a fit right now. It must
  // never claim we take no partnerships (the old wording, false since the
  // signup page went live).
  it('decline is warm, truthful under the open programme, leaves a door open, signed by Partnerships', () => {
    const body = buildPartnershipDecline('Sam');
    expect(body.startsWith('Hi Sam,')).toBe(true);
    expect(body).toMatch(/appreciate/i);
    expect(body).toMatch(/not a fit for our affiliate programme/i);
    expect(body).not.toMatch(/not taking on new partnerships|no(t| longer) (accept|take|run)/i);
    expect(body).toMatch(/hear from you again/i);
    expect(body).toContain('Best Regards,\nActive Paw Partnerships');
  });
  it('form-invite and holding-ack greet by name and sign off', () => {
    expect(buildFormInvite('Jo')).toContain('Active Paw Partnerships');
    expect(buildHoldingAck('Jo')).toMatch(/taking a look|reviewing/i);
  });
  // 2026-07-05: both invites ASK for marketing opt-in (PECR: pitching us is not
  // consent to a mailing list). Consent itself is recorded by the owner in the
  // Partners view; silence means no.
  it('both invites carry the optional marketing opt-in ask', () => {
    for (const body of [buildFormInvite('Jo'), buildVoucherInvite('Jo')]) {
      expect(body).toMatch(/occasional partner updates/i);
      expect(body).toMatch(/leaving it unanswered simply means no/i);
    }
  });
});

// OWNER RULE 2026-08-14: "when affiliate is introduced, make sure to also give
// the direct link to the form." Every surface that TELLS a sender the programme
// exists must also tell them where to apply. The failure this pins is not a
// wrong statement, it is a dead end: buildServiceDecline used to say the
// programme "is open to anyone - just let us know and we will send you the
// details", leaving a willing creator with nothing to click and us with a
// promise to chase by hand. The form is live, self-serve and carries its own
// screener, so there is nothing to withhold.
describe('an affiliate mention always carries the apply link', () => {
  // Driven off the URL constant, so a copy rewrite that drops the link fails
  // here rather than shipping. Keep this list in step with any new body.
  const SURFACES: [string, string][] = [
    ['service prove-first', buildServiceProveFirst('Jo')],
    ['access decline', buildAccessDecline('Jo')],
    ['signup invite', buildSignupInvite('Jo')],
    ['form invite', buildFormInvite('Jo')],
    ['agent stance', PARTNERSHIP_STANCE],
  ];
  for (const [label, body] of SURFACES) {
    it(`${label} names the programme AND the apply URL`, () => {
      expect(body, label).toMatch(/affiliate|partner (?:programme|application)/i);
      expect(body, label).toContain(AFFILIATE_APPLY_URL);
    });
  }

  // The specific dead-end phrasings that prompted the rule. A body may still
  // invite a reply, but never as the ONLY route to the form.
  it('no surface promises to send the details later instead of linking them', () => {
    for (const [label, body] of SURFACES) {
      expect(body, label).not.toMatch(/we will send you the details/i);
      expect(body, label).not.toMatch(/we'll send that over shortly/i);
    }
  });

  // Owner rule 2026-09-17 ("we are receiving too many offers on their services
  // and we are just declining them blankly"): a service pitch is no longer
  // refused. The reply says we receive a lot of offers, that promised results
  // cannot be checked in advance, and that everyone starts with their own
  // affiliate discount code, so tracked orders decide who can actually deliver.
  // It filters rather than declines, states the rate, and never claims the old
  // in-house policy (which read as a blank no).
  it('the service prove-first answer explains the filter, links the code trial and states the rate, without declining', () => {
    const body = buildServiceProveFirst('Jo');
    expect(body.startsWith('Hi Jo,')).toBe(true);
    expect(body).toMatch(/receive a lot of offers/i);
    expect(body).toMatch(/no way to check in advance/i);
    expect(body).toMatch(/who can actually deliver/i);
    expect(body).toContain(AFFILIATE_APPLY_URL);
    expect(body).toContain(`${STANDARD_COMMISSION_PCT}% of the goods value`);
    expect(body).toContain(`${TIER_REVIEW_ORDERS} tracked orders`);
    expect(body).toContain(`up to ${TIER_MAX_PCT}%`);
    expect(body).toMatch(/further conversation/i);
    expect(body).toMatch(/no reply is needed/i);
    expect(body).not.toMatch(/in-house|settled policy|not something we take up|not a fit/i);
    expect(body).not.toMatch(/[\u2013\u2014]/);
    expect(body).toContain('Best Regards,\nActive Paw Partnerships');
  });

  // Owner follow-up 2026-09-17: "some of them need access to the admin/sub-admin
  // account, which I will never approve, and some of them offer strategies and
  // online store improvements." The first touch states both boundaries up front
  // so an access-dependent vendor stops after one email: no store access of any
  // kind, store changes stay with our team, proposals/audits/samples are not
  // reviewed, and demand is the one thing the code can measure.
  it('the prove-first answer states the access and store-change boundaries up front', () => {
    const body = buildServiceProveFirst('Jo');
    expect(body).toMatch(/do not give store, admin, collaborator or staff access/i);
    expect(body).toMatch(/needs none of it/i);
    expect(body).toMatch(/stay with our own team/i);
    expect(body).toMatch(/proposals, audits or sample work/i);
    expect(body).toMatch(/your code will show it/i);
  });

  // The dedicated reply for an applicant who comes back asking for access:
  // final on access, never on the person, and the trial link stays.
  it('the access decline is final on access, needs no access for the trial, links it, needs no reply', () => {
    const body = buildAccessDecline('Jo');
    expect(body.startsWith('Hi Jo,')).toBe(true);
    expect(body).toMatch(/do not give store, admin, collaborator or staff access/i);
    expect(body).toMatch(/not something we can take up, in any form/i);
    expect(body).toMatch(/needs no access/i);
    expect(body).toContain(AFFILIATE_APPLY_URL);
    expect(body).toMatch(/no reply is needed/i);
    expect(body).not.toMatch(/in-house|not a fit|trust/i);
    expect(body).not.toMatch(/[\u2013\u2014]/);
    expect(body).toContain('Best Regards,\nActive Paw Partnerships');
  });

  // Owner rule 2026-09-17: a goods supplier (packaging, a "backup supplier"
  // with a catalogue) is neither declined nor sent to the code trial, which
  // cannot measure them. They are thanked for the listing and nothing is
  // promised.
  it('the supplier acknowledgement thanks them for the product information and commits to nothing', () => {
    const body = buildSupplierAck('Celia');
    expect(body.startsWith('Hi Celia,')).toBe(true);
    expect(body).toMatch(/thank you for informing us!/i);
    expect(body).toMatch(/product (?:information|listing|catalogue)/i);
    expect(body).toMatch(/welcome to email/i);                 // accepts the information (owner 2026-09-27)
    expect(body).toMatch(/website/i);
    expect(body).toMatch(/alibaba/i);
    expect(body).toMatch(/dropshipping/i);
    expect(body).toMatch(/for reference/i);
    expect(body).not.toMatch(/nothing you need to do|nothing more is needed/i);
    expect(body).not.toMatch(/declin|not a fit|not something we|in-house|affiliate|commission/i);
    expect(body).not.toMatch(/we will (?:place|be placing) an order|order from you|next steps/i);
    expect(body).not.toMatch(/[\u2013\u2014]/);
    expect(body.endsWith('Best Regards,\nActive Paw Sourcing Team')).toBe(true);
    expect(promisesSupplier(body)).toBe(false);
  });

  // Design 2026-11-14 (section 6, item 4): the owner's supplier opener, and no
  // invitation for a catalogue a supplier already sent.
  it('the supplier acknowledgement opens with the owner\'s line and follows the files', () => {
    const plain = buildSupplierAck('Jennie');
    expect(plain.startsWith('Hi Jennie,\n\nThank you for informing us!')).toBe(true);
    expect(plain).toContain('welcome to email over your catalogue');
    const held = buildSupplierAck('Jennie', { filesHeld: true });
    expect(held).not.toMatch(/catalogue|price list/i);
    expect(held).toMatch(/dropshipping/i);
    expect(held).toContain('on file for reference');
    expect(promisesSupplier(held)).toBe(false);
  });
});

// Owner rule 2026-09-04: a thread never gets the same message twice; when a
// point has to be made again it is made SHORTER. Every deterministic body has a
// concise second touch (design 2026-11-19 retired the one-line pointer).
describe('second-touch variants', () => {
  const firstOf: Record<string, string> = {
    signup_invite: buildSignupInvite('Jo'), qualifying: buildQualifyingEmail('Jo', 'voucher'),
    voucher_invite: buildVoucherInvite('Jo'), form_invite: buildFormInvite('Jo'),
    partnership_decline: buildPartnershipDecline('Jo'), service_prove_first: buildServiceProveFirst('Jo'),
    operations_decline: buildOperationsDecline('Jo'), keep_to_email: buildKeepToEmail('Jo'), holding_ack: buildHoldingAck('Jo'),
    collaboration_decline: buildCollaborationDecline('Jo'), supplier_ack: buildSupplierAck('Jo'), access_decline: buildAccessDecline('Jo'),
  };
  it('every template has a second touch shorter than the first', () => {
    expect(TOUCH_TEMPLATES.length).toBe(Object.keys(firstOf).length);
    for (const key of TOUCH_TEMPLATES) {
      const first = firstOf[key];
      const second = buildSecondTouch(key, 'Jo');
      expect(first, key).toBeTruthy();
      expect(second.startsWith('Hi Jo,'), key).toBe(true);
      expect(countWords(second), key).toBeLessThan(countWords(first));
      expect(second, key).toMatch(/\nActive Paw/); // signed
    }
    expect(buildSecondTouch('supplier_ack', 'Jo')).toContain('Active Paw Sourcing Team');
    expect(buildSecondTouch('supplier_ack', 'Jo')).not.toMatch(/nothing you need to do/i);
  });
  it('link-bearing templates keep the apply link in their shorter form', () => {
    for (const key of ['signup_invite', 'service_prove_first', 'form_invite', 'collaboration_decline', 'access_decline'] as const) {
      expect(buildSecondTouch(key, 'Jo'), key).toContain(AFFILIATE_APPLY_URL);
    }
  });
  // 2026-09-17: the shorter prove-first touch tells the same filter story.
  it('the shorter prove-first touch keeps the filter story and the link, never the old refusal', () => {
    const second = buildSecondTouch('service_prove_first', 'Jo');
    expect(second).toMatch(/tracked/i);
    expect(second).toMatch(/deliver/i);
    expect(second).not.toMatch(/outside services|in-house/i);
  });
  it('the second-touch qualifying note does not carry the screening marker (it does not re-ask the questions)', () => {
    expect(buildSecondTouch('qualifying', 'Jo')).not.toContain(QUALIFYING_MARKER);
  });
  // 2026-09-07: the shorter decline must tell the same truth as the full one.
  it('the second-touch decline restates the fit decision, never that the programme is closed', () => {
    const second = buildSecondTouch('partnership_decline', 'Jo');
    expect(second).toMatch(/not a fit/i);
    expect(second).not.toMatch(/not taking on new partnerships/i);
  });
});

// Owner rule 2026-09-04 (Paul's thread): "if we have previously introduced the
// partnership program a couple of times and they insist on other form of
// collaboration, then our next reply is just to decline their offer but still
// in a friendly manner." The decline is final on the other arrangement, keeps
// the programme door open with its link, and asks for nothing back.
// 2026-09-17: it is final on SKIPPING THE TRIAL, in the prove-first framing:
// delivered results through a tracked code are the only basis we decide on.
describe('friendly collaboration decline (programme introduced twice, they insist on another arrangement)', () => {
  // Owner 2026-11-19: "not this time, we might consider it in the future";
  // a straight no "sounds not friendly at all". Design 2026-11-19, 2c.
  it('says not this time in the owner tone, keeps the code trial open with the link, needs no reply', () => {
    const body = buildCollaborationDecline('Paul');
    expect(body.startsWith('Hi Paul,')).toBe(true);
    expect(body).toMatch(/thank you for your messages/i);
    expect(body).toMatch(/We have read your messages\./);
    expect(body).toContain('It is not something we will take forward this time, but we may consider it in the future.');
    expect(body).not.toMatch(/our answer is no|do not skip the trial|everything you sent/i);
    expect(body).toContain(AFFILIATE_APPLY_URL);
    expect(body).toMatch(/stays open to you/i);
    expect(body).toMatch(/no reply is needed/i);
    expect(body).toMatch(/every success/i);
    expect(body).toContain('Best Regards,\nActive Paw Partnerships');
    // The old partnership decline's falsehood must not come back through here.
    expect(body).not.toMatch(/not a fit for our affiliate programme/i);
    expect(body).not.toMatch(new RegExp('[' + String.fromCharCode(8211, 8212) + ']'));
  });

  // Grounded in the MESSAGE TEXT only (standing rule). The positives are the
  // live phrasings; the negatives are the ordinary replies an invited applicant
  // sends, none of which may read as a refusal of the programme.
  it('detects insistence on a different arrangement from the sender\'s own words', () => {
    const paul = 'I\'m not looking to operate purely as a referral partner. What I had in mind is a more hands-on growth partnership, where I work alongside you to improve the customer journey, strengthen the store and marketing strategy, and increase conversions, on a results-based collaboration. I completely respect your existing referral structure, but I believe there is more value we could create together.';
    expect(detectAlternativeCollaboration(paul)).toBe(true);
    expect(detectAlternativeCollaboration('Rather than a referral arrangement, I would propose a monthly consulting retainer.')).toBe(true);
    expect(detectAlternativeCollaboration('I would prefer a different kind of partnership where I manage your ads for a share of the profit.')).toBe(true);
    expect(detectAlternativeCollaboration('Instead of the affiliate route, could we look at a performance-based partnership?')).toBe(true);
    // Design 2026-11-19 (the De Zimar audit): "not looking FOR affiliate" was missed.
    expect(detectAlternativeCollaboration('Hello, as I said before, I am not looking for affiliate opportunities.')).toBe(true);
    for (const plain of [
      'Thanks, I filled in the form today.',
      'Thanks, I have submitted the application form.',
      'What commission do you offer?',
      'I understand, thanks for the reply.',
      'Where do I find my discount code once approved?',
      'Great, I will apply through the link this week.',
    ]) expect(detectAlternativeCollaboration(plain), plain).toBe(false);
  });

  it('counts the outbound messages that introduced the programme (questions or apply link), never inbound echoes', () => {
    const msgs = [
      { direction: 'inbound', body_text: 'I run a dog page, can we work together?' },
      { direction: 'outbound', body_text: buildQualifyingEmail('Jo', 'voucher') },
      { direction: 'inbound', body_text: `You sent me ${AFFILIATE_APPLY_URL} but I want more than that` },
      { direction: 'outbound', body_text: 'Thanks, we will come back to you.' },
      { direction: 'outbound', body_text: buildSignupInvite('Jo') },
    ];
    expect(countProgrammeIntroductions(msgs)).toBe(2);
    expect(countProgrammeIntroductions(msgs.slice(0, 2))).toBe(1);
    expect(countProgrammeIntroductions([])).toBe(0);
  });
});

// Owner follow-up 2026-09-17: access requests are detected from the sender's
// own words and only in admin/collaborator/staff terms. A CUSTOMER locked out
// of their own account, or asking about our staff, must never trip it: the
// positives are vendor phrasings, the negatives are ordinary customer mail.
describe('detectAccessRequest', () => {
  it('fires on admin, sub-admin, collaborator and staff access asks', () => {
    for (const t of [
      'Please send me collaborator access so I can start on the store.',
      'I will need a staff account with full permissions.',
      'Can you grant me admin access to your Shopify?',
      'Add me as a collaborator and I will fix the speed issues.',
      'A sub-admin login is enough for what I need to do.',
      'I need access to your admin dashboard to set up the pixels.',
      'Just share the store login details and I will handle everything.',
      'Give me access to your Google Ads account and Meta Business Manager.',
      'My collaborator request code is 1234, please approve it.',
    ]) expect(detectAccessRequest(t), t).toBe(true);
  });
  it('stays silent on customers locked out of their own account or mentioning our staff', () => {
    for (const t of [
      'I cannot access my account, can you reset my password?',
      'I lost my login details for my order history.',
      'Your staff were very helpful, thank you.',
      'Is there a staff discount for NHS workers?',
      'I do not have access to your website from Canada, is it blocked?',
      'Can I get access to my invoice?',
      'Okay',
    ]) expect(detectAccessRequest(t), t).toBe(false);
  });
});

// Design 2026-12-02 (supplier sender memory): the console thank-you never asks
// a supplier for what the register already holds for their address.
describe('supplier ack skips what is on file', () => {
  it('asks neither question when the link and the dropshipping answer are both on file', () => {
    const body = buildSupplierAck('Allen', { linkOnFile: true, dropshipKnown: true });
    expect(body).toContain('Thank you for informing us!');
    expect(body).not.toMatch(/website|alibaba/i);
    expect(body).not.toMatch(/dropship/i);
    expect(body).not.toMatch(/\n\n\n/);
  });
  it('asks only the question still open', () => {
    const linkKnown = buildSupplierAck('Allen', { linkOnFile: true });
    expect(linkKnown).not.toMatch(/website|alibaba/i);
    expect(linkKnown).toMatch(/dropshipping/i);
    const dropKnown = buildSupplierAck('Allen', { dropshipKnown: true });
    expect(dropKnown).toMatch(/website/i);
    expect(dropKnown).not.toMatch(/dropship/i);
  });
  it('with nothing on file, the text is unchanged', () => {
    expect(buildSupplierAck('Allen', {})).toBe(buildSupplierAck('Allen'));
  });
  it('the second touch drops its link and dropshipping sentence when both are on file', () => {
    const t = buildSecondTouch('supplier_ack', 'Allen', { supplierDetailsOnFile: true });
    expect(t).toContain('It is on file with your earlier details.');
    expect(t).not.toMatch(/dropship|website/i);
    expect(buildSecondTouch('supplier_ack', 'Allen')).toMatch(/dropshipping/i);
  });
});
