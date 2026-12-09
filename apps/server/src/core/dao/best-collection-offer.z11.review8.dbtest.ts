import { randomBytes, randomUUID } from 'crypto';
import { ethers } from 'ethers';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Collection, SeaportOrder, SeaportOrderAsset } from '@/model/entities';
import { connectTestDb, deleteOrders, findUnusedAsset } from '@/test-support/db';
import { OrderState } from '@/core/order-state/order-state';
import { OrderDao, bestCollectionOfferCacheKey } from '@/core/dao/order-dao';
import { StateStoreUnavailableError } from '@/common/cache/redis-errors';
import { TransientRpcError } from '@/common/utils/poller-retry';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

/**
 * Review 8 Z11 / Z12(a), class rule A2 ("an infrastructure error never
 * changes order state or derived pointers"; specs/OrderLifecycle.tla S10,
 * "infraNoVerdict").
 *
 * As found, OrderDao.getBestCollectionOffer caught the re-check's failure as
 * "unknown" (state Redis down: the throttle key of `revalidateThrottled`; RPC
 * failing), skipped every candidate, set
 * collections.best_collection_offer_order_id NULL and cached `none`; its
 * outer catch-all answered 200 `none` for any error, and `force=true`
 * swallowed the failure of the force key. It also wrote the force key before
 * checking that the slug exists (Z12a: any string became a state-store key).
 */
const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;
const WETH = '0x4200000000000000000000000000000000000006';
const E = 10n ** 18n;
const BIG = 1_000_000n;

describe('best collection offer under an infrastructure failure (Z11, A2)', () => {
  let sequelize: Sequelize;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  let slug: string;
  let before: string | null;
  const created: string[] = [];
  const cache = new Map<string, unknown>();
  const stateKeys: string[] = [];

  /** `revalidate`: what the chain re-check does; `setIfAbsent`: the state store */
  const dao = (options: {
    revalidate?: (id: string) => Promise<OrderState | null>;
    setIfAbsent?: (key: string) => Promise<boolean>;
  }): any =>
    Object.assign(Object.create(OrderDao.prototype), {
      logger: { debug: () => undefined, warn: () => undefined, error: () => undefined },
      collectionRepository: Collection,
      seaportOrderRepository: SeaportOrder,
      sequelizeInstance: sequelize,
      cacheService: {
        setIfAbsent: async (key: string) => {
          stateKeys.push(key);
          return options.setIfAbsent ? options.setIfAbsent(key) : true;
        },
      },
      responseCache: {
        getCache: async (k: string) => cache.get(k),
        setCache: async (k: string, v: unknown) => void cache.set(k, JSON.parse(JSON.stringify(v))),
        delCache: async (k: string) => void cache.delete(k),
      },
      orderStateService: {
        revalidateThrottled: options.revalidate ?? (async () => OrderState.ACTIVE),
      },
    });

  const pointer = async () =>
    (
      (await sequelize.query(
        `SELECT best_collection_offer_order_id AS id FROM collections WHERE slug = :slug`,
        { replacements: { slug }, type: QueryTypes.SELECT },
      )) as { id: string | null }[]
    )[0].id;

  const insertCollectionOffer = async (offered: bigint) => {
    const now = Math.floor(Date.now() / 1000);
    const price = Number(offered) / 1e18;
    const order = await SeaportOrder.create({
      id: randomUUID(),
      offerer: hex(20),
      signature: hex(65),
      hash: hex(32),
      category: 'offer',
      offerType: 'Collection',
      orderType: 1,
      startTime: now - 60,
      endTime: now + 3600,
      status: 'active',
      isFillable: true,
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
      itemIndex: 0,
      itemType: 1,
      token: WETH,
      identifierOrCriteria: '0',
      startAmount: offered.toString(),
      endAmount: offered.toString(),
      availableAmount: offered.toString(),
    });
    await SeaportOrderAsset.create({
      id: randomUUID(),
      seaportOrderId: order.id,
      side: 1,
      itemIndex: 0,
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
  });

  afterEach(async () => {
    await deleteOrders(sequelize, created.splice(0));
    cache.clear();
    stateKeys.splice(0);
    await sequelize.query(
      `UPDATE collections SET best_collection_offer_order_id = :before WHERE slug = :slug`,
      { replacements: { slug, before } },
    );
  });

  afterAll(() => sequelize.close());

  /** a stored best offer: the pointer set by an earlier, healthy read */
  const healthyBest = async () => {
    const best = await insertCollectionOffer(BIG * E);
    expect((await dao({}).getBestCollectionOffer(slug, false)).bestSeaportOrder?.id).toBe(best.id);
    expect(await pointer()).toBe(best.id);
    cache.clear();
    return best;
  };

  for (const [what, error] of [
    ['the state store is down (throttle key of the re-check)', () => new StateStoreUnavailableError('setIfAbsent', new Error('Connection is closed.'))],
    ['the RPC endpoint fails (the re-check could not read the chain)', () => new TransientRpcError('eth_call balanceOf: timeout')],
  ] as const) {
    it(`${what}: 503, the pointer is kept, "none" is not cached`, async () => {
      const best = await healthyBest();
      const failing = dao({ revalidate: async () => { throw error(); } });
      await expect(failing.getBestCollectionOffer(slug, false)).rejects.toMatchObject({ status: 503 });
      expect(await pointer()).toBe(best.id);
      expect(cache.get(bestCollectionOfferCacheKey(slug))).toBeUndefined();
    });
  }

  it('force=true with the state store down: 503 (as found: 200 with no best offer), the pointer is kept', async () => {
    const best = await healthyBest();
    const failing = dao({
      setIfAbsent: async () => {
        throw new StateStoreUnavailableError('setIfAbsent', new Error('Connection is closed.'));
      },
    });
    await expect(failing.getBestCollectionOffer(slug, true)).rejects.toMatchObject({ status: 503 });
    expect(await pointer()).toBe(best.id);
    expect(cache.get(bestCollectionOfferCacheKey(slug))).toBeUndefined();
  });

  it('Z12(a): an unknown slug is 404 and writes no state-store key, also with force=true', async () => {
    const unknown = `no-such-collection-${randomUUID()}`;
    await expect(dao({}).getBestCollectionOffer(unknown, true)).rejects.toMatchObject({ status: 404 });
    await expect(dao({}).getBestCollectionOffer(unknown, false)).rejects.toMatchObject({ status: 404 });
    expect(stateKeys).toEqual([]);
  });

  it('a re-check that says "not payable" is still a verdict: the next candidate, or none', async () => {
    const unpayable = await insertCollectionOffer(BIG * 2n * E);
    const open = await insertCollectionOffer(BIG * E);
    const best = await dao({
      revalidate: async (id) => (id === unpayable.id ? OrderState.UNFUNDED : OrderState.ACTIVE),
    }).getBestCollectionOffer(slug, false);
    expect(best.bestSeaportOrder?.id).toBe(open.id);
  });
});
