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
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * Review 7, open item own-C2 of review 6: a stored best-order pointer to a
 * seaport_order row that does not exist (a browser flow's "Buy Now" failed
 * on one). Found: no production path deletes an order; test helpers do, and
 * a best-order recompute of the running stack (the started-orders cron, a
 * poller) that runs between a helper's "clear the pointers" and "delete the
 * orders" statements writes a pointer to the row deleted a moment later.
 * The schedule below is exactly that interleaving, made deterministic.
 * Fix: migration 202612080095 (foreign keys ON DELETE SET NULL and a BEFORE
 * DELETE trigger that clears the figures stored with the pointer).
 */
describe('best-order pointers never name a missing order (own-C2)', () => {
  let sequelize: Sequelize;
  let dao: AssetExtraDao;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;

  const extraOf = async (assetId: string) =>
    (
      (await sequelize.query(
        `SELECT best_listing_order_id AS id, best_listing_per_price AS price, best_listing_symbol AS symbol,
                (best_listing_order_id IS NULL OR EXISTS (SELECT 1 FROM seaport_order so WHERE so.id = ae.best_listing_order_id)) AS "pointsToARow"
           FROM asset_extra ae WHERE asset_id = :assetId`,
        { replacements: { assetId }, type: QueryTypes.SELECT },
      )) as { id: string | null; price: number | null; symbol: string; pointsToARow: boolean }[]
    )[0];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    dao = new AssetExtraDao(
      Asset as any,
      AssetAsEthAccount as any,
      AssetExtra as any,
      Blockchain as any,
      Collection as any,
      SeaportOrder as any,
      SeaportOrderAsset as any,
      sequelize as any,
    );
    asset = await findUnusedAsset(sequelize);
  });

  afterAll(async () => {
    await dao.refreshBestOrders(asset.assetId);
    await sequelize.close();
  });

  it('a recompute between "clear the pointers" and "delete the order" leaves no pointer to the deleted row', async () => {
    const listing = await insertListing(asset, { perPrice: 0.000123 });
    const ids = [listing.id];
    try {
      await dao.refreshBestOrders(asset.assetId);
      expect((await extraOf(asset.assetId)).id).toBe(listing.id);

      // test-support/db.ts deleteOrders, step by step, with the running
      // stack's recompute in between (the order is still active)
      await sequelize.query(`UPDATE asset_extra SET best_listing_order_id = NULL WHERE best_listing_order_id IN (:ids)`, {
        replacements: { ids },
      });
      await dao.refreshBestOrders(asset.assetId); // the cron / a poller, concurrently
      expect((await extraOf(asset.assetId)).id).toBe(listing.id);
      await sequelize.query(`DELETE FROM seaport_order_asset WHERE seaport_order_id IN (:ids)`, { replacements: { ids } });
      await sequelize.query(`DELETE FROM seaport_order WHERE id IN (:ids)`, { replacements: { ids } });

      const after = await extraOf(asset.assetId);
      expect(after).toEqual({ id: null, price: null, symbol: '', pointsToARow: true });
    } finally {
      await deleteOrders(sequelize, ids);
    }
  });

  it('a pointer to a row that does not exist can not be written (foreign key)', async () => {
    const missing = '00000000-0000-4000-8000-00000000dead';
    const refused = async (sql: string, replacements: Record<string, unknown>) => {
      try {
        await sequelize.query(sql, { replacements });
        return 'written';
      } catch (error) {
        return (error as any)?.parent?.code ?? (error as any)?.original?.code ?? `${error}`;
      }
    };
    expect(
      await refused(`UPDATE asset_extra SET best_listing_order_id = :id WHERE asset_id = :assetId`, {
        id: missing,
        assetId: asset.assetId,
      }),
    ).toBe('23503');
    expect(
      await refused(`UPDATE asset_extra SET best_offer_order_id = :id WHERE asset_id = :assetId`, {
        id: missing,
        assetId: asset.assetId,
      }),
    ).toBe('23503');
    const [collection] = (await sequelize.query(`SELECT id FROM collections ORDER BY id LIMIT 1`, {
      type: QueryTypes.SELECT,
    })) as { id: string }[];
    expect(
      await refused(`UPDATE collections SET best_collection_offer_order_id = :id WHERE id = :cid`, {
        id: missing,
        cid: collection.id,
      }),
    ).toBe('23503');
  });

  it('deleting an order clears a collection best-offer pointer and an asset best-offer pointer to it', async () => {
    const order = await insertListing(asset, { perPrice: 0.000456 });
    const [collection] = (await sequelize.query(
      `SELECT id, best_collection_offer_order_id AS before FROM collections ORDER BY id LIMIT 1`,
      { type: QueryTypes.SELECT },
    )) as { id: string; before: string | null }[];
    try {
      await sequelize.query(`UPDATE collections SET best_collection_offer_order_id = :id WHERE id = :cid`, {
        replacements: { id: order.id, cid: collection.id },
      });
      await sequelize.query(
        `UPDATE asset_extra SET best_offer_order_id = :id, best_offer_per_price = 0.000456, best_offer_symbol = 'ETH' WHERE asset_id = :assetId`,
        { replacements: { id: order.id, assetId: asset.assetId } },
      );
      await sequelize.query(`DELETE FROM seaport_order_asset WHERE seaport_order_id = :id`, { replacements: { id: order.id } });
      await sequelize.query(`DELETE FROM seaport_order WHERE id = :id`, { replacements: { id: order.id } });
      const [c] = (await sequelize.query(`SELECT best_collection_offer_order_id AS id FROM collections WHERE id = :cid`, {
        replacements: { cid: collection.id },
        type: QueryTypes.SELECT,
      })) as { id: string | null }[];
      expect(c.id).toBeNull();
      const [a] = (await sequelize.query(
        `SELECT best_offer_order_id AS id, best_offer_per_price AS price, best_offer_symbol AS symbol FROM asset_extra WHERE asset_id = :assetId`,
        { replacements: { assetId: asset.assetId }, type: QueryTypes.SELECT },
      )) as { id: string | null; price: number | null; symbol: string }[];
      expect(a).toEqual({ id: null, price: null, symbol: '' });
    } finally {
      await deleteOrders(sequelize, [order.id]);
      await sequelize.query(`UPDATE collections SET best_collection_offer_order_id = :before WHERE id = :cid`, {
        replacements: { before: collection.before, cid: collection.id },
      });
    }
  });
});
