import { randomBytes, randomUUID } from 'crypto';
import { ethers } from 'ethers';
import { Sequelize } from 'sequelize-typescript';
import { Collection, SeaportOrder, SeaportOrderAsset } from '@/model/entities';
import { connectTestDb, deleteOrders, findUnusedAsset } from '@/test-support/db';
import { CollectionDao } from './collection-dao';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

/**
 * Review 3, T18 (Gemini): `CollectionDao.getCollectionOrderStatistic` (the
 * collection page's "best offer") took the highest GROSS per_price, so an
 * offer whose own fee items eat its price outranked a better one. It is now
 * ranked by what the seller nets (OFFER_NET_PER_UNIT_SQL), like the asset's
 * best offer.
 */
const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;
const WETH = '0x4200000000000000000000000000000000000006';
const E = 10n ** 18n;
// far above anything the e2e suite offers, so these are the top offers
const BIG = 1_000_000n;

describe('collection statistic: best offer by net-to-seller (T18)', () => {
  let sequelize: Sequelize;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];

  const dao = () =>
    Object.assign(Object.create(CollectionDao.prototype), {
      seaportOrderRepository: SeaportOrder,
      collectionRepository: Collection,
      sequelizeInstance: sequelize,
    }) as CollectionDao;

  /** an item offer of `offered` WETH whose own fee items take `fees` */
  const insertOffer = async (
    offered: bigint,
    fees: bigint,
  ) => {
    const now = Math.floor(Date.now() / 1000);
    const price = Number(offered) / 1e18;
    const order = await SeaportOrder.create({
      id: randomUUID(),
      offerer: hex(20),
      signature: hex(65),
      hash: hex(32),
      category: 'offer',
      orderType: 1,
      startTime: now - 60,
      endTime: now + 3600,
      status: 'active',
      isFillable: true,
      isCancelled: false,
      isExpired: false,
      isValidated: false,
      totalOriginalConsiderationItems: fees > 0n ? 2 : 1,
      zone: hex(20),
      zoneHash: hex(32),
      counter: '0',
      conduitKey: hex(32),
      salt: hex(32),
      exchangeAddress: hex(20),
      chainId: asset.chainId,
      price,
      perPrice: price,
    } as any);
    created.push(order.id);
    const nextIndex = [0, 0];
    const item = (side: number, itemType: number, token: string, amount: bigint, extra = {}) =>
      SeaportOrderAsset.create({
        id: randomUUID(),
        seaportOrderId: order.id,
        side,
        // review 7 Y2: every order POST orders stores carries item_index (offerable-order.ts)
        itemIndex: nextIndex[side]++,
        itemType,
        token,
        identifierOrCriteria: itemType === 2 ? asset.tokenId : '0',
        startAmount: amount.toString(),
        endAmount: amount.toString(),
        availableAmount: amount.toString(),
        ...extra,
      } as any);
    await item(0, 1, WETH, offered);
    await item(1, 2, ethers.utils.getAddress(asset.contractAddress), 1n, {
      recipient: hex(20),
      assetId: asset.assetId,
    });
    if (fees > 0n) await item(1, 1, WETH, fees, { recipient: hex(20) });
    return order;
  };

  beforeAll(async () => {
    sequelize = await connectTestDb();
    asset = await findUnusedAsset(sequelize);
  });
  afterEach(async () => {
    await deleteOrders(sequelize, created.splice(0));
  });
  afterAll(() => sequelize.close());

  it('a higher gross offer whose fees eat it does not outrank a better net one', async () => {
    // A: 3 BIG gross, 2.9 BIG of it is "fees" -> nets 0.1 BIG
    await insertOffer(3n * BIG * E, (29n * BIG * E) / 10n);
    // B: 2 BIG gross, no fees -> nets 2 BIG
    await insertOffer(2n * BIG * E, 0n);
    const stat = await dao().getCollectionOrderStatistic(
      asset.contractAddress,
      String(asset.chainId),
    );
    expect(Number(stat.bestOffer)).toBe(Number(2n * BIG));
  });
});

/**
 * Review 4, U13 / U4: the statistic counts in the database (it loaded every
 * fillable order), compares the contract address canonically (a checksummed
 * `token =` missed lowercase-stored rows), and counts only offerable orders
 * (core/dao/offerable-order.ts: active, unexpired, not shape-failing).
 */
describe('collection statistic: canonical address, offerable only (U13 / U4)', () => {
  let sequelize: Sequelize;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];

  const dao = () =>
    Object.assign(Object.create(CollectionDao.prototype), {
      seaportOrderRepository: SeaportOrder,
      collectionRepository: Collection,
      sequelizeInstance: sequelize,
    }) as CollectionDao;

  /** an ERC-721 listing of the asset whose NFT token is stored as `token` */
  const insertListing = async (token: string, opts: { endTime?: number } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const order = await SeaportOrder.create({
      id: randomUUID(),
      offerer: hex(20),
      signature: hex(65),
      hash: hex(32),
      category: 'listing',
      orderType: 0,
      startTime: now - 60,
      endTime: opts.endTime ?? now + 3600,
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
      price: 1,
      perPrice: 1,
    } as any);
    created.push(order.id);
    await SeaportOrderAsset.create({
      id: randomUUID(),
      seaportOrderId: order.id,
      side: 0,
      itemIndex: 0, // review 7 Y2: every stored order carries item_index (offerable-order.ts)
      itemType: 2,
      token,
      identifierOrCriteria: asset.tokenId,
      startAmount: '1',
      endAmount: '1',
      availableAmount: '1',
      assetId: asset.assetId,
    } as any);
    return order;
  };

  beforeAll(async () => {
    sequelize = await connectTestDb();
    asset = await findUnusedAsset(sequelize);
  });
  afterEach(async () => {
    await deleteOrders(sequelize, created.splice(0));
  });
  afterAll(() => sequelize.close());

  const listings = async (input: string) =>
    (await dao().getCollectionOrderStatistic(input, String(asset.chainId)))
      .currentListing;

  it('a lowercase-stored listing is counted whatever the case of the input', async () => {
    const lower = asset.contractAddress.toLowerCase();
    const mixed = ethers.utils.getAddress(lower);
    const before = await listings(lower);
    await insertListing(lower);
    expect(await listings(mixed)).toBe(before + 1);
    expect(await listings(lower)).toBe(before + 1);
    expect(await listings(lower.toUpperCase().replace('0X', '0x'))).toBe(before + 1);
  });

  it('expired and shape-failing listings are not counted', async () => {
    const lower = asset.contractAddress.toLowerCase();
    const before = await listings(lower);
    await insertListing(lower, { endTime: Math.floor(Date.now() / 1000) - 10 });
    const marked = await insertListing(lower);
    await sequelize.query(`UPDATE seaport_order SET shape_failing = true WHERE id = :id`, {
      replacements: { id: marked.id },
    });
    expect(await listings(lower)).toBe(before);
  });

  it('counts in one statement, no order rows loaded', async () => {
    const lower = asset.contractAddress.toLowerCase();
    let findAll = 0;
    const counted: CollectionDao = Object.assign(dao() as any, {
      seaportOrderRepository: {
        findAll: async () => {
          findAll += 1;
          return [];
        },
      },
    });
    await counted.getCollectionOrderStatistic(lower, String(asset.chainId));
    expect(findAll).toBe(0);
  });
});
