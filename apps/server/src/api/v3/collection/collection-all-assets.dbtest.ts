import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import {
  Account,
  Asset,
  AssetAsEthAccount,
  Collection,
  Contract,
  Currency,
  SeaportOrder,
  SeaportOrderAsset,
  Wallet,
} from '@/model/entities';
import {
  connectTestDb,
  deleteOrders,
  findUnusedAsset,
  insertListing,
} from '@/test-support/db';
import { CollectionService } from './collection.service';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * Review 3 (e2e 21 after the rebuild): `GET collections/:slug/all-assets`
 * answered 500 on EVERY request: the holders include carried a `limit`, so
 * Sequelize ran it as a separate query and failed to map its rows back
 * (`TypeError: Cannot read properties of undefined (reading 'push')` in
 * HasMany.get). The holders are now loaded per asset, bounded.
 */
describe('collection all-assets (review 3)', () => {
  let sequelize: Sequelize;
  let slug: string;

  const service = () =>
    Object.assign(Object.create(CollectionService.prototype), {
      logger: { debug: () => undefined, error: (e: unknown) => console.error(e) },
      collectionRepository: Collection,
      assetRepository: Asset,
      assetAsEthAccountRepository: AssetAsEthAccount,
    }) as CollectionService;

  beforeAll(async () => {
    sequelize = await connectTestDb();
    // keep the model imports used (the include chain needs them registered)
    void [Account, Contract, Currency, SeaportOrder, SeaportOrderAsset, Wallet];
    const [row] = (await sequelize.query(
      `SELECT c.slug FROM collections c
         JOIN asset_extra ae ON ae.collection_id = c.id
        GROUP BY c.slug ORDER BY count(*) DESC LIMIT 1`,
      { type: QueryTypes.SELECT },
    )) as { slug: string }[];
    slug = row.slug;
  });
  afterAll(() => sequelize.close());

  /**
   * Review 4, U4: the listings shown with each asset are the offerable ones
   * (core/dao/offerable-order.ts) — a listing the shape sweep marked, or one
   * past its end time, was served as fillable (the include filtered on
   * `isFillable` only).
   */
  it('shows offerable listings only (not shape-failing, not expired)', async () => {
    const asset = await findUnusedAsset(sequelize);
    const [col] = (await sequelize.query(
      `SELECT slug FROM collections WHERE contract_address = lower(:address) LIMIT 1`,
      { replacements: { address: asset.contractAddress }, type: QueryTypes.SELECT },
    )) as { slug: string }[];
    const good = await insertListing(asset);
    const marked = await insertListing(asset);
    const expired = await insertListing(asset, { endTime: Math.floor(Date.now() / 1000) - 10 });
    try {
      await sequelize.query(`UPDATE seaport_order SET shape_failing = true WHERE id = :id`, {
        replacements: { id: marked.id },
      });
      const { rows } = await service().getCollectionAssetsBySlug(col.slug, '1868' as any, 1000, 1);
      const row = rows.find((a: any) => a.id === asset.assetId) as any;
      expect(row).toBeDefined();
      const shown = (row.SOA ?? []).map((soa: any) => soa.SeaportOrder?.id ?? soa.seaportOrderId);
      expect(shown).toContain(good.id);
      expect(shown).not.toContain(marked.id);
      expect(shown).not.toContain(expired.id);
    } finally {
      await deleteOrders(sequelize, [good.id, marked.id, expired.id]);
    }
  });

  it('a page of assets with their holders, no error', async () => {
    for (const page of [1, 2]) {
      const { rows, count } = await service().getCollectionAssetsBySlug(slug, '1868' as any, 5, page);
      expect(count).toBeGreaterThan(0);
      for (const asset of rows) {
        expect(Array.isArray(asset.AssetAsEthAccount)).toBe(true);
        expect(asset.AssetAsEthAccount.length).toBeLessThanOrEqual(50);
      }
    }
  });
});
