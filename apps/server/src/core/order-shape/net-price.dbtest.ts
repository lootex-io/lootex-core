import { randomBytes, randomUUID } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import {
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  Blockchain,
  Collection,
  SeaportOrder,
  SeaportOrderAsset,
} from '@/model/entities';
import { connectTestDb, deleteOrders, findUnusedAsset } from '@/test-support/db';
import { OFFER_NET_PER_UNIT_SQL } from './net-price';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

// ASSET_EXTRA_DAO=<module> runs the same scenario against another
// implementation (used to show S4 on the code as found).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { AssetExtraDao } = require(
  process.env.ASSET_EXTRA_DAO ?? '@/core/dao/asset-extra-dao',
);

const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;
const WETH = '0x4200000000000000000000000000000000000006';
const E = 10n ** 18n;

/** An active item offer on `asset`: `offered` WETH (wei), of which `fee` goes to a fee recipient. */
const insertOffer = async (
  asset: { assetId: string; tokenId: string; contractAddress: string; chainId: number },
  offered: bigint,
  fee: bigint,
  collectionOffer = false,
) => {
  const now = Math.floor(Date.now() / 1000);
  const price = Number(offered) / 1e18;
  const order = await SeaportOrder.create({
    id: randomUUID(),
    offerer: hex(20),
    signature: hex(65),
    hash: hex(32),
    category: 'offer',
    offerType: collectionOffer ? 'Collection' : 'Normal',
    orderType: 1,
    startTime: now - 60,
    endTime: now + 3600,
    status: 'active',
    isFillable: true,
    isCancelled: false,
    isExpired: false,
    isValidated: false,
    totalOriginalConsiderationItems: 2,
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
  const nextIndex = [0, 0];
  const item = (side: number, itemType: number, token: string, id: string, amount: bigint, extra = {}) =>
    SeaportOrderAsset.create({
      id: randomUUID(),
      seaportOrderId: order.id,
      side,
      // review 7 Y2: every order POST orders stores carries item_index (offerable-order.ts)
      itemIndex: nextIndex[side]++,
      itemType,
      token,
      identifierOrCriteria: id,
      startAmount: amount.toString(),
      endAmount: amount.toString(),
      availableAmount: amount.toString(),
      ...extra,
    });
  await item(0, 1, WETH, '0', offered);
  await item(1, collectionOffer ? 4 : 2, asset.contractAddress, collectionOffer ? '0' : asset.tokenId, 1n, {
    ...(collectionOffer ? {} : { assetId: asset.assetId }),
    recipient: hex(20),
  });
  if (fee > 0n) await item(1, 1, WETH, '0', fee, { recipient: hex(20) });
  return order;
};

describe('best offer = most to the seller, not the highest gross (review 2, S4)', () => {
  let sequelize: Sequelize;
  let dao: any;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    dao = new AssetExtraDao(
      Asset,
      AssetAsEthAccount,
      AssetExtra,
      Blockchain,
      Collection,
      SeaportOrder,
      SeaportOrderAsset,
      sequelize,
    );
    asset = await findUnusedAsset(sequelize);
  });

  afterEach(async () => {
    await deleteOrders(sequelize, created.splice(0));
    await dao.refreshBestOrders(asset.assetId);
  });

  afterAll(() => sequelize.close());

  it('a 100-WETH offer paying 100 WETH as "fee" loses to an honest 1-WETH offer', async () => {
    const bait = await insertOffer(asset, 100n * E, 100n * E - 1n);
    const honest = await insertOffer(asset, E, (E * 25n) / 1000n);
    created.push(bait.id, honest.id);

    await dao.refreshBestOrders(asset.assetId);
    const [row] = (await sequelize.query(
      `SELECT best_offer_order_id AS "id" FROM asset_extra WHERE asset_id = :assetId`,
      { replacements: { assetId: asset.assetId }, type: QueryTypes.SELECT },
    )) as { id: string }[];
    expect(row.id).toBe(honest.id);

    // the collection's best item offer uses the same key
    expect(await dao.findCollectionBestOfferId(asset.contractAddress, asset.chainId)).not.toBe(bait.id);
  });

  it('the SQL key is the gross per unit times (1 - fees / offered)', async () => {
    const order = await insertOffer(asset, 2n * E, E / 2n);
    created.push(order.id);
    const [{ net }] = (await sequelize.query(
      `SELECT ${OFFER_NET_PER_UNIT_SQL} AS net FROM seaport_order so WHERE so.id = :id`,
      { replacements: { id: order.id }, type: QueryTypes.SELECT },
    )) as { net: string }[];
    expect(Number(net)).toBeCloseTo(1.5, 6);
  });

  it('the best collection offer (OrderStateService.refreshBestCollectionOffer) uses the same key', async () => {
    const [collection] = (await sequelize.query(
      `SELECT id, best_collection_offer_order_id AS "before" FROM collections
        WHERE contract_address = :contract AND chain_id = :chainId LIMIT 1`,
      {
        replacements: { contract: asset.contractAddress.toLowerCase(), chainId: asset.chainId },
        type: QueryTypes.SELECT,
      },
    )) as { id: string; before: string | null }[];
    expect(collection).toBeDefined();
    const bait = await insertOffer(asset, 100n * E, 100n * E - 1n, true);
    const honest = await insertOffer(asset, E, 0n, true);
    created.push(bait.id, honest.id);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { OrderStateService } = require('@/core/order-state/order-state.service');
    const self = { sequelize, cacheService: { delCache: async () => undefined } };
    try {
      await OrderStateService.prototype.refreshBestCollectionOffer.call(
        self,
        asset.contractAddress,
        asset.chainId,
      );
      const [row] = (await sequelize.query(
        `SELECT best_collection_offer_order_id AS "id" FROM collections WHERE id = :id`,
        { replacements: { id: collection.id }, type: QueryTypes.SELECT },
      )) as { id: string }[];
      expect(row.id).toBe(honest.id);
    } finally {
      await sequelize.query(
        `UPDATE collections SET best_collection_offer_order_id = :before WHERE id = :id`,
        { replacements: { id: collection.id, before: collection.before } },
      );
    }
  });
});
