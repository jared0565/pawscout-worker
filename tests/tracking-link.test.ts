import { describe, it, expect } from 'vitest';
import { customerTrackingUrl, isRoyalMailNumber } from '../src/tracking-link';

const RM = (n: string) => `https://www.royalmail.com/track-your-item#/tracking-results/${n}`;

describe('customerTrackingUrl', () => {
  // #1004 (2026-12-07): CJ handed out a 17track link for QP343982701GB; 17track
  // answers "Not found" for Royal Mail numbers without enterprise access, while
  // Royal Mail's own page tracks it. A number Royal Mail issued goes to Royal Mail.
  it('sends a Royal Mail issued number (S10, GB suffix) to Royal Mail, whatever link the supplier gave', () => {
    expect(customerTrackingUrl('QP343982701GB', 'https://t.17track.net/en#nums=QP343982701GB')).toBe(RM('QP343982701GB'));
    expect(customerTrackingUrl('QP343982701GB', null)).toBe(RM('QP343982701GB'));
  });

  it('keeps a working carrier link that is not 17track, even for a GB number (a hand fulfilment by Parcelforce)', () => {
    expect(customerTrackingUrl('PB123456789GB', 'https://www.parcelforce.com/track-trace?trackNumber=PB123456789GB'))
      .toBe('https://www.parcelforce.com/track-trace?trackNumber=PB123456789GB');
  });

  it('answers whether a number is one Royal Mail issued', () => {
    expect(isRoyalMailNumber('QP343982701GB')).toBe(true);
    expect(isRoyalMailNumber(' qp343982701gb ')).toBe(true);
    expect(isRoyalMailNumber('LX123456789CN')).toBe(false);
    expect(isRoyalMailNumber('TRK1')).toBe(false);
  });

  it('accepts the number in any case and with surrounding spaces', () => {
    expect(customerTrackingUrl(' qp343982701gb ', '')).toBe(RM('QP343982701GB'));
  });

  it('keeps the supplier link for any other number', () => {
    expect(customerTrackingUrl('TRK9', 'https://track.cj.example/TRK9')).toBe('https://track.cj.example/TRK9');
    // an S10 number from another country is not Royal Mail's
    expect(customerTrackingUrl('LX123456789CN', 'https://track.cj.example/LX')).toBe('https://track.cj.example/LX');
  });

  it('falls back to a 17track lookup when there is no usable supplier link', () => {
    expect(customerTrackingUrl('TRK1', '')).toBe('https://t.17track.net/en#nums=TRK1');
    expect(customerTrackingUrl('TRK1', 'javascript:alert(1)')).toBe('https://t.17track.net/en#nums=TRK1');
  });

  it('does not treat a longer or shorter run of digits as a Royal Mail number', () => {
    expect(customerTrackingUrl('QP3439827010GB', '')).toBe('https://t.17track.net/en#nums=QP3439827010GB');
    expect(customerTrackingUrl('QP34398270GB', '')).toBe('https://t.17track.net/en#nums=QP34398270GB');
  });
});
