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

// S20 (review 2): the CANCEL row of the activity feed is written from the
// result of the state change (OrderStateService.applyCancel), not before it.
// Decision 6: a cancel seen after a fill keeps the order `filled` (label
// `Fulfilled`) and is still recorded in the activity feed.

describe('OrderService.handleOrderCancelledEvent against Postgres', () => {
  let sequelize: Sequelize;
  let orderState: OrderStateService;
  let service: OrderService;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  let currencyId: string;
  const created: string[] = [];
  let chainStatus = { isValidated: true, isCancelled: false, totalFilled: '0', totalSize: '0' };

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
    Number(
      (
        (await sequelize.query(
          `SELECT count(*)::int AS n FROM seaport_order_history
            WHERE hash = convert_to(:hash, 'utf8') AND category = 'cancel'`,
          { replacements: { hash }, type: QueryTypes.SELECT },
        )) as { n: number }[]
      )[0].n,
    );
  const status = async (id: string) =>
    (
      (await sequelize.query(`SELECT status FROM seaport_order WHERE id = :id`, {
        replacements: { id },
        type: QueryTypes.SELECT,
      })) as { status: string }[]
    )[0].status;
  const cancelEvent = (
    order: SeaportOrder,
    atLeastBlock?: number,
    txHash = `0x${randomBytes(32).toString('hex')}`,
  ) =>
    service.handleOrderCancelledEvent(
      txHash,
      new Date(),
      { orderHash: order.hash, offerer: order.offerer, zone: `0x${'0'.repeat(40)}` },
      order.chainId,
      0,
      null,
      null,
      atLeastBlock,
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
    orderState = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      assetExtraDao,
      new SeaportOrderHistoryDao(SeaportOrderHistory),
      { delCache: async () => true, setIfAbsent: async () => true } as any,
    );
    // Seaport, as the test says it is
    orderState.getOrderStatusOnChain = async () => chainStatus;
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

  it('a cancel Seaport does not show (log replaced by a reorg) writes no CANCEL row', async () => {
    const order = await listing();
    chainStatus = { isValidated: true, isCancelled: false, totalFilled: '0', totalSize: '0' };

    await expect(cancelEvent(order, 123)).rejects.toThrow(/does not report the order cancelled/);

    expect(await status(order.id)).toBe('active');
    expect(await cancelRows(order.hash)).toBe(0);
  });

  it('a cancel the node does not show yet writes no CANCEL row (retried later)', async () => {
    const order = await listing();
    chainStatus = { isValidated: true, isCancelled: false, totalFilled: '0', totalSize: '0' };

    await expect(cancelEvent(order)).rejects.toThrow(/not yet visible/);
    expect(await cancelRows(order.hash)).toBe(0);
  });

  it('a cancel: the order is cancelled and the CANCEL row written once, also when repeated', async () => {
    const order = await listing();
    chainStatus = { isValidated: true, isCancelled: true, totalFilled: '0', totalSize: '0' };

    const txHash = `0x${randomBytes(32).toString('hex')}`;
    await cancelEvent(order, 123, txHash);
    await cancelEvent(order, 123, txHash);
    expect(await status(order.id)).toBe('cancelled');
    expect(await cancelRows(order.hash)).toBe(1);
  });

  it('decision 6: a cancel after the fill keeps `filled` and is recorded in the activity feed', async () => {
    const order = await listing();
    chainStatus = { isValidated: true, isCancelled: true, totalFilled: '1', totalSize: '1' };

    await cancelEvent(order, 123);
    expect(await status(order.id)).toBe('filled');
    expect(await cancelRows(order.hash)).toBe(1);
  });
});
