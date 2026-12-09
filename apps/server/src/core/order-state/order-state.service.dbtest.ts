import { randomBytes, randomUUID } from 'crypto';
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
  storedBestListingId,
} from '@/test-support/db';
import { ALL_ORDER_STATES, OrderState, canTransition } from './order-state';
import { OrderStateService } from './order-state.service';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

describe('OrderStateService against Postgres', () => {
  let sequelize: Sequelize;
  let service: OrderStateService;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];
  const cache = { delCache: async () => true, setIfAbsent: async () => true };

  const row = async (id: string) =>
    (
      (await sequelize.query(
        `SELECT status, is_fillable AS "isFillable", is_cancelled AS "isCancelled",
                is_expired AS "isExpired", version
           FROM seaport_order WHERE id = :id`,
        { replacements: { id }, type: QueryTypes.SELECT },
      )) as any[]
    )[0];
  const available = async (id: string) =>
    (
      (await sequelize.query(
        `SELECT convert_from(available_amount, 'utf8') AS available
           FROM seaport_order_asset WHERE seaport_order_id = :id`,
        { replacements: { id }, type: QueryTypes.SELECT },
      )) as any[]
    )[0].available;
  const listing = async (options = {}) => {
    const order = await insertListing(asset, options);
    created.push(order.id);
    return order;
  };

  beforeAll(async () => {
    sequelize = await connectTestDb();
    const assetExtraDao = new AssetExtraDao(
      Asset,
      AssetAsEthAccount,
      AssetExtra,
      Blockchain,
      Collection,
      SeaportOrder,
      SeaportOrderAsset,
      sequelize,
    );
    service = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      assetExtraDao,
      new SeaportOrderHistoryDao(SeaportOrderHistory),
      cache as any,
    );
    asset = await findUnusedAsset(sequelize);
  });

  afterEach(async () => {
    await deleteOrders(sequelize, created.splice(0));
    await service['assetExtraDao'].refreshBestOrders(asset.assetId);
  });

  afterAll(() => sequelize.close());

  it('transition() and the database trigger implement the same statechart', async () => {
    for (const from of ALL_ORDER_STATES) {
      for (const to of ALL_ORDER_STATES) {
        // put a fresh order into `from` (always reachable from active)
        const order = await listing();
        if (from !== OrderState.ACTIVE) {
          await service.transition([order.id], from);
        }
        expect((await row(order.id)).status).toBe(from);

        // 1. the service: changes exactly when the statechart allows it
        const changed = await service.transition([order.id], to);
        const allowed = canTransition(from, to);
        expect([from, to, changed.length]).toEqual([from, to, allowed ? 1 : 0]);
        const after = await row(order.id);
        expect(after.status).toBe(allowed ? to : from);
        expect(after.isFillable).toBe(after.status === 'active');
        expect(after.isCancelled).toBe(after.status === 'cancelled');
        expect(after.isExpired).toBe(after.status === 'expired');

        // 2. the trigger: a raw write of a forbidden change is refused
        if (!allowed && from !== to) {
          await expect(
            sequelize.query(
              `UPDATE seaport_order
                  SET status = :to, is_fillable = :to = 'active',
                      is_cancelled = :to = 'cancelled', is_expired = :to = 'expired'
                WHERE id = :id`,
              { replacements: { id: order.id, to } },
            ),
          ).rejects.toThrow(/illegal status change/);
        }
        await deleteOrders(sequelize, created.splice(0));
      }
    }
  });

  it('the flags can not be written apart from the status', async () => {
    const order = await listing();
    await expect(
      sequelize.query(
        `UPDATE seaport_order SET is_fillable = false WHERE id = :id`,
        { replacements: { id: order.id } },
      ),
    ).rejects.toThrow(/seaport_order_status_flags_check/);
    await expect(
      sequelize.query(
        `UPDATE seaport_order SET is_cancelled = false, is_fillable = true WHERE id = :id`,
        { replacements: { id: order.id } },
      ),
    ).resolves.toBeDefined();
  });

  it('a state change updates the asset best listing', async () => {
    const order = await listing();
    await service.refreshDerived([order.id]);
    expect(await storedBestListingId(sequelize, asset.assetId)).toBe(order.id);

    await service.disable([order.id]);
    expect(await storedBestListingId(sequelize, asset.assetId)).toBeNull();
  });

  it('a fill is recorded once per chain log, quantity only goes down, filled is final', async () => {
    const order = await listing({ startAmount: '10' });
    const sale = (logIndex: number, amount: string) => ({
      contractAddress: asset.contractAddress,
      tokenId: asset.tokenId,
      amount,
      chainId: asset.chainId,
      category: 'sale',
      startTime: new Date(),
      price: 1,
      currencySymbol: 'ETH',
      usdPrice: 0,
      fromAddress: `0x${randomBytes(20).toString('hex')}`,
      toAddress: `0x${randomBytes(20).toString('hex')}`,
      hash: order.hash,
      txHash,
      logIndex,
    });
    const txHash = `0x${randomBytes(32).toString('hex')}`;
    const sales = async () =>
      (
        (await sequelize.query(
          `SELECT count(*)::int AS n FROM seaport_order_history
            WHERE hash = :hash AND category = 'sale'`,
          { replacements: { hash: order.hash }, type: QueryTypes.SELECT },
        )) as any[]
      )[0].n;
    const status = (totalFilled: string) => ({
      isValidated: true,
      isCancelled: false,
      totalFilled,
      totalSize: '10',
    });

    // 3 of 10, delivered twice (poller and client sync), concurrently
    await Promise.all([
      service.applyFill(order, status('3'), [sale(7, '3')]),
      service.applyFill(order, status('3'), [sale(7, '3')]),
    ]);
    expect(await sales()).toBe(1);
    expect(await available(order.id)).toBe('7');
    expect((await row(order.id)).status).toBe('active');

    // the rest
    await service.applyFill(order, status('10'), [sale(9, '7')]);
    expect(await available(order.id)).toBe('0');
    expect((await row(order.id)).status).toBe('filled');

    // a late replay of the first event with the status as it was then
    await service.applyFill(order, status('3'), [sale(7, '3')]);
    expect(await sales()).toBe(2);
    expect(await available(order.id)).toBe('0');
    expect((await row(order.id)).status).toBe('filled');

    // nothing leaves filled
    for (const to of ALL_ORDER_STATES) {
      await service.transition([order.id], to);
    }
    expect((await row(order.id)).status).toBe('filled');
  });

  // G12: CounterIncremented(newCounter) voids the orders signed with a lower
  // counter on the emitting Seaport, never one signed with the new counter
  it('cancelAllOf cancels only older counters of the emitting Seaport', async () => {
    const offerer = `0x${randomBytes(20).toString('hex')}`;
    const seaport = `0x${randomBytes(20).toString('hex')}`;
    const otherSeaport = `0x${randomBytes(20).toString('hex')}`;
    const make = async (counter: string, exchange: string) => {
      const order = await listing();
      await sequelize.query(
        `UPDATE seaport_order SET offerer = convert_to(:offerer, 'utf8'), counter = :counter,
                exchange_address = convert_to(:exchange, 'utf8')
          WHERE id = :id`,
        { replacements: { id: order.id, offerer, counter, exchange } },
      );
      return order;
    };
    const old = await make('1', seaport);
    const current = await make('2', seaport);
    const newer = await make('10', seaport); // numeric, not text, comparison
    const otherExchange = await make('1', otherSeaport);

    const cancelled = await service.cancelAllOf(offerer.toUpperCase().replace('0X', '0x'), asset.chainId, {
      newCounter: '2',
      exchangeAddress: seaport.toUpperCase().replace('0X', '0x'),
    });

    expect(cancelled.map((o) => o.id)).toEqual([old.id]);
    expect((await row(old.id)).status).toBe('cancelled');
    expect((await row(current.id)).status).toBe('active');
    expect((await row(newer.id)).status).toBe('active');
    expect((await row(otherExchange.id)).status).toBe('active');
  });

  // G17: the activity-feed label is part of the state change; a process that
  // dies right after the commit does not leave it behind
  it('the history label is written with the state change, not after it', async () => {
    const order = await listing();
    await SeaportOrderHistory.create({
      id: randomUUID(),
      contractAddress: asset.contractAddress,
      tokenId: asset.tokenId,
      amount: '1',
      chainId: asset.chainId,
      category: 'list',
      startTime: new Date(),
      price: 1,
      currencySymbol: 'ETH',
      usdPrice: 0,
      fromAddress: `0x${randomBytes(20).toString('hex')}`,
      hash: order.hash,
    } as any);
    const label = async () =>
      (
        (await sequelize.query(
          `SELECT order_status AS "orderStatus" FROM seaport_order_history
            WHERE hash = convert_to(:hash, 'utf8') AND category = 'list'`,
          { replacements: { hash: order.hash }, type: QueryTypes.SELECT },
        )) as any[]
      )[0].orderStatus;
    expect(await label()).toBe('Init');

    // the process "dies" after the commit, before anything that follows it
    const crashed = Object.assign(Object.create(OrderStateService.prototype), service, {
      afterTransition: async () => {
        throw new Error('process died');
      },
      refreshDerived: async () => {
        throw new Error('process died');
      },
    });
    await expect(
      crashed.applyFill(
        order,
        { isValidated: true, isCancelled: false, totalFilled: '1', totalSize: '1' },
        [],
      ),
    ).rejects.toThrow('process died');

    expect((await row(order.id)).status).toBe('filled');
    expect(await label()).toBe('Fulfilled');
  });

  // G17: 202612070001 classified filled-then-cancelled orders as cancelled
  // (decision 6: filled wins); 202612070003 corrects the rows where a sale is
  // known to have filled the whole order. Runs its Up section again
  // (idempotent) on rows made to look like that classification.
  it('migration 202612070003 turns a wrongly cancelled filled order into filled, nothing else', async () => {
    const migration = readFileSync(
      join(__dirname, '../../../../../db/migrations/202612070003_poller_transient_and_filled_wins.sql'),
      'utf8',
    );
    const up = migration.split('-- +goose Down')[0];
    const sold = await listing();
    const partly = await listing({ startAmount: '2' });
    const plain = await listing();
    for (const order of [sold, partly, plain]) {
      await service.transition([order.id], OrderState.CANCELLED);
    }
    for (const order of [sold, partly]) {
      await SeaportOrderHistory.create({
        id: randomUUID(),
        contractAddress: asset.contractAddress,
        tokenId: asset.tokenId,
        amount: '1',
        chainId: asset.chainId,
        category: 'list',
        startTime: new Date(),
        price: 1,
        currencySymbol: 'ETH',
        usdPrice: 0,
        fromAddress: `0x${randomBytes(20).toString('hex')}`,
        hash: order.hash,
        orderStatus: 'Fulfilled',
      } as any);
    }

    await sequelize.transaction((transaction) => sequelize.query(up, { transaction }));
    await sequelize.transaction((transaction) => sequelize.query(up, { transaction }));

    expect((await row(sold.id)).status).toBe('filled');
    expect((await row(sold.id)).isCancelled).toBe(false);
    expect((await row(partly.id)).status).toBe('cancelled'); // one of two units: really cancelled
    expect((await row(plain.id)).status).toBe('cancelled');
    // the trigger is back: cancelled -> filled is refused again
    await expect(
      sequelize.query(
        `UPDATE seaport_order SET status = 'filled', is_cancelled = false WHERE id = :id`,
        { replacements: { id: plain.id } },
      ),
    ).rejects.toThrow(/illegal status change/);
  });

  it('expireDue marks every due order, not only the first batch', async () => {
    const now = Math.floor(Date.now() / 1000);
    const due = [];
    for (let i = 0; i < 5; i++) {
      due.push(await listing({ endTime: now - 10 }));
    }
    const notDue = await listing();
    // batches of 2
    service.expiryBatch = 2;

    const expired = await service.expireDue();

    expect(expired).toBeGreaterThanOrEqual(5);
    for (const order of due) {
      expect((await row(order.id)).status).toBe('expired');
    }
    expect((await row(notDue.id)).status).toBe('active');
  });
});
