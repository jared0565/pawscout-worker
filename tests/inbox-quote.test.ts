import { describe, it, expect } from 'vitest';
import { stripQuotedReply } from '../src/inbox/quote';

describe('stripQuotedReply', () => {
  it('keeps the new text and cuts a Gmail "On <date> ... wrote:" quote (the real Texas thread)', () => {
    const body = [
      'Good, I was just wondering, how long does shipping usually take to Texas',
      'for your products?',
      '',
      'On Tue, Jun 23, 2026 at 3:09 AM Active Paw <contact@activepaw.co.uk> wrote:',
      '',
      '> Hi Alina,',
      '>',
      '> Thank you for your enquiry! Yes, this is the correct email address.',
    ].join('\n');
    const out = stripQuotedReply(body);
    expect(out).toBe('Good, I was just wondering, how long does shipping usually take to Texas\nfor your products?');
    expect(out).not.toContain('activepaw.co.uk'); // footer gone -> no false UK destination
    expect(out).not.toContain('wrote:');
  });

  it('returns empty when the message is only a quoted reply (caller must not fabricate)', () => {
    const body = [
      'On Tue, Jun 23, 2026, 1:44 AM Active Paw <contact@activepaw.co.uk> wrote:',
      '> Hi Jericho,',
      '> Thank you for your enquiry! You can place an order any time.',
    ].join('\n');
    expect(stripQuotedReply(body)).toBe('');
  });

  it('cuts an Outlook "-----Original Message-----" divider', () => {
    const body = 'Can I change my address?\n\n-----Original Message-----\nFrom: Active Paw\nSent: ...';
    expect(stripQuotedReply(body)).toBe('Can I change my address?');
  });

  it('cuts an Outlook From:/Sent: header block', () => {
    const body = 'Any update on my order?\n\nFrom: Active Paw <support@activepaw.co.uk>\nSent: Tuesday\nSubject: Re';
    expect(stripQuotedReply(body)).toBe('Any update on my order?');
  });

  it('drops stray ">"-quoted lines even without an attribution header', () => {
    expect(stripQuotedReply('Yes please cancel it.\n> previous quoted line\n> more quote')).toBe('Yes please cancel it.');
  });

  it('leaves an unquoted message untouched and handles empty/null', () => {
    expect(stripQuotedReply('Do you ship to France?')).toBe('Do you ship to France?');
    expect(stripQuotedReply('')).toBe('');
    expect(stripQuotedReply(null)).toBe('');
    expect(stripQuotedReply(undefined)).toBe('');
  });

  it('does not over-cut on a normal sentence containing the word "wrote"', () => {
    const body = 'I wrote to you last week but had no reply, can you help?';
    expect(stripQuotedReply(body)).toBe(body); // no "On ... wrote:" attribution => untouched
  });
});

// Inbox audit 2026-12-05, theme T02: the attribution pattern used to start at
// the FIRST line beginning "On" that could reach "wrote:" within 300
// characters, so a customer's own sentence ("On Monday you told me...") was
// cut away as if it were the quote. The attribution is now found from its
// "wrote:" line and must hold a date or an address.
describe('stripQuotedReply keeps a customer line that starts with "On"', () => {
  const gmail = 'On Tue, 1 Dec 2026 at 09:12, Active Paw <support@activepaw.co.uk> wrote:\n> Thanks for your message.\n> The parcel left on Monday.';

  it('keeps a sentence starting "On" above the attribution', () => {
    const body = `Hi,\nOn Monday you told me it would ship this week. It still has not arrived. Can I get a refund?\n\n${gmail}`;
    expect(stripQuotedReply(body)).toBe('Hi,\nOn Monday you told me it would ship this week. It still has not arrived. Can I get a refund?');
  });

  it('keeps a lower-case "on" line (a hard-wrapped plain-text reply)', () => {
    const body = `Thanks.\n\non another note, do you have the large size in blue?\n\n${gmail}`;
    expect(stripQuotedReply(body)).toBe('Thanks.\n\non another note, do you have the large size in blue?');
  });

  it('keeps a message whose first line starts with "On"', () => {
    const body = `On the tracking page it says delivered but I have nothing. Please help.\n\n${gmail}`;
    expect(stripQuotedReply(body)).toBe('On the tracking page it says delivered but I have nothing. Please help.');
  });

  it('keeps a sentence ending in "wrote:" that has no date or address', () => {
    const body = 'On reflection, this is what I wrote:\nthe large bed, not the small one.';
    expect(stripQuotedReply(body)).toBe(body);
  });

  it('still cuts an attribution wrapped over two lines', () => {
    const body = 'Yes please, the large one.\n\nOn Tue, Jun 23, 2026 at 3:09 AM Active Paw <\ncontact@activepaw.co.uk> wrote:\n> Which size would you like?';
    expect(stripQuotedReply(body)).toBe('Yes please, the large one.');
  });

  // Review of the first cut (2026-12-06): a long name or a narrow wrap spreads
  // the attribution over three lines; that copy of our reply must still go.
  it('still cuts an attribution wrapped over three lines', () => {
    const body = 'Do you ship to Texas?\n\nOn Tuesday, December 1, 2026 at 9:12 AM\nActive Paw Customer Support <support@activepaw.co.uk>\nwrote:\n\n> Which size would you like?';
    expect(stripQuotedReply(body)).toBe('Do you ship to Texas?');
  });

  it('still cuts a three-line attribution whose quote is not ">"-prefixed (our UK wording must not leak)', () => {
    const body = 'Thanks\n\nOn Tuesday, December 1, 2026 at 09:12:34 AM GMT,\nActive Paw Customer Support\n<support@activepaw.co.uk> wrote:\n\nHi Sam, Delivery to the UK is 2-8 days.\nactivepaw.co.uk';
    expect(stripQuotedReply(body)).toBe('Thanks');
  });

  it('does not pair a quoted "> On ... wrote:" line with the customer\'s own "On" line above it', () => {
    const body = 'Large please, in grey.\nOn 2 Dec I asked about size 3.\n> On Mon, Nov 30, 2026 at 9:00 AM Sam <sam@x.com> wrote:\n> Do you have it in grey?';
    expect(stripQuotedReply(body)).toBe('Large please, in grey.\nOn 2 Dec I asked about size 3.');
  });

  it('still cuts an Apple Mail attribution', () => {
    const body = 'Grey please.\n\nOn 1 Dec 2026, at 09:12, Active Paw <support@activepaw.co.uk> wrote:\n\n> Which colour would you like?';
    expect(stripQuotedReply(body)).toBe('Grey please.');
  });
});

// Rose thread (2026-09-05): Gmail put a bare "-- " signature delimiter between
// her pasted product link and her actual question. Every draft skipped the
// question: a model reads what follows "-- " as a signature block. The
// delimiter carries no customer text, so it is dropped with the quoted lines.
describe('stripQuotedReply drops a bare signature delimiter line', () => {
  it('keeps the text on both sides and removes only the "--" line', () => {
    const out = stripQuotedReply('https://activepaw.co.uk/products/bowl\n\n-- \n\nHey, do the products arrive exactly as shown?');
    expect(out).toBe('https://activepaw.co.uk/products/bowl\n\nHey, do the products arrive exactly as shown?');
    expect(out).not.toMatch(/^\s*--\s*$/m);
    expect(out).toContain('arrive exactly as shown');
  });
  it('a double hyphen inside a sentence is untouched', () => {
    expect(stripQuotedReply('sizes -- small and large -- are both in stock?')).toBe('sizes -- small and large -- are both in stock?');
  });
});
