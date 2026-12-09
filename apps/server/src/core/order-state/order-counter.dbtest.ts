/**
 * Review 3, T8: a stored order's counter is compared as a number by
 * CounterIncremented's cancel. A row whose counter is spelled "-0" / "+0" /
 * "00" (all counter 0 to Seaport) escaped the old text filter and stayed
 * active. Now: the cancel compares every row numerically, and the database
 * refuses any spelling but the canonical one (migration 202612080020).
 */
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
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
import {
  connectTestDb,
  deleteOrders,
  findUnusedAsset,
  insertListing,
} from '@/test-support/db';
import { OrderStateService } from './order-state.service';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

const MIGRATION = join(
  __dirname,
  '../../../../../db/migrations/202612080020_order_uint_text.sql',
);

describe('T8: order counters against Postgres', () => {
  let sequelize: Sequelize;
  let service: OrderStateService;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];

  const status = async (id: string) =>
    (
      (await sequelize.query(`SELECT status FROM seaport_order WHERE id = :id`, {
        replacements: { id },
        type: QueryTypes.SELECT,
      })) as { status: string }[]
    )[0].status;

  beforeAll(async () => {
    sequelize = await connectTestDb();
    service = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      new AssetExtraDao(
        Asset,
        AssetAsEthAccount,
        AssetExtra,
        Blockchain,
        Collection,
        SeaportOrder,
        SeaportOrderAsset,
        sequelize,
      ),
      new SeaportOrderHistoryDao(SeaportOrderHistory),
      { delCache: async () => true, setIfAbsent: async () => true } as any,
    );
    asset = await findUnusedAsset(sequelize);
  });

  afterEach(async () => {
    await deleteOrders(sequelize, created.splice(0));
  });

  afterAll(() => sequelize.close());

  /** an active listing of `offerer` on `seaport` whose counter is written as `counter` */
  const listingWithCounter = async (offerer: string, seaport: string, counter: string) => {
    const order = await insertListing(asset);
    created.push(order.id);
    await sequelize.query(
      `UPDATE seaport_order SET offerer = convert_to(:offerer, 'utf8'),
              exchange_address = convert_to(:seaport, 'utf8')
        WHERE id = :id`,
      { replacements: { id: order.id, offerer, seaport } },
    );
    let refused: unknown = null;
    try {
      await sequelize.query(`UPDATE seaport_order SET counter = :counter WHERE id = :id`, {
        replacements: { id: order.id, counter },
      });
    } catch (error) {
      refused = error;
    }
    return { order, refused };
  };

  it.each([['-0'], ['+0'], ['00'], [' 0']])(
    'an order whose counter is written %j does not stay active after CounterIncremented(1)',
    async (spelling) => {
      const offerer = `0x${randomBytes(20).toString('hex')}`;
      const seaport = `0x${randomBytes(20).toString('hex')}`;
      const { order, refused } = await listingWithCounter(offerer, seaport, spelling);
      if (refused) {
        // migration 202612080020 applied: the row can not exist at all
        expect(`${(refused as Error).message}`).toMatch(/seaport_order_counter_canonical/);
        return;
      }
      await service.cancelAllOf(offerer, asset.chainId, {
        newCounter: '1',
        exchangeAddress: seaport,
      });
      expect(await status(order.id)).toBe('cancelled');
    },
  );

  // Review 4, W4 handoff #11 (not reproduced: every value HEAD's
  // @IsNumberString accepted, "1.5" / "-1" / "+1", casts to numeric, so the
  // cancel does not raise). Kept as a regression test for quarantined rows.
  it('review 4 (W4 #11): a quarantined legacy counter ("1.5") does not break CounterIncremented; the offerer\'s other orders are cancelled', async () => {
    const offerer = `0x${randomBytes(20).toString('hex')}`;
    const seaport = `0x${randomBytes(20).toString('hex')}`;
    const legacy = (await listingWithCounter(offerer, seaport, '0')).order.id;
    const normal = (await listingWithCounter(offerer, seaport, '0')).order.id;
    // only a migration-flagged session may set the quarantine flag; the
    // canonical-counter CHECK exempts a flagged row (migration 202612080042)
    await sequelize.transaction(async (transaction) => {
      await sequelize.query(`SET LOCAL lootex.migration = 'on'`, { transaction });
      await sequelize.query(
        `UPDATE seaport_order SET counter = '1.5', legacy_quarantined = true, shape_failing = true WHERE id = :id`,
        { replacements: { id: legacy }, transaction },
      );
    });
    await service.cancelAllOf(offerer, asset.chainId, {
      newCounter: '1',
      exchangeAddress: seaport,
    });
    expect(await status(normal)).toBe('cancelled');
    expect(await status(legacy)).toBe('active');
  });

  it('migration 202612080020 rewrites integer spellings, then refuses every non-canonical counter and salt', async () => {
    const up = readFileSync(MIGRATION, 'utf8').split('-- +goose Down')[0];
    const offerer = `0x${randomBytes(20).toString('hex')}`;
    const seaport = `0x${randomBytes(20).toString('hex')}`;
    const rows = {
      minusZero: (await listingWithCounter(offerer, seaport, '0')).order.id,
      leadingZeros: (await listingWithCounter(offerer, seaport, '0')).order.id,
      plusFive: (await listingWithCounter(offerer, seaport, '0')).order.id,
      canonical: (await listingWithCounter(offerer, seaport, '12')).order.id,
    };
    const counterOf = (id: string, transaction: any) =>
      sequelize
        .query(`SELECT counter FROM seaport_order WHERE id = :id`, {
          replacements: { id },
          type: QueryTypes.SELECT,
          transaction,
        })
        .then((r: any[]) => r[0].counter);

    class Rollback extends Error {}
    const refusals: string[] = [];
    await sequelize
      .transaction(async (transaction) => {
        // the state before the migration (rolled back at the end)
        await sequelize.query(
          `ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_counter_canonical;
           ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_salt_uint256;
           UPDATE seaport_order SET counter = '-0' WHERE id = '${rows.minusZero}';
           UPDATE seaport_order SET counter = '007' WHERE id = '${rows.leadingZeros}';
           UPDATE seaport_order SET counter = '+5' WHERE id = '${rows.plusFive}';`,
          { transaction },
        );

        await sequelize.query(up, { transaction });
        await sequelize.query(up, { transaction }); // idempotent

        expect(await counterOf(rows.minusZero, transaction)).toBe('0');
        expect(await counterOf(rows.leadingZeros, transaction)).toBe('7');
        expect(await counterOf(rows.plusFive, transaction)).toBe('5');
        expect(await counterOf(rows.canonical, transaction)).toBe('12');

        const attempts: [string, string][] = [
          ['counter', `counter = '-0'`],
          ['counter', `counter = '+0'`],
          ['counter', `counter = '00'`],
          ['counter', `counter = '1e3'`],
          ['counter', `counter = '115792089237316195423570985008687907853269984665640564039457584007913129639936'`],
          ['salt', `salt = convert_to('-1', 'utf8')`],
          ['salt', `salt = convert_to('0x${'0'.repeat(65)}', 'utf8')`],
          ['salt', `salt = convert_to('abc', 'utf8')`],
        ];
        for (const [column, set] of attempts) {
          try {
            await sequelize.query(
              `SAVEPOINT t8; UPDATE seaport_order SET ${set} WHERE id = '${rows.canonical}'`,
              { transaction },
            );
          } catch (error) {
            refusals.push(`${column}: ${(error as Error).message}`);
          }
          await sequelize.query(`ROLLBACK TO SAVEPOINT t8`, { transaction });
        }
        // the largest uint256 and the client's salt form are accepted
        await sequelize.query(
          `UPDATE seaport_order
              SET counter = '115792089237316195423570985008687907853269984665640564039457584007913129639935',
                  salt = convert_to('0x${'f'.repeat(64)}', 'utf8')
            WHERE id = '${rows.canonical}'`,
          { transaction },
        );
        throw new Rollback();
      })
      .catch((error) => {
        if (!(error instanceof Rollback)) throw error;
      });

    expect(refusals).toHaveLength(8);
    expect(refusals.every((r) => /seaport_order_(counter_canonical|salt_uint256)/.test(r))).toBe(true);
  });
});
