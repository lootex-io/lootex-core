/**
 * Review 4, U13 / U4 against Postgres: `seaport_order_asset.token` holds the
 * text an order was posted with — lower-case (the canonical form) or, in
 * older rows, checksummed. Reads compared one form only:
 *   - OrderDao.getBestCollectionOffer ranked a lower-case collection offer
 *     best, then re-read it with `token = getAddress(x)` and found nothing:
 *     no best offer shown and best_collection_offer_order_id cleared;
 *   - GET orders `contractAddress` / the collection counts matched only the
 *     checksummed form;
 * and the "fillable" reads use THE offerable definition (an active order
 * past its end time is not listed).
 */
import { randomBytes, randomUUID } from 'crypto';
import { getAddress } from 'ethers/lib/utils';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Collection, SeaportOrder, SeaportOrderAsset } from '@/model/entities';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import { OrderDao } from '@/core/dao/order-dao';
import { Category } from '@/api/v3/order/order.interface';
import { OrderService } from '@/api/v3/order/order.service';

const hexAddress = () => `0x${randomBytes(20).toString('hex')}`;
const silent = () => ({ debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() });

describe('token addresses in both stored forms (U13) and offerable reads (U4)', () => {
  let sequelize: Sequelize;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];
  const collections: string[] = [];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    asset = await findUnusedAsset(sequelize);
  });

  afterAll(async () => {
    if (collections.length) {
      await sequelize.query(`DELETE FROM collections WHERE id IN (:ids)`, {
        replacements: { ids: collections },
      });
    }
    await deleteOrders(sequelize, created);
    await sequelize.close();
  });

  /**
   * A row stored before the lower-casing (checksummed token). Where W4's
   * lower-case CHECK is already in the database such a row can no longer be
   * written: the row is then stored lower-case, and only the request-side
   * forms (lower / checksummed / upper input) are exercised.
   */
  const setLegacyToken = async (ids: string[], contract: string) => {
    try {
      await setToken(ids, getAddress(contract));
    } catch (error) {
      if (!/check constraint|violates/i.test(String((error as Error)?.message))) throw error;
      await setToken(ids, contract);
    }
  };
  const setToken = (ids: string[], token: string) =>
    sequelize.query(
      `UPDATE seaport_order_asset SET token = convert_to(:token, 'utf8') WHERE seaport_order_id IN (:ids) AND item_type >= 2`,
      { replacements: { token, ids } },
    );

  /** an open collection offer: WETH-like currency offered (side 0), NFT criteria item (side 1) */
  const collectionOffer = async (token: string, perPrice: number) => {
    const order = await insertListing(asset, { perPrice });
    created.push(order.id);
    await sequelize.query(
      `UPDATE seaport_order SET category = 'offer', offer_type = 'Collection' WHERE id = :id;
       UPDATE seaport_order_asset SET side = 1, item_type = 4, asset_id = NULL,
              token = convert_to(:token, 'utf8'), identifier_or_criteria = convert_to('0', 'utf8')
        WHERE seaport_order_id = :id`,
      { replacements: { id: order.id, token } },
    );
    await SeaportOrderAsset.create({
      id: randomUUID(),
      seaportOrderId: order.id,
      side: 0,
      itemIndex: 0, // review 7 Y2: every stored order carries item_index (offerable-order.ts)
      itemType: 1,
      token: hexAddress(),
      identifierOrCriteria: '0',
      startAmount: '1000',
      endAmount: '1000',
      availableAmount: '1000',
    } as any);
    return order;
  };

  it('getBestCollectionOffer finds a collection offer stored with a lower-case token', async () => {
    const contract = hexAddress(); // lower-case
    const collection = await Collection.create({
      id: randomUUID(),
      contractAddress: contract,
      chainId: asset.chainId,
      name: 'u13',
      slug: `u13-${contract}`,
    } as any);
    collections.push(collection.id);
    const offer = await collectionOffer(contract, 5);

    const dao = Object.assign(Object.create(OrderDao.prototype), {
      logger: silent(),
      cacheService: {
        setIfAbsent: jest.fn(async () => true),
        getCache: jest.fn(async () => undefined),
        setCache: jest.fn(async () => undefined),
      },
      collectionRepository: Collection,
      seaportOrderRepository: SeaportOrder,
      sequelizeInstance: sequelize,
      orderStateService: { revalidateThrottled: jest.fn(async () => null) },
    }) as OrderDao;

    const best = await dao.getBestCollectionOffer(collection.slug, false);
    expect(best.hasBestCollectionOrder).toBe(true);
    expect(best.bestSeaportOrder?.id).toBe(offer.id);
    const [row] = (await sequelize.query(
      `SELECT best_collection_offer_order_id AS id FROM collections WHERE id = :id`,
      { replacements: { id: collection.id }, type: QueryTypes.SELECT },
    )) as { id: string }[];
    expect(row.id).toBe(offer.id);

    // past its end time: not offerable any more, so not the best offer
    await sequelize.query(`UPDATE seaport_order SET end_time = 1 WHERE id = :id`, {
      replacements: { id: offer.id },
    });
    expect((await dao.getBestCollectionOffer(collection.slug, false)).hasBestCollectionOrder).toBe(false);
  });

  const orderService = () =>
    Object.assign(Object.create(OrderService.prototype), {
      logger: silent(),
      sequelizeInstance: sequelize,
      seaportOrderRepository: SeaportOrder,
      orderStateService: { revalidateThrottled: jest.fn(async () => null) },
      parseOrderResponse: async (order: SeaportOrder) => ({ id: order.id }),
    }) as OrderService;

  it('GET orders and the collection counts match both stored forms, offerable only', async () => {
    const contract = hexAddress();
    const lower = await insertListing(asset);
    const checksummed = await insertListing(asset);
    const expired = await insertListing(asset);
    created.push(lower.id, checksummed.id, expired.id);
    await setToken([lower.id, expired.id], contract);
    await setLegacyToken([checksummed.id], contract);
    // active in the database, past its end time (the expiry sweep has not run)
    await sequelize.query(`UPDATE seaport_order SET end_time = 1 WHERE id = :id`, {
      replacements: { id: expired.id },
    });

    const service = orderService();
    for (const asked of [contract, getAddress(contract), contract.toUpperCase().replace('0X', '0x')]) {
      const { orders, count } = await service.getOrder({
        limit: 20,
        page: 1,
        contractAddress: asked,
        tokenId: asset.tokenId,
        category: Category.LISTING,
      } as any);
      expect(orders.map((o: any) => o.id).sort()).toEqual([lower.id, checksummed.id].sort());
      expect(count).toBe(2);
    }
    expect(
      await service.getCollectionCurrentListing(contract, `${asset.chainId}`),
    ).toBe(2);

    // isFillable=false: the others (here: the expired one)
    const { orders: notFillable } = await service.getOrder({
      limit: 20,
      page: 1,
      contractAddress: contract,
      tokenId: asset.tokenId,
      category: Category.LISTING,
      isFillable: false,
    } as any);
    expect(notFillable.map((o: any) => o.id)).toEqual([expired.id]);
  });

  it('PUT orders/disable with a contract disables the maker\'s orders stored in either form', async () => {
    const contract = hexAddress();
    const lower = await insertListing(asset);
    const checksummed = await insertListing(asset);
    created.push(lower.id, checksummed.id);
    await setToken([lower.id], contract);
    await setLegacyToken([checksummed.id], contract);
    const maker = hexAddress();
    await sequelize.query(`UPDATE seaport_order SET offerer = convert_to(:maker, 'utf8') WHERE id IN (:ids)`, {
      replacements: { maker, ids: [lower.id, checksummed.id] },
    });
    const disable = jest.fn(async (ids: string[]) => ids.map((id) => ({ id })));
    const service = Object.assign(orderService(), {
      walletRepository: { findAll: jest.fn(async () => [{ address: maker }]) },
      orderStateService: { disable },
    }) as OrderService;

    const result = await service.disableOrder('account', { contractAddress: getAddress(contract) } as any);
    expect(result.map((o: any) => o.id).sort()).toEqual([lower.id, checksummed.id].sort());
  });
});
