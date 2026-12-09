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
  SeaportOrderHistory,
} from '@/model/entities';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import { OrderStateService } from './order-state.service';
import { OFFERABLE_SO_SQL } from '@/core/dao/offerable-order';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * Review 4 against Postgres.
 *  U8  a row that can not be written (a legacy salt that violates the NOT
 *      VALID CHECK seaport_order_salt_uint256 of migration 202612080020)
 *      made expireDue select the same batch for ever: no order expired any
 *      more. Now it is skipped and reported; the others expire.
 *  U9  SeaportOrderHistoryDao.deleteSupersededEventRows: the SQL behind the
 *      re-mined-transaction clean-up of the Seaport poller.
 */
const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;

describe('review 4: order-state batch loops and history de-dup (Postgres)', () => {
  let sequelize: Sequelize;
  let service: OrderStateService;
  let historyDao: SeaportOrderHistoryDao;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const errors: string[] = [];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    const assetExtraDao = new AssetExtraDao(
      Asset, AssetAsEthAccount, AssetExtra, Blockchain, Collection,
      SeaportOrder, SeaportOrderAsset, sequelize,
    );
    historyDao = new SeaportOrderHistoryDao(SeaportOrderHistory);
    service = new OrderStateService(
      SeaportOrder, SeaportOrderAsset, SeaportOrderHistory, sequelize, null,
      assetExtraDao, historyDao,
      { delCache: async () => true, setIfAbsent: async () => true } as any,
    );
    (service as any).logger = { error: (m: string) => errors.push(m), warn: () => undefined, log: () => undefined };
    asset = await findUnusedAsset(sequelize);
  });

  afterAll(() => sequelize.close());

  const statusOf = async (id: string) =>
    (
      (await sequelize.query(`SELECT status FROM seaport_order WHERE id = :id`, {
        replacements: { id },
        type: QueryTypes.SELECT,
      })) as { status: string }[]
    )[0]?.status;

  it('U8: expireDue skips and reports a row it can not write, expires the others, and ends', async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const legacy = await insertListing(asset, { endTime: past - 10 });
    const normal = await insertListing(asset, { endTime: past });
    // the legacy row: a salt stored before the CHECK existed (as migration
    // 202612080020 left it: NOT VALID, so the old value stays but no UPDATE
    // of the row passes the CHECK any more)
    const [constraint] = (await sequelize.query(
      `SELECT pg_get_constraintdef(oid) AS def, convalidated AS validated
         FROM pg_constraint WHERE conname = 'seaport_order_salt_uint256'`,
      { type: QueryTypes.SELECT },
    )) as { def: string; validated: boolean }[];
    expect(constraint).toBeDefined();
    const definition = constraint.def.replace(/\s+NOT VALID\s*$/, '');
    await sequelize.transaction(async (transaction) => {
      await sequelize.query(`ALTER TABLE seaport_order DROP CONSTRAINT seaport_order_salt_uint256`, { transaction });
      await sequelize.query(`UPDATE seaport_order SET salt = convert_to('007-legacy', 'utf8') WHERE id = :id`, {
        replacements: { id: legacy.id },
        transaction,
      });
      await sequelize.query(
        `ALTER TABLE seaport_order ADD CONSTRAINT seaport_order_salt_uint256 ${definition} NOT VALID`,
        { transaction },
      );
    });
    try {
      // the legacy row really can not be written any more
      await expect(service.transition([legacy.id], 'expired' as any)).rejects.toThrow();

      service.expiryBatch = 1; // the legacy row (oldest end time) heads every batch
      const outcome = await Promise.race([
        service.expireDue().then((n) => `returned ${n >= 1}`),
        new Promise((resolve) => setTimeout(() => resolve('looping'), 10_000)),
      ]);
      expect(outcome).toBe('returned true');
      expect(await statusOf(normal.id)).toBe('expired');
      expect(await statusOf(legacy.id)).toBe('active');
      expect(errors.some((m) => m.includes(legacy.id))).toBe(true);
    } finally {
      await deleteOrders(sequelize, [legacy.id, normal.id]);
      if (constraint.validated) {
        await sequelize.query(`ALTER TABLE seaport_order VALIDATE CONSTRAINT seaport_order_salt_uint256`);
      }
    }
  }, 30_000);

  it('start time (orchestrator default): an order not started yet is not offerable, a started one is', async () => {
    const later = await insertListing(asset);
    const started = await insertListing(asset);
    try {
      await sequelize.query(
        `UPDATE seaport_order SET start_time = EXTRACT(EPOCH FROM now())::int + 3600 WHERE id = :id`,
        { replacements: { id: later.id } },
      );
      const offerable = (
        (await sequelize.query(
          `SELECT so.id FROM seaport_order so WHERE so.id IN (:ids) AND ${OFFERABLE_SO_SQL}`,
          { replacements: { ids: [later.id, started.id] }, type: QueryTypes.SELECT },
        )) as { id: string }[]
      ).map((r) => r.id);
      expect(offerable).toEqual([started.id]);
    } finally {
      await deleteOrders(sequelize, [later.id, started.id]);
    }
  });

  it('U9: deleteSupersededEventRows keeps one row per log the read answered', async () => {
    const chainId = asset.chainId;
    const tx = hex(32);
    const otherTx = hex(32);
    const orderA = hex(32);
    const orderB = hex(32);
    const ids: string[] = [];
    const row = async (txHash: string, hash: string, logIndex: number | null, category = 'sale') => {
      const id = randomUUID();
      ids.push(id);
      await sequelize.query(
        `INSERT INTO seaport_order_history
           (id, contract_address, token_id, chain_id, category, start_time, from_address, hash, tx_hash, log_index)
         VALUES (:id, convert_to(:contract, 'utf8'), '1', :chainId, :category, now(),
                 convert_to(:from, 'utf8'), convert_to(:hash, 'utf8'), convert_to(:txHash, 'utf8'), :logIndex)`,
        {
          replacements: {
            id, contract: asset.contractAddress.toLowerCase(), chainId, category,
            from: hex(20), hash, txHash, logIndex,
          },
        },
      );
      return id;
    };
    const remaining = async () =>
      (
        (await sequelize.query(`SELECT id FROM seaport_order_history WHERE id IN (:ids)`, {
          replacements: { ids },
          type: QueryTypes.SELECT,
        })) as { id: string }[]
      ).map((r) => r.id).sort();
    try {
      const stale = await row(tx, orderA, 0); // the fill as first read (log 0)
      const fresh = await row(tx, orderA, 3); // the same fill, re-mined (log 3)
      const notNamed = await row(tx, orderB, 1); // an order the read does not name
      const legacy = await row(tx, orderA, null); // written before log_index existed
      const otherTxRow = await row(otherTx, orderA, 0);
      const listRow = await row(tx, orderA, 5, 'list'); // not a fill / cancel row

      const deleted = await historyDao.deleteSupersededEventRows(chainId, tx, [{ logIndex: 3, orderHash: orderA }]);
      expect(deleted).toEqual([stale]);
      expect(await remaining()).toEqual([fresh, notNamed, legacy, otherTxRow, listRow].sort());

      // two fills of one order in one transaction (both answered): both stay
      const second = await row(tx, orderA, 4);
      expect(
        await historyDao.deleteSupersededEventRows(chainId, tx, [
          { logIndex: 3, orderHash: orderA },
          { logIndex: 4, orderHash: orderA.toUpperCase().replace('0X', '0x') },
        ]),
      ).toEqual([]);
      expect(await remaining()).toContain(second);
    } finally {
      await sequelize.query(`DELETE FROM seaport_order_history WHERE id IN (:ids)`, { replacements: { ids } });
    }
  });
});
