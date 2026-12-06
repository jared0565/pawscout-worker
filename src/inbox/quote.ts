/**
 * Strip a quoted reply chain from an inbound email body so the drafter and the
 * destination derivation ground on the customer's NEW text only - not the quoted
 * copy of our own previous reply.
 *
 * Two real bugs this fixes (seen live):
 *  - a quoted "On <date> Active Paw <support@activepaw.co.uk> wrote:" footer made the
 *    shipping derivation read the ".co.uk" as a UK destination (a Texas question got a
 *    "Delivery to the UK" line);
 *  - the quoted history made replies answer a stale earlier turn instead of the new ask.
 *
 * Conservative by design - handles the client styles in this inbox, not a full email
 * parser:
 *  - Gmail/Apple "On <date>, <name> <addr> wrote:" attribution (cut it and everything after)
 *  - Outlook "-----Original Message-----" / long underscore dividers / From:+Sent: blocks
 *  - stray ">"-quoted lines above the cut
 *
 * Returns the trimmed remainder, which MAY be empty when the message was only a quote
 * (the caller must NOT fabricate a reply in that case - reply with a brief acknowledgement).
 */
export function stripQuotedReply(text: string | null | undefined): string {
  if (!text) return '';
  const t = text.replace(/\r\n/g, '\n');

  // Earliest divider that introduces a quoted chain. `(?:^|\n)` so the match index
  // points at the line start; slicing there keeps the customer's own text.
  const cutters: RegExp[] = [
    /(?:^|\n)\s*-{2,}\s*Original Message\s*-{2,}/i,        // Outlook divider
    /(?:^|\n)\s*_{5,}\s*(?:\n|$)/,                         // Outlook underscore rule
    /(?:^|\n)\s*From:\s.+\n\s*(?:Sent|Date):\s/i,         // Outlook header block
  ];
  let cut = findQuoteAttribution(t)?.index ?? t.length;   // Gmail / Apple Mail attribution
  for (const re of cutters) {
    const m = t.match(re);
    if (m && m.index !== undefined && m.index < cut) cut = m.index;
  }

  // A bare "--" line is the email signature delimiter (RFC 3676 "-- "). Gmail can
  // place it BEFORE the sender's text (Rose thread, 2026-09-05: link, "-- ",
  // then the actual question), and a model reads what follows it as a signature
  // block and skips it. The line carries no customer text, so it goes; the
  // paragraph break around it collapses to one.
  const head = t
    .slice(0, cut)
    .split('\n')
    .filter((line) => !/^\s*>/.test(line)) // drop any stray quoted lines above the cut
    .filter((line) => !/^\s*--\s*$/.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return head.trim();
}

/**
 * Find a Gmail / Apple Mail reply attribution ("On <date>, <name> <address>
 * wrote:"). Returns where it starts and where the text after it starts, or null.
 *
 * Found from its "wrote:" line, not from the first "On" in the message: the
 * attribution ends a line with "wrote:" and begins with "On" on that line or one
 * or two lines above it, the nearest first (a long name or a narrow wrap spreads
 * it over up to three lines). It never spans a blank line or a ">"-quoted line,
 * holds a digit or an "@" (a date or an address) and is at most 300 characters.
 * The old pattern started at the first line beginning "On" that could reach
 * "wrote:", so a customer's own sentence ("On Monday you told me...") was cut
 * away with the quote (inbox audit 2026-12-05, theme T02). One definition,
 * shared with the no-new-words check in contentless.ts.
 *
 * The offsets index the text with CRLF line ends turned into LF, as both callers
 * pass it; slicing an un-normalised string with them would be off by one per line.
 */
export function findQuoteAttribution(text: string): { index: number; end: number } | null {
  const t = text.replace(/\r\n/g, '\n');
  const lines = t.split('\n');
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const unusable = (line: string) => !line.trim() || /^\s*>/.test(line);
  for (let i = 0; i < lines.length; i++) {
    if (!/\bwrote:\s*$/i.test(lines[i]) || unusable(lines[i])) continue;
    for (let j = i; j >= Math.max(0, i - 2); j--) {
      if (j < i && unusable(lines[j])) break;
      if (!/^\s*On\s/i.test(lines[j])) continue;
      const attribution = lines.slice(j, i + 1).join('\n');
      if (attribution.length > 300 || !/[\d@]/.test(attribution)) continue;
      return { index: starts[j], end: Math.min(t.length, starts[i] + lines[i].length + 1) };
    }
  }
  return null;
}
