/**
 * Review 4, B11 (getOfferApprovalAmount internals): the open offers are read
 * in a stable order, an offer seen on two pages counts once, and an answer
 * without its orders or page count is "incomplete", never "all of them".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '../client/index';

const getOrders = vi.fn();
vi.mock('../api/api-client', () => ({
  createApiClient: () => ({ orders: { getOrders } }),
}));

const { getOfferApprovals, OpenOffersIncompleteError } = await import('./offer-approval');

const MAKER = '0x1111111111111111111111111111111111111111' as const;
const WETH = '0x4200000000000000000000000000000000000006';
const SEAPORT = '0x0000000000000068F116a894984e2DB1123eB395' as const;
const ZERO32 = `0x${'0'.repeat(64)}`;
const open = (amount: bigint, hash?: string) => {
  const endTime = Math.floor(Date.now() / 1000) + 1000;
  return {
    ...(hash ? { hash } : {}),
    offerer: MAKER,
    category: 'offer',
    endTime,
    seaportOrder: {
      // the signed parameters (T13: an open offer counts only when its shape passes)
      parameters: {
        offerer: MAKER,
        zone: `0x${'0'.repeat(40)}`,
        zoneHash: ZERO32,
        conduitKey: ZERO32,
        orderType: 1,
        startTime: String(endTime - 2000),
        endTime: String(endTime),
        offer: [
          { itemType: 1, token: WETH, identifierOrCriteria: '0', startAmount: amount.toString(), endAmount: amount.toString() },
        ],
        consideration: [
          { itemType: 2, token: `0x${'72'.repeat(20)}`, identifierOrCriteria: '1', startAmount: '1', endAmount: '1', recipient: MAKER },
        ],
        totalOriginalConsiderationItems: 1,
      },
    },
  };
};
const newOrder = { offer: [{ itemType: 1, token: WETH, startAmount: '7' }] };
const readContract = vi.fn();
const client = { getPublicClient: () => ({ readContract }) } as unknown as Client;

const args = { client, maker: MAKER, chainId: 1, operator: SEAPORT, newOrders: [newOrder] };

describe('B11: reading the open offers for the approval', () => {
  beforeEach(() => {
    getOrders.mockReset();
  });

  it('asks for a sorted list (pages of an unsorted LIMIT/OFFSET may overlap or skip)', async () => {
    getOrders.mockResolvedValueOnce({ orders: [open(10n, '0xa')], pagination: { totalPage: 1, count: 1 } });
    await getOfferApprovals(args);
    expect(getOrders.mock.calls[0][0]).toMatchObject({ sortBy: [['createdAt', 'ASC']] });
  });

  it('an offer returned on two pages is counted once', async () => {
    getOrders
      .mockResolvedValueOnce({
        orders: [...Array.from({ length: 99 }, (_, i) => open(1n, `0x${i}`)), open(40n, '0xdup')],
        pagination: { totalPage: 2, count: 101 },
      })
      .mockResolvedValueOnce({ orders: [open(40n, '0xDUP'), open(5n, '0xz')], pagination: { totalPage: 2, count: 101 } });
    const result = await getOfferApprovals(args);
    // 99 + 40 + 5 + the new order's 7 (the duplicate 40 used to count twice: 191)
    expect(result[WETH.toLowerCase()]).toMatchObject({ required: 151n });
  });

  it('a page without its page count, or without orders, is incomplete (T13 error), not complete', async () => {
    getOrders.mockResolvedValue({ orders: Array.from({ length: 100 }, () => open(1n)) });
    await expect(getOfferApprovals(args)).rejects.toThrow(OpenOffersIncompleteError);
    getOrders.mockReset();
    getOrders.mockResolvedValue({});
    await expect(getOfferApprovals(args)).rejects.toThrow(OpenOffersIncompleteError);
  });
});
