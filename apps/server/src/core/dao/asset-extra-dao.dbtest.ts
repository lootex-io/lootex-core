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
import {
  connectTestDb,
  deleteOrders,
  findUnusedAsset,
  insertListing,
  sleep,
  storedBestListingId,
} from '@/test-support/db';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

// ASSET_EXTRA_DAO=<module> runs the same scenarios against another
// implementation (used once to show F8 on the code as found).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { AssetExtraDao } = require(
  process.env.ASSET_EXTRA_DAO ?? '@/core/dao/asset-extra-dao',
);

describe('AssetExtraDao best listing (F8, decision 8)', () => {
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
    await dao.updateAssetExtraBestOrderByAssetId(asset.assetId);
  });

  afterAll(() => sequelize.close());

  /**
   * F8. A recompute that started while the asset had no listing must not
   * erase a listing that appears before the recompute writes.
   *
   * The interleaving is forced with a row lock on asset_extra: the recompute
   * is started first, the listing is committed (with the lock) second.
   */
  it('a recompute overlapping a new listing does not leave the asset without a best listing', async () => {
    await dao.updateAssetExtraBestOrderByAssetId(asset.assetId);
    expect(await storedBestListingId(sequelize, asset.assetId)).toBeNull();

    const creation = await sequelize.transaction();
    await sequelize.query(
      `SELECT id FROM asset_extra WHERE asset_id = :assetId FOR UPDATE`,
      { replacements: { assetId: asset.assetId }, transaction: creation },
    );
    const recompute = dao.updateAssetExtraBestOrderByAssetId(asset.assetId);
    await sleep(500); // it has read what it is going to read, or is waiting

    const listing = await insertListing(asset, { transaction: creation });
    created.push(listing.id);
    await creation.commit();
    await recompute;

    expect(await storedBestListingId(sequelize, asset.assetId)).toBe(
      listing.id,
    );
  });

  it('picks the cheapest active, unexpired listing', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expensive = await insertListing(asset, { perPrice: 3 });
    const cheap = await insertListing(asset, { perPrice: 2 });
    const cheaperButExpired = await insertListing(asset, {
      perPrice: 1,
      endTime: now - 1,
    });
    created.push(expensive.id, cheap.id, cheaperButExpired.id);

    await dao.updateAssetExtraBestOrderByAssetId(asset.assetId);
    expect(await storedBestListingId(sequelize, asset.assetId)).toBe(cheap.id);

    // the collection floor uses the same definition: nothing dearer than
    // this asset's best listing, and never the expired one
    const floorId = await dao.findCollectionBestListingId(
      asset.contractAddress,
      asset.chainId,
    );
    expect(floorId).not.toBe(cheaperButExpired.id);
    const [{ perPrice: floor }] = (await sequelize.query(
      `SELECT per_price AS "perPrice" FROM seaport_order WHERE id = :floorId`,
      { replacements: { floorId }, type: QueryTypes.SELECT },
    )) as { perPrice: number }[];
    expect(floor).toBeLessThanOrEqual(2);
  });
});
