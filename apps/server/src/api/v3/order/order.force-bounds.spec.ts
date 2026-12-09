/**
 * R21 / G16: public routes that force a recomputation are bounded, and the
 * best collection offer is never an expired one.
 *   PUT orders/best-listing          one recomputation per collection per 30 s
 *   GET orders/collection-offer?force one forced rebuild per slug per 30 s
 *   getBestCollectionOffer           only offers with end_time > now
 */
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { OrderService } from './order.service';
import { OrderDao } from '@/core/dao/order-dao';
import { OFFERABLE_SO_SQL } from '@/core/dao/offerable-order';

const CONTRACT = `0x${'cc'.repeat(20)}`;

const fakeLocks = () => {
  const held = new Set<string>();
  return {
    setIfAbsent: jest.fn(async (key: string) => {
      if (held.has(key)) return false;
      held.add(key);
      return true;
    }),
    getCache: jest.fn(async () => undefined),
    setCache: jest.fn(async () => undefined),
  };
};

const serviceWith = (collaborators: Record<string, unknown>): OrderService =>
  Object.assign(Object.create(OrderService.prototype), {
    logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
    ...collaborators,
  }) as OrderService;

describe('forced recomputations are bounded (R21)', () => {
  it('PUT orders/best-listing recomputes once, then answers from the cache', async () => {
    const orderDao = { getCollectionBestListingCached: jest.fn(async () => null) };
    const service = serviceWith({ orderDao, cacheService: fakeLocks() });
    for (let i = 0; i < 5; i++) {
      await service.updateCollectionBestListingToCache(CONTRACT, `${ActiveChainConfig.id}`, { force: true });
    }
    const forced = orderDao.getCollectionBestListingCached.mock.calls.filter((c: any[]) => c[2] === true);
    expect(forced).toHaveLength(1);
  });

  it('PUT orders/best-listing refuses a missing or foreign contract / chain', async () => {
    const service = serviceWith({ orderDao: {}, cacheService: fakeLocks() });
    await expect(service.updateCollectionBestListingToCache(undefined, undefined)).rejects.toThrow();
    await expect(service.updateCollectionBestListingToCache(CONTRACT, '1')).rejects.toThrow();
  });

  it('getBestCollectionOffer(force) rebuilds once per window and only reads unexpired offers', async () => {
    const collection = {
      id: 'c1',
      slug: 's',
      contractAddress: CONTRACT,
      chainId: ActiveChainConfig.id,
      save: jest.fn(async () => undefined),
    };
    const seaportOrderRepository = { findOne: jest.fn(async () => null) };
    // review 2 (S4): the best offer is picked by one SQL statement ranking by
    // net-to-seller (core/order-shape/net-price.ts), then read by id
    const sequelizeInstance = { query: jest.fn(async () => []) };
    // second review S6: the one implementation is OrderDao's; OrderService
    // (GET orders/collection-offer) delegates to it
    const orderDao = Object.assign(Object.create(OrderDao.prototype), {
      logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      cacheService: fakeLocks(),
      collectionRepository: { findOne: jest.fn(async () => collection) },
      seaportOrderRepository,
      sequelizeInstance,
    });
    const service = { logger: orderDao.logger, getBestCollectionOffer: (slug: string, force: boolean) => serviceWith({ orderDao }).getBestCollectionOffer(slug, force) };
    for (let i = 0; i < 5; i++) await service.getBestCollectionOffer('s', true);
    // the cache is empty in this test, so every call reads the database, but
    // only the first one ran as a forced rebuild
    const debugCalls = (service as any).logger.debug.mock.calls.filter(([m]) => /isForce:true/.test(m));
    expect(debugCalls).toHaveLength(1);
    const [sql, options] = sequelizeInstance.query.mock.calls[0] as unknown as [string, any];
    // review 4 (U4): the end time is part of THE offerable definition
    // (core/dao/offerable-order.ts), compared with the database clock
    expect(sql).toContain(OFFERABLE_SO_SQL);
    expect(OFFERABLE_SO_SQL).toMatch(/"so"\."end_time" > EXTRACT\(EPOCH FROM now\(\)\)/);
    // U13: the token in both stored forms
    expect(options.replacements).toMatchObject({ tokenLower: CONTRACT });
  });
});
