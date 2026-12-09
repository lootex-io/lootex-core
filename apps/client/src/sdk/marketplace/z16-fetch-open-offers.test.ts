/**
 * Review 8, Z16: fetchOpenOffers paginates by offset. It recomputed
 * `endTimeGt` (now) for every page, so an offer expiring between two reads
 * left the filtered set, every later row moved up one place and one offer was
 * skipped, while the answer said `complete: true`: the approval was sized
 * below what the open offers need. The bound is now frozen at the first page,
 * and a total that changes between pages (an offer created, filled,
 * cancelled meanwhile) makes the answer `complete: false` (fail closed).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '../client/index';

const getOrders = vi.fn();
vi.mock('../api/api-client', () => ({
  createApiClient: () => ({ orders: { getOrders } }),
}));

const { fetchOpenOffers } = await import('./offer-approval');

const MAKER = '0x1111111111111111111111111111111111111111' as const;
const client = {} as Client;
const offer = (i: number) => ({
  hash: `0x${i.toString(16).padStart(64, '0')}`,
  offerer: MAKER,
  category: 'offer',
});
const page = (from: number, n: number, count: number) => ({
  orders: Array.from({ length: n }, (_, i) => offer(from + i)),
  pagination: {
    page: 1,
    totalPage: Math.ceil(count / 100),
    limitPerPage: 100,
    count,
  },
});

describe('Z16: fetchOpenOffers', () => {
  beforeEach(() => {
    getOrders.mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T00:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('asks every page for the same endTimeGt (frozen at the first page)', async () => {
    getOrders.mockImplementation(async ({ page: p }: { page: number }) => {
      // time passes between the pages
      vi.setSystemTime(Date.now() + 5_000);
      return p === 1 ? page(0, 100, 150) : page(100, 50, 150);
    });
    const result = await fetchOpenOffers({ client, maker: MAKER, chainId: 1 });
    expect(result.complete).toBe(true);
    expect(result.offers).toHaveLength(150);
    const bounds = getOrders.mock.calls.map(([params]) => params.endTimeGt);
    expect(new Set(bounds).size).toBe(1);
  });

  it('a total that changes between pages is not "all of them" (complete: false)', async () => {
    getOrders
      .mockResolvedValueOnce(page(0, 100, 150))
      // one offer of page 1 was filled meanwhile: offset 100 now starts one row later
      .mockResolvedValueOnce(page(101, 49, 149));
    const result = await fetchOpenOffers({ client, maker: MAKER, chainId: 1 });
    expect(result.complete).toBe(false);
  });

  it('an answer without a total is not "all of them" either', async () => {
    getOrders.mockResolvedValueOnce({
      orders: [offer(1)],
      pagination: { totalPage: 1 },
    });
    const result = await fetchOpenOffers({ client, maker: MAKER, chainId: 1 });
    expect(result.complete).toBe(false);
  });

  it('a stable total over every page: complete', async () => {
    getOrders
      .mockResolvedValueOnce(page(0, 100, 101))
      .mockResolvedValueOnce(page(100, 1, 101));
    const result = await fetchOpenOffers({ client, maker: MAKER, chainId: 1 });
    expect(result).toMatchObject({ complete: true });
    expect(result.offers).toHaveLength(101);
  });
});
