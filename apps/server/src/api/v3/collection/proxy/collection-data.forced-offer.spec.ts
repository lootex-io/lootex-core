/**
 * Review 4 (W8 handoff H2): `GET collections/:slug` ran
 * `getBestCollectionOffer(slug, true)` — forced, un-awaited — after the
 * awaited non-forced call, on every request: a full recompute (chain reads)
 * for any visitor, beyond the route's declared write list.
 */
import { CollectionDataService } from './collection-data.service';

declare const describe: any, it: any, expect: any;

describe('GET collections/:slug best collection offer (W8 H2)', () => {
  it('one best-collection-offer call per request, never forced', async () => {
    const calls: unknown[][] = [];
    const collection = {
      id: 'c1',
      slug: 's',
      chainId: 1868,
      contractAddress: '0x00000000000000000000000000000000000000cc',
    };
    const service = Object.assign(Object.create(CollectionDataService.prototype), {
      logger: { debug: () => 0 },
      collectionService: {
        getCollectionBySlug: async () => collection,
        getRandomAssets: async () => [],
        getCollectionPriceSymbol: async () => 'ETH',
        getCacheTotalOwnersByCollectionId: async () => 0,
        getCacheTotalItemsByCollectionId: async () => 0,
        totalVolume: async () => 0,
        totalTradingCount: async () => 0,
        getCollectionListingPercents: async () => [],
        getCollectionBestListingFromCache: async () => null,
      },
      collectionDao: { getCollectionOrderStatistic: async () => ({}) },
      contractService: { getContractType: async () => 'ERC721' },
      orderService: {
        getBestCollectionOffer: async (...args: unknown[]) => {
          calls.push(args);
          return null;
        },
      },
      collectionTradingBoardOneDayRepository: { findOne: async () => null },
    }) as CollectionDataService;
    await service.getCollectionInfo({ slug: 's' } as any);
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toEqual([['s']]);
  });
});
