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
const open = (amount: bigint) => {
  const endTime = Math.floor(Date.now() / 1000) + 1000;
  return {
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

describe("getOfferApprovals (reads the maker's open offers from the order book)", () => {
  beforeEach(() => {
    getOrders.mockReset();
  });

  it("reads every page and asks only for the maker's fillable offers", async () => {
    getOrders
      .mockResolvedValueOnce({
        orders: Array.from({ length: 100 }, () => open(1n)),
        pagination: { totalPage: 2, count: 101 },
      })
      .mockResolvedValueOnce({
        orders: [open(50n)],
        pagination: { totalPage: 2, count: 101 },
      });
    const result = await getOfferApprovals({
      client,
      maker: MAKER,
      chainId: 1,
      operator: SEAPORT,
      newOrders: [newOrder],
    });
    expect(result[WETH.toLowerCase()]).toMatchObject({
      required: 157n,
      approve: 157n,
    });
    expect(getOrders).toHaveBeenCalledTimes(2);
    expect(getOrders.mock.calls[0][0]).toMatchObject({
      offerer: MAKER,
      category: 'OFFER',
      isFillable: true,
      chainId: 1,
      page: 1,
      limit: 100,
    });
  });

  it('an unreachable order book is surfaced (T13): refused unless the user accepted it, then exact (never unlimited)', async () => {
    getOrders.mockRejectedValue(new Error('down'));
    const args = { client, maker: MAKER, chainId: 1, operator: SEAPORT, newOrders: [newOrder] };
    await expect(getOfferApprovals(args)).rejects.toThrow(OpenOffersIncompleteError);
    const result = await getOfferApprovals({ ...args, acceptIncomplete: true });
    expect(result[WETH.toLowerCase()]).toMatchObject({ required: 7n, approve: 7n });
  });

  it('reads at most 50 pages of 100 (5,000 offers; product owner 2026-12-07): more is surfaced (T13), never unlimited', async () => {
    getOrders.mockResolvedValue({
      orders: Array.from({ length: 100 }, () => open(1n)),
      pagination: { totalPage: 1000, count: 100_000 },
    });
    const args = { client, maker: MAKER, chainId: 1, operator: SEAPORT, newOrders: [newOrder] };
    await expect(getOfferApprovals(args)).rejects.toThrow(OpenOffersIncompleteError);
    expect(getOrders).toHaveBeenCalledTimes(50);
    const result = await getOfferApprovals({ ...args, acceptIncomplete: true });
    expect(result[WETH.toLowerCase()]).toMatchObject({
      required: 5007n,
      approve: 5007n,
    });
  });

  it('right before approving, open offers and allowance are read again; the larger need wins (T13, parallel tabs)', async () => {
    getOrders.mockResolvedValueOnce({ orders: [open(10n)], pagination: { totalPage: 1, count: 1 } });
    const result = await getOfferApprovals({
      client,
      maker: MAKER,
      chainId: 1,
      operator: SEAPORT,
      newOrders: [newOrder],
    });
    const plan = result[WETH.toLowerCase()];
    expect(plan.approve).toBe(17n);
    // another tab posted an offer of 30 meanwhile
    getOrders.mockResolvedValueOnce({ orders: [open(10n), open(30n)], pagination: { totalPage: 1, count: 2 } });
    readContract.mockResolvedValueOnce(0n);
    expect(await plan.approveNow()).toBe(47n);
    // another tab approved 100 and has not posted yet: never lowered
    getOrders.mockResolvedValueOnce({ orders: [open(10n)], pagination: { totalPage: 1, count: 1 } });
    readContract.mockResolvedValueOnce(100n);
    expect(await plan.approveNow()).toBe(100n);
    expect(readContract.mock.calls.at(-1)?.[0]).toMatchObject({
      functionName: 'allowance',
      args: [MAKER, SEAPORT],
    });
    // the order book stopped answering in between: surfaced again
    getOrders.mockRejectedValueOnce(new Error('down'));
    await expect(plan.approveNow()).rejects.toThrow(OpenOffersIncompleteError);
  });

  it('a listing batch (NFT offered) reads nothing', async () => {
    const result = await getOfferApprovals({
      client,
      maker: MAKER,
      chainId: 1,
      operator: SEAPORT,
      newOrders: [{ offer: [{ itemType: 2, token: WETH, startAmount: '1' }] }],
    });
    expect(result).toEqual({});
    expect(getOrders).not.toHaveBeenCalled();
  });
});
