import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import {
  validateEventRequest, findOverlappingPromo, buildEventCampaign, publicEventPayload, eventDayLabel,
  withMarkets, fetchDiscountMarkets
} from '../src/storewide-event';
import type { PromoWindow } from '../src/affiliate-discounts';
import { templateByKey } from '../src/event-catalogue';

const NOW = Date.parse('2026-07-06T12:00:00Z');

// validateEventRequest and buildEventCampaign read Date.now() directly (the
// end-date-in-the-past check and the "from <weekday>" future-start line). The
// fixtures below hardcode a 2026-08-28 event, so once the real clock passed
// that date both tests went red for a calendar reason, not a code one, and the
// aramid pre-push gate blocked every push (2026-09-04). Pin the clock to NOW
// for exactly those two describes; the rest of the file is pure or takes a
// nowMs argument.
function pinClockToNow() {
  beforeAll(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterAll(() => { vi.useRealTimers(); });
}

function promo(over: Partial<PromoWindow>): PromoWindow {
  return {
    title: 'WELCOME10', kind: 'Basic', source: 'code', percentage: 10, status: 'ACTIVE',
    startsAt: '2026-07-04T00:00:00Z', endsAt: '2026-07-19T23:59:59Z', code: 'WELCOME10', ...over
  };
}

describe('validateEventRequest', () => {
  pinClockToNow();
  it('normalises the code and builds full-day UTC instants', () => {
    const r = validateEventRequest({ code: 'bankhol15', pctOff: 15, startDate: '2026-08-28', endDate: '2026-08-31' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.code).toBe('BANKHOL15');
      expect(r.value.startsAt).toBe('2026-08-28T00:00:00.000Z');
      expect(r.value.endsAt).toBe('2026-08-31T23:59:59.000Z');
    }
  });
  it('rejects bad codes, percentages and date ranges', () => {
    expect(validateEventRequest({ code: 'x', pctOff: 10, startDate: '2026-08-01', endDate: '2026-08-02' }).ok).toBe(false);
    expect(validateEventRequest({ code: 'SALE10', pctOff: 95, startDate: '2026-08-01', endDate: '2026-08-02' }).ok).toBe(false);
    expect(validateEventRequest({ code: 'SALE10', pctOff: 10, startDate: '2026-08-02', endDate: '2026-08-01' }).ok).toBe(false);
    expect(validateEventRequest({ code: 'SALE10', pctOff: 10, startDate: '2026-08-01', endDate: 'nope' }).ok).toBe(false);
    // Entirely in the past: nothing to run.
    expect(validateEventRequest({ code: 'SALE10', pctOff: 10, startDate: '2020-01-01', endDate: '2020-01-02' }).ok).toBe(false);
  });
});

describe('findOverlappingPromo', () => {
  it('blocks a window that intersects a running promotion and allows one after it', () => {
    const promos = [promo({})];
    expect(findOverlappingPromo(promos, '2026-07-10T00:00:00Z', '2026-07-25T23:59:59Z')?.title).toBe('WELCOME10');
    expect(findOverlappingPromo(promos, '2026-07-20T00:00:00Z', '2026-07-25T23:59:59Z')).toBeNull();
  });
  it('treats an open-ended promotion as overlapping everything after its start', () => {
    const promos = [promo({ endsAt: null })];
    expect(findOverlappingPromo(promos, '2027-01-01T00:00:00Z', '2027-01-05T00:00:00Z')?.title).toBe('WELCOME10');
  });
});

describe('buildEventCampaign', () => {
  pinClockToNow();
  it('bakes the real dates and code into the copy (no drift possible)', () => {
    const d = buildEventCampaign({ code: 'BANKHOL15', pctOff: 15, startsAt: '2026-08-28T00:00:00.000Z', endsAt: '2026-08-31T23:59:59.000Z' });
    expect(d.subject).toBe('15% off everything until 31 August');
    expect(d.bodyText).toContain('BANKHOL15');
    expect(d.bodyText).toContain('until Monday 31 August'); // 2026-08-31 is a Monday
    expect(d.bodyText).toContain('from Friday 28 August');  // future start is announced
    expect(d.bodyText).not.toMatch(/[–—]/);       // house style: no dashes
  });
});

describe('publicEventPayload', () => {
  it('advertises the running code event with a plain end label', () => {
    const p = publicEventPayload([promo({})], NOW);
    expect(p).toEqual({ active: true, name: 'WELCOME10', code: 'WELCOME10', pctOff: 10, endsAt: '2026-07-19T23:59:59Z', endsLabel: '19 July', generatedAt: '2026-07-06T12:00:00.000Z' });
  });
  it('goes inactive when the event has ended - the modal tears itself down', () => {
    expect(publicEventPayload([promo({})], Date.parse('2026-07-20T00:00:01Z')).active).toBe(false);
  });
  it('ignores scheduled events, automatic discounts and code-less rows', () => {
    expect(publicEventPayload([promo({ status: 'SCHEDULED' })], NOW).active).toBe(false);
    expect(publicEventPayload([promo({ source: 'automatic', code: null })], NOW).active).toBe(false);
    expect(publicEventPayload([promo({ code: null })], NOW).active).toBe(false);
  });
  it('picks the biggest percentage when several code events run', () => {
    const p = publicEventPayload([promo({}), promo({ title: 'MEGA20', code: 'MEGA20', percentage: 20 })], NOW);
    expect(p.code).toBe('MEGA20');
  });
  it('catalogue codes carry their pre-written wording, pct interpolated from the LIVE discount', () => {
    const p = publicEventPayload([promo({ title: 'SUMMERSALE', code: 'SUMMERSALE', percentage: 12, startsAt: '2026-07-01T00:00:00Z', endsAt: '2026-07-10T23:59:59Z' })], NOW);
    expect(p.headline).toBe('12% off everything for the Summer bank holiday');
    expect(p.subline).toContain('long weekend');
    expect(p.chips).toContain('Cooling mats');
  });
  it('codes without a template (WELCOME10, customs) carry no wording - the modal keeps its theme copy', () => {
    const p = publicEventPayload([promo({})], NOW);
    expect(p.headline).toBeUndefined();
    expect(p.chips).toBeUndefined();
  });
});

// Owner design 2026-09-17: the storefront's announcement bar and hero badge,
// and the inbox agents, all read this feed. They need the event's NAME, and
// when nothing runs they tease the NEXT enabled calendar event by name and
// dates only (never its code or percentage, which are not announced ahead).
describe('publicEventPayload: name and next event', () => {
  const tpl = (k: string) => templateByKey(k)!;
  it('a catalogue event carries its name; a custom code is its own name', () => {
    const sale = publicEventPayload([promo({ title: 'SUMMERSALE', code: 'SUMMERSALE', percentage: 12, startsAt: '2026-07-01T00:00:00Z', endsAt: '2026-07-10T23:59:59Z' })], NOW);
    expect(sale.name).toBe('Summer bank holiday');
    expect(publicEventPayload([promo({})], NOW).name).toBe('WELCOME10');
  });
  it('when idle, next is the earliest enabled window that has not started, with UTC labels and no code or percentage', () => {
    const p = publicEventPayload([], NOW, [tpl('black-friday'), tpl('summer-bank-holiday'), tpl('boxing-day-sale')]);
    expect(p.active).toBe(false);
    expect(p.next).toEqual({
      key: 'summer-bank-holiday', name: 'Summer bank holiday',
      startsAt: '2026-08-28T00:00:00.000Z', endsAt: '2026-08-31T23:59:59.000Z',
      startsLabel: 'Friday 28 August', endsLabel: 'Monday 31 August'
    });
    expect(JSON.stringify(p.next)).not.toMatch(/SUMMERSALE|pct/);
  });
  it('the running event is never its own next: windows already started are skipped', () => {
    const now = Date.parse('2026-08-29T12:00:00Z');
    const p = publicEventPayload(
      [promo({ title: 'SUMMERSALE', code: 'SUMMERSALE', percentage: 15, startsAt: '2026-08-28T00:00:00Z', endsAt: '2026-08-31T23:59:59Z' })],
      now, [tpl('summer-bank-holiday'), tpl('black-friday')]
    );
    expect(p.active).toBe(true);
    expect(p.name).toBe('Summer bank holiday');
    expect(p.next?.key).toBe('black-friday');
    expect(p.next?.startsAt).toBe('2026-11-27T00:00:00.000Z');
  });
  it('no enabled templates means no next', () => {
    expect(publicEventPayload([], NOW).next).toBeUndefined();
    expect(publicEventPayload([], NOW, []).next).toBeUndefined();
  });
});

describe('eventDayLabel', () => {
  it('renders weekday day month in UTC', () => {
    expect(eventDayLabel('2026-07-19T23:59:59Z')).toBe('Sunday 19 July');
  });
});

// Event feed fields asked for by the theme (PRD T37), owner 2026-12-03: generatedAt
// and markets only.
describe('event feed: generatedAt and markets', () => {
  const tpl = (k: string) => templateByKey(k)!;

  it('every payload says when it was computed (it is cached, so this is the compute time)', () => {
    expect(publicEventPayload([promo({})], NOW).generatedAt).toBe('2026-07-06T12:00:00.000Z');
    expect(publicEventPayload([], NOW).generatedAt).toBe('2026-07-06T12:00:00.000Z');
  });

  it('withMarkets puts the markets of each code on the live event and on the next event', () => {
    const now = Date.parse('2026-08-29T12:00:00Z');
    const p = publicEventPayload(
      [promo({ title: 'SUMMERSALE', code: 'SUMMERSALE', percentage: 15, startsAt: '2026-08-28T00:00:00Z', endsAt: '2026-08-31T23:59:59Z' })],
      now, [tpl('summer-bank-holiday'), tpl('black-friday')]
    );
    const out = withMarkets(p, { SUMMERSALE: 'all', [tpl('black-friday').code]: 'all' });
    expect(out.markets).toBe('all');
    expect(out.next?.markets).toBe('all');
  });

  it('withMarkets leaves markets out when they are unknown (never guesses "all")', () => {
    const p = publicEventPayload([promo({})], NOW, [tpl('boxing-day-sale')]);
    const out = withMarkets(p, {});
    expect('markets' in out).toBe(false);
    expect(out.next && 'markets' in out.next).toBe(false);
  });

  it('fetchDiscountMarkets reads the Shopify discount context: all buyers, customers and segments have no market limit', async () => {
    const contexts: Record<string, unknown> = {
      ALLCODE: { __typename: 'DiscountBuyerSelectionAll' },
      MKTCODE: { __typename: 'DiscountMarkets' }, // a later API version: limited to markets, which this version cannot list
      CUSTCODE: { __typename: 'DiscountCustomers' },
      SEGCODE: { __typename: 'DiscountCustomerSegments' },
      ODDCODE: { __typename: 'DiscountContextUnknown' },
    };
    const admin = (async (_q: string, vars?: Record<string, unknown>) => {
      const code = String(vars?.code);
      if (code === 'GONE') return { codeDiscountNodeByCode: null };
      return { codeDiscountNodeByCode: { codeDiscount: { __typename: 'DiscountCodeBasic', context: contexts[code] } } };
    }) as unknown as Parameters<typeof fetchDiscountMarkets>[0];
    const m = await fetchDiscountMarkets(admin, ['ALLCODE', 'MKTCODE', 'CUSTCODE', 'SEGCODE', 'ODDCODE', 'GONE']);
    expect(m).toEqual({ ALLCODE: 'all', CUSTCODE: 'all', SEGCODE: 'all' });
  });

  it('asks only for the context type name, so the query is valid on API 2026-04 (no DiscountMarkets type there)', async () => {
    // Production 2026-12-03 18:10Z: "No such type DiscountMarkets, so it can't be a
    // fragment condition". A fragment on a type the pinned version lacks fails the
    // whole query, so the query must name no context member type at all.
    const seen: string[] = [];
    const admin = (async (q: string) => { seen.push(q); return { codeDiscountNodeByCode: null }; }) as unknown as Parameters<typeof fetchDiscountMarkets>[0];
    await fetchDiscountMarkets(admin, ['ANY']);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('context');
    expect(seen[0]).not.toMatch(/on Discount(Markets|BuyerSelectionAll|Customers|CustomerSegments|ContextUnknown)\b/);
  });

  it('fetchDiscountMarkets never throws: a failed read just leaves markets out', async () => {
    const admin = (async () => { throw new Error('Access denied for markets field'); }) as unknown as Parameters<typeof fetchDiscountMarkets>[0];
    await expect(fetchDiscountMarkets(admin, ['ANY'])).resolves.toEqual({});
  });

  it('fetchDiscountMarkets says WHY markets were left out (a silent soft-fail cannot be diagnosed on production)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const failing = (async () => { throw new Error('Access denied for markets field'); }) as unknown as Parameters<typeof fetchDiscountMarkets>[0];
      await fetchDiscountMarkets(failing, ['BOXINGSALE']);
      const missing = (async () => ({ codeDiscountNodeByCode: null })) as unknown as Parameters<typeof fetchDiscountMarkets>[0];
      await fetchDiscountMarkets(missing, ['GONE']);
      const odd = (async () => ({ codeDiscountNodeByCode: { codeDiscount: { __typename: 'DiscountCodeBasic', context: { __typename: 'DiscountContextUnknown' } } } })) as unknown as Parameters<typeof fetchDiscountMarkets>[0];
      await fetchDiscountMarkets(odd, ['ODD']);
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.includes('BOXINGSALE') && l.includes('Access denied for markets field'))).toBe(true);
      expect(lines.some((l) => l.includes('GONE') && /no discount/i.test(l))).toBe(true);
      expect(lines.some((l) => l.includes('ODD') && l.includes('DiscountContextUnknown'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
