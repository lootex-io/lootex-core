import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { Collection, Contract } from '@/model/entities';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import { ExploreService } from './explore.service';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * Review 6, X23 (explore.service ~760, ~1120): the "sorted by the best
 * listing / offer / collection offer price" lists joined the order a stored
 * pointer names WITHOUT the offerable guard (core/dao/offerable-order.ts):
 * an asset whose stored best listing had expired (or was closed, or
 * quarantined, since the pointer was written) was ranked by that dead
 * order's price. Now the ranked half joins only an offerable order, and an
 * asset without one is in the other half. The collection-offer variant
 * named a table its second half did not join (a SQL error).
 */
describe('explore lists sorted by a best order use only offerable orders (X23)', () => {
  let sequelize: Sequelize;
  const created: string[] = [];
  const queries: { sql: string; rows: any[] }[] = [];
  const failures: string[] = [];
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  let saved: { id: string | null; price: number | null };

  const service = () =>
    Object.assign(Object.create(ExploreService.prototype), {
      logger: { debug: () => 0, error: () => 0, warn: () => 0, log: () => 0 },
      configService: { get: () => 'test' },
      collectionRepository: Collection,
      contractRepository: Contract,
      sequelizeInstance: {
        query: async (sql: string, options: any) => {
          try {
            const rows = await sequelize.query(sql, options);
            queries.push({ sql, rows: Array.isArray(rows) ? rows : [rows] });
            return rows;
          } catch (e: any) {
            failures.push(`${e.message} :: ${sql.slice(0, 300)}`);
            throw e;
          }
        },
      },
      exploreCoreService: {
        findAssetsByIds: async () => [],
        findAssetsSimpleByIds: async () => [],
      },
      traitService: {},
    }) as ExploreService;

  beforeAll(async () => {
    sequelize = await connectTestDb();
    asset = await findUnusedAsset(sequelize);
    const [row] = (await sequelize.query(
      `SELECT best_listing_order_id AS id, best_listing_per_price AS price FROM asset_extra WHERE asset_id = :assetId`,
      { replacements: { assetId: asset.assetId }, type: QueryTypes.SELECT },
    )) as { id: string | null; price: number | null }[];
    saved = row;
    // a listing that has ended (not offerable) is still the stored best listing
    const listing = await insertListing(asset, { perPrice: 0.000001, endTime: Math.floor(Date.now() / 1000) - 60 });
    created.push(listing.id);
    await sequelize.query(
      `UPDATE asset_extra SET best_listing_order_id = :id, best_listing_per_price = 0.000001 WHERE asset_id = :assetId`,
      { replacements: { id: listing.id, assetId: asset.assetId } },
    );
  });

  afterAll(async () => {
    await sequelize.query(
      `UPDATE asset_extra SET best_listing_order_id = :id, best_listing_per_price = :price WHERE asset_id = :assetId`,
      { replacements: { id: saved.id, price: saved.price, assetId: asset.assetId } },
    );
    await deleteOrders(sequelize, created);
    await sequelize.close();
  });

  const base = () => ({ chainId: `${asset.chainId}`, limit: 10000, page: 1, isCount: false }) as any;

  it('sortBy=bestListPrice: the asset is not ranked by its ended listing', async () => {
    queries.length = 0;
    await service().assetsSimple({ ...base(), sortBy: ['bestListPrice'] });
    expect(failures.splice(0)).toEqual([]);
    const ranked = queries.find((q) => /inner join seaport_order l_so/.test(q.sql) && !/count\(\*\)/.test(q.sql));
    expect(ranked).toBeDefined();
    expect(ranked!.rows.map((r) => r.id)).not.toContain(asset.assetId);
    const rest = queries.filter((q) => /NOT EXISTS \(SELECT 1 FROM seaport_order best_so/.test(q.sql) && !/count\(\*\)/.test(q.sql));
    if (rest.length > 0) {
      expect(rest.flatMap((q) => q.rows.map((r) => r.id))).toContain(asset.assetId);
    }
  });

  it('every best-order sort of every explore list runs on PostgreSQL', async () => {
    const [collection] = (await sequelize.query(`SELECT slug FROM collections WHERE id = (SELECT collection_id FROM asset_extra WHERE asset_id = :assetId)`, {
      replacements: { assetId: asset.assetId },
      type: QueryTypes.SELECT,
    })) as { slug: string }[];
    for (const sortBy of ['bestListPrice', '-bestListPrice', 'bestOfferPrice', '-bestOfferPrice', 'bestCollectionOfferPrice', '-bestCollectionOfferPrice']) {
      for (const filter of [base(), { ...base(), collectionSlugs: collection ? [collection.slug] : undefined }]) {
        for (const run of [
          () => service().assets({ ...filter, sortBy: [sortBy] }),
          () => service().assetsTest({ ...filter, sortBy: [sortBy] }),
          () => service().assetsSimple({ ...filter, sortBy: [sortBy] }),
        ]) {
          await run().catch((e: any) => failures.push(`${sortBy} threw: ${e?.message}`));
        }
      }
    }
    expect(failures.splice(0)).toEqual([]);
  });
});
