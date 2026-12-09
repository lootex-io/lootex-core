import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { AssetExtra, Asset, Collection, Contract, SeaportOrder, SeaportOrderAsset } from '@/model/entities';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import { AssetService } from '@/api/v3/asset/asset.service';
import { ExploreCoreService } from '@/api/v3/explore/explore-core.service';
import { offerableSql } from './offerable-order';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * Review 4, U4: reads that follow a stored best-order pointer
 * (`asset_extra.best_listing_order_id`) show the order only while it is
 * offerable (core/dao/offerable-order.ts): the pointer is recomputed by the
 * 30 s cron, a read in between must not show a marked / expired order. The
 * `offerableWhere(…, alias)` includes run on PostgreSQL with the include
 * alias.
 */
describe('offerable includes on stored best-order pointers (U4)', () => {
  let sequelize: Sequelize;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  let previous: string | null;
  const created: string[] = [];

  const setPointer = (id: string | null) =>
    sequelize.query(`UPDATE asset_extra SET best_listing_order_id = :id WHERE asset_id = :assetId`, {
      replacements: { id, assetId: asset.assetId },
    });

  beforeAll(async () => {
    sequelize = await connectTestDb();
    void [Asset, Collection, Contract, SeaportOrderAsset];
    asset = await findUnusedAsset(sequelize);
    const [row] = (await sequelize.query(
      `SELECT best_listing_order_id AS id FROM asset_extra WHERE asset_id = :assetId`,
      { replacements: { assetId: asset.assetId }, type: QueryTypes.SELECT },
    )) as { id: string | null }[];
    previous = row?.id ?? null;
  });
  afterAll(async () => {
    await setPointer(previous);
    await deleteOrders(sequelize, created);
    await sequelize.close();
  });

  const assetService = () =>
    Object.assign(Object.create(AssetService.prototype), {
      assetExtraRepository: AssetExtra,
    }) as AssetService;
  const exploreCore = () =>
    Object.assign(Object.create(ExploreCoreService.prototype), {
      logger: { error: () => 0 },
      assetExtraRepository: AssetExtra,
      orderService: {
        getBestCollectionOffer: async () => null,
        getCollectionBestListingFromCache: async () => null,
      },
    }) as ExploreCoreService;

  it('a pointer to an offerable listing is shown, to a marked or expired one not', async () => {
    const good = await insertListing(asset);
    const marked = await insertListing(asset);
    const expired = await insertListing(asset, { endTime: Math.floor(Date.now() / 1000) - 10 });
    created.push(good.id, marked.id, expired.id);
    await sequelize.query(`UPDATE seaport_order SET shape_failing = true WHERE id = :id`, {
      replacements: { id: marked.id },
    });

    const shown = async () => {
      const info: any = await assetService().getAssetsOrderInfo([asset.assetId]);
      const rows: any[] = await exploreCore().findAssetsByIds([asset.assetId]);
      return [info[asset.assetId].listing?.hash ?? null, rows[0]?.bestListingOrder?.id ?? null];
    };

    await setPointer(good.id);
    const [hash, id] = await shown();
    expect(hash).not.toBeNull();
    expect(id).toBe(good.id);
    for (const order of [marked, expired]) {
      await setPointer(order.id);
      expect(await shown()).toEqual([null, null]);
    }
  });

  it('offerableSql under an alias is valid SQL', async () => {
    const [row] = (await sequelize.query(
      `SELECT count(*)::int AS n FROM seaport_order o WHERE ${offerableSql('o')}`,
      { type: QueryTypes.SELECT },
    )) as { n: number }[];
    expect(row.n).toBeGreaterThanOrEqual(0);
    void SeaportOrder;
  });
});
