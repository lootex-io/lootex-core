import { randomBytes, randomUUID } from 'crypto';
import { ethers } from 'ethers';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Collection, SeaportOrder, SeaportOrderAsset } from '@/model/entities';
import { connectTestDb, deleteOrders, findUnusedAsset } from '@/test-support/db';
import { OrderState } from '@/core/order-state/order-state';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

/**
 * Second review S6: the best collection offer shown on the collection pages,
 * the trading board and explore. Decision 8: never an expired offer, never
 * one whose bidder can not pay (re-checked on chain), never a stale cached
 * one. `CollectionService.getBestCollectionOffer` (removed) skipped the end
 * time and the chain re-check and cached for 7 days.
 *
 * BEST_COLLECTION_OFFER_IMPL=collection-service runs the scenario against the
 * removed implementation (how the RED run was made); the default is the one
 * implementation, OrderDao.getBestCollectionOffer.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const impl = (): ((self: any, slug: string) => Promise<any>) => {
  if (process.env.BEST_COLLECTION_OFFER_IMPL === 'collection-service') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CollectionService } = require('@/api/v3/collection/collection.service');
    return (self, slug) => CollectionService.prototype.getBestCollectionOffer.call(self, slug);
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { OrderDao } = require('@/core/dao/order-dao');
  return (self, slug) => OrderDao.prototype.getBestCollectionOffer.call(self, slug);
};

const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;
const WETH = '0x4200000000000000000000000000000000000006';
const E = 10n ** 18n;

describe('best collection offer: open, payable, fresh (S6, decision 8)', () => {
  let sequelize: Sequelize;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  let slug: string;
  let wethCurrencyId: string | null;
  let before: string | null;
  const created: string[] = [];
  /** what the chain re-check says per order id (default: active) */
  const chainSays = new Map<string, OrderState>();
  const cache = new Map<string, unknown>();

  const self = () => ({
    logger: { debug: () => undefined, warn: () => undefined, error: (e: unknown) => console.error(e) },
    collectionRepository: Collection,
    seaportOrderRepository: SeaportOrder,
    sequelizeInstance: sequelize,
    cacheService: {
      getCache: async (k: string) => cache.get(k),
      setCache: async (k: string, v: unknown) => void cache.set(k, JSON.parse(JSON.stringify(v))),
      setIfAbsent: async () => true,
      delCache: async (k: string) => void cache.delete(k),
    },
    // review 7, Y1: the best collection offer is cached in the cache store
    // (OrderDao.responseCache); the same map, so "a cached best offer that
    // has expired since" still reads a cached value
    responseCache: {
      getCache: async (k: string) => cache.get(k),
      setCache: async (k: string, v: unknown) => void cache.set(k, JSON.parse(JSON.stringify(v))),
      delCache: async (k: string) => void cache.delete(k),
    },
    orderStateService: {
      revalidateThrottled: async (id: string) => {
        const state = chainSays.get(id) ?? OrderState.ACTIVE;
        if (state !== OrderState.ACTIVE) {
          await sequelize.query(
            `UPDATE seaport_order SET status = :state, is_fillable = false WHERE id = :id`,
            { replacements: { id, state } },
          );
        }
        return state;
      },
    },
  });

  const insertCollectionOffer = async (
    offered: bigint,
    options: { endTime?: number; status?: 'active' | 'unfunded' } = {},
  ) => {
    const now = Math.floor(Date.now() / 1000);
    const price = Number(offered) / 1e18;
    const status = options.status ?? 'active';
    const order = await SeaportOrder.create({
      id: randomUUID(),
      offerer: hex(20),
      signature: hex(65),
      hash: hex(32),
      category: 'offer',
      offerType: 'Collection',
      orderType: 1,
      startTime: now - 60,
      endTime: options.endTime ?? now + 3600,
      status,
      isFillable: status === 'active',
      isCancelled: false,
      isExpired: false,
      isValidated: false,
      totalOriginalConsiderationItems: 1,
      zone: hex(20),
      zoneHash: hex(32),
      counter: '0',
      conduitKey: hex(32),
      salt: hex(32),
      exchangeAddress: hex(20),
      chainId: asset.chainId,
      price,
      perPrice: price,
    });
    created.push(order.id);
    await SeaportOrderAsset.create({
      id: randomUUID(),
      seaportOrderId: order.id,
      side: 0,
      itemIndex: 0, // review 7 Y2: every stored order carries item_index (offerable-order.ts)
      itemType: 1,
      token: WETH,
      identifierOrCriteria: '0',
      startAmount: offered.toString(),
      endAmount: offered.toString(),
      availableAmount: offered.toString(),
      currencyId: wethCurrencyId,
    });
    await SeaportOrderAsset.create({
      id: randomUUID(),
      seaportOrderId: order.id,
      side: 1,
      itemIndex: 0, // review 7 Y2: every stored order carries item_index (offerable-order.ts)
      itemType: 4,
      token: ethers.utils.getAddress(asset.contractAddress),
      identifierOrCriteria: '0',
      startAmount: '1',
      endAmount: '1',
      availableAmount: '1',
      recipient: hex(20),
    });
    return order;
  };

  beforeAll(async () => {
    sequelize = await connectTestDb();
    asset = await findUnusedAsset(sequelize);
    const [collection] = (await sequelize.query(
      `SELECT slug, best_collection_offer_order_id AS "before" FROM collections
        WHERE contract_address = :contract AND chain_id = :chainId LIMIT 1`,
      {
        replacements: { contract: asset.contractAddress.toLowerCase(), chainId: asset.chainId },
        type: QueryTypes.SELECT,
      },
    )) as { slug: string; before: string | null }[];
    slug = collection.slug;
    before = collection.before;
    const [currency] = (await sequelize.query(
      `SELECT c.id FROM currency c JOIN blockchain b ON b.id = c.blockchain_id
        WHERE lower(convert_from(c.address, 'utf8')) = :weth AND b.chain_id = :chainId LIMIT 1`,
      { replacements: { weth: WETH, chainId: asset.chainId }, type: QueryTypes.SELECT },
    )) as { id: string }[];
    wethCurrencyId = currency?.id ?? null;
  });

  afterEach(async () => {
    await deleteOrders(sequelize, created.splice(0));
    chainSays.clear();
    cache.clear();
    await sequelize.query(
      `UPDATE collections SET best_collection_offer_order_id = :before WHERE slug = :slug`,
      { replacements: { slug, before } },
    );
  });

  afterAll(() => sequelize.close());

  // far above anything the e2e suite offers, so the test's offers are the top ones
  const BIG = 1_000_000n;

  it('an expired offer, however high, is not the best offer', async () => {
    const expired = await insertCollectionOffer(BIG * 3n * E, { endTime: Math.floor(Date.now() / 1000) - 10 });
    const open = await insertCollectionOffer(BIG * E);
    const best = await impl()(self(), slug);
    expect(best.bestSeaportOrder?.id).not.toBe(expired.id);
    expect(best.bestSeaportOrder?.id).toBe(open.id);
  });

  it('an offer whose bidder can not pay (re-checked on chain) is not the best offer', async () => {
    const unpayable = await insertCollectionOffer(BIG * 3n * E);
    const alreadyUnfunded = await insertCollectionOffer(BIG * 2n * E, { status: 'unfunded' });
    const open = await insertCollectionOffer(BIG * E);
    chainSays.set(unpayable.id, OrderState.UNFUNDED);
    const best = await impl()(self(), slug);
    expect([unpayable.id, alreadyUnfunded.id]).not.toContain(best.bestSeaportOrder?.id);
    expect(best.bestSeaportOrder?.id).toBe(open.id);
  });

  it('a cached best offer that has expired since is not served', async () => {
    const soon = Math.floor(Date.now() / 1000) + 2;
    const shortLived = await insertCollectionOffer(BIG * 3n * E, { endTime: soon });
    const open = await insertCollectionOffer(BIG * E);
    expect((await impl()(self(), slug)).bestSeaportOrder?.id).toBe(shortLived.id);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await impl()(self(), slug)).bestSeaportOrder?.id).toBe(open.id);
  });
});
