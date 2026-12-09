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
import { OrderStateService } from '@/core/order-state/order-state.service';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import { OrderService } from './order.service';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

// Review 5 V5: a cancel re-mined at another log index by a reorg inside the
// confirmation window must keep exactly ONE cancel row of the activity feed.
// As found the re-read's cancel (log 9) found the row of the first read
// (log 7: same order and transaction) and wrote nothing; the clean-up of the
// re-read (SeaportOrderHistoryDao.deleteSupersededEventRows, keeping only the
// log indexes the read answered) then deleted the log-7 row: none was left.
// Model: specs/PollerProgress.tla "cancelLogIndex", PollerProgress.reorgcancel.cfg.

describe('a cancel re-mined at another log index keeps one CANCEL row (review 5 V5)', () => {
  let sequelize: Sequelize;
  let service: OrderService;
  let historyDao: SeaportOrderHistoryDao;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  let currencyId: string;
  const created: string[] = [];

  const listing = async () => {
    const order = await insertListing(asset);
    created.push(order.id);
    await SeaportOrderAsset.create({
      id: randomUUID(),
      seaportOrderId: order.id,
      side: 1,
      itemType: 0,
      token: `0x${'0'.repeat(40)}`,
      identifierOrCriteria: '0',
      startAmount: '1000',
      endAmount: '1000',
      availableAmount: '1000',
      recipient: order.offerer,
      currencyId,
    } as any);
    return order;
  };
  const cancelRows = async (hash: string) =>
    (await sequelize.query(
      `SELECT log_index AS "logIndex" FROM seaport_order_history
        WHERE hash = convert_to(:hash, 'utf8') AND category = 'cancel'
        ORDER BY log_index`,
      { replacements: { hash }, type: QueryTypes.SELECT },
    )) as { logIndex: number | null }[];
  const cancelEvent = (order: SeaportOrder, txHash: string, logIndex: number) =>
    service.handleOrderCancelledEvent(
      txHash,
      new Date(),
      { orderHash: order.hash, offerer: order.offerer, zone: `0x${'0'.repeat(40)}` },
      order.chainId,
      logIndex,
      null,
      null,
      123,
    );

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
    historyDao = new SeaportOrderHistoryDao(SeaportOrderHistory);
    const orderState = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      assetExtraDao,
      historyDao,
      { delCache: async () => true, setIfAbsent: async () => true } as any,
    );
    // Seaport reports the order cancelled
    orderState.getOrderStatusOnChain = async () => ({
      isValidated: true,
      isCancelled: true,
      totalFilled: '0',
      totalSize: '0',
    });
    service = Object.assign(Object.create(OrderService.prototype), {
      logger: { debug: () => undefined, log: () => undefined, warn: () => undefined, error: () => undefined },
      seaportOrderRepository: SeaportOrder,
      seaportOrderAssetRepository: SeaportOrderAsset,
      seaportOrderHistoryRepository: SeaportOrderHistory,
      orderStateService: orderState,
    });
    asset = await findUnusedAsset(sequelize);
    const [currency] = (await sequelize.query(`SELECT id FROM currency LIMIT 1`, {
      type: QueryTypes.SELECT,
    })) as { id: string }[];
    currencyId = currency.id;
  });

  afterEach(async () => {
    await deleteOrders(sequelize, created.splice(0));
  });

  afterAll(() => sequelize.close());

  it('first read at log 7, re-read after the reorg at log 9: one CANCEL row, log 9', async () => {
    const order = await listing();
    const txHash = `0x${randomBytes(32).toString('hex')}`;

    await cancelEvent(order, txHash, 7);
    expect((await cancelRows(order.hash)).map((r) => Number(r.logIndex))).toEqual([7]);

    // the range is read again (second read differs): the same tx, log 9
    await cancelEvent(order, txHash, 9);
    // the round applied every event of the tx: rows of other log indexes go
    await historyDao.deleteSupersededEventRows(order.chainId, txHash, [
      { logIndex: 9, orderHash: order.hash },
    ]);

    expect((await cancelRows(order.hash)).map((r) => Number(r.logIndex))).toEqual([9]);
  });

  it('the same log read again changes nothing (one row)', async () => {
    const order = await listing();
    const txHash = `0x${randomBytes(32).toString('hex')}`;
    await cancelEvent(order, txHash, 4);
    await cancelEvent(order, txHash, 4);
    await historyDao.deleteSupersededEventRows(order.chainId, txHash, [
      { logIndex: 4, orderHash: order.hash },
    ]);
    expect((await cancelRows(order.hash)).map((r) => Number(r.logIndex))).toEqual([4]);
  });
});
