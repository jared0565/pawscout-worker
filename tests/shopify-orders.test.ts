import { describe, it, expect } from 'vitest';
import { recentOrdersForEmail } from '../src/shopify-orders';

describe('recentOrdersForEmail', () => {
  it('returns [] when no customer matches', async () => {
    const admin = async (q: string) => q.includes('customers') ? { customers: { edges: [] } } : {};
    expect(await recentOrdersForEmail(admin as any, 'no@one.com')).toEqual([]);
  });
  it('maps order name, status, and tracking', async () => {
    const admin = async (q: string) => q.includes('customers')
      ? { customers: { edges: [{ node: { id: 'gid://shopify/Customer/1' } }] } }
      : { customer: { orders: { edges: [{ node: {
          name: '#1001', displayFulfillmentStatus: 'IN_TRANSIT', displayFinancialStatus: 'PAID', createdAt: '2026-06-20T00:00:00Z',
          fulfillments: [{ trackingInfo: [{ number: 'TRK1', company: 'Royal Mail', url: 'http://t/TRK1' }] }]
        } }] } } };
    const out = await recentOrdersForEmail(admin as any, 'a@b.com');
    expect(out[0]).toMatchObject({ name: '#1001', displayFulfillmentStatus: 'IN_TRANSIT', tracking: { number: 'TRK1', company: 'Royal Mail' } });
  });
  const adminWith = (trackingInfo: unknown[]) => async (q: string) => q.includes('customers')
    ? { customers: { edges: [{ node: { id: 'gid://shopify/Customer/1' } }] } }
    : { customer: { orders: { edges: [{ node: {
        name: '#1004', displayFulfillmentStatus: 'FULFILLED', displayFinancialStatus: 'PAID', createdAt: '2026-11-30T00:00:00Z',
        fulfillments: [{ trackingInfo }]
      } }] } } };
  it('names Royal Mail, not the supplier channel, for a Royal Mail number', async () => {
    const out = await recentOrdersForEmail(adminWith([{ number: 'QP343982701GB', company: 'CJPacket Special line', url: 'https://t.17track.net/en#nums=QP343982701GB' }]) as any, 'a@b.com');
    expect(out[0].tracking).toEqual({ number: 'QP343982701GB', company: 'Royal Mail', url: 'https://t.17track.net/en#nums=QP343982701GB' });
  });
  it('drops a supplier channel name and a supplier link', async () => {
    const out = await recentOrdersForEmail(adminWith([{ number: 'TRK1', company: 'CJPacket Ordinary', url: 'https://www.cjpacket.com/?trackingNumber=TRK1' }]) as any, 'a@b.com');
    expect(out[0].tracking).toEqual({ number: 'TRK1', company: null, url: null });
  });
  it('keeps a real carrier and its link', async () => {
    const out = await recentOrdersForEmail(adminWith([{ number: 'TRK2', company: 'DPD', url: 'http://t/TRK2' }]) as any, 'a@b.com');
    expect(out[0].tracking).toEqual({ number: 'TRK2', company: 'DPD', url: 'http://t/TRK2' });
  });
});
