/**
 * W7 handoff H5 (review 4): an order is offerable only once its start time
 * has come (core/dao/offerable-order.ts), and nothing announces that moment.
 * A cheaper listing that had not started when the asset's best listing was
 * stored must become the stored best listing on the first run of the 30 s
 * task (_checkExtraOrder) after its start.
 */
import { Sequelize } from 'sequelize-typescript';
import { QueryTypes } from 'sequelize';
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
import { AssetExtraDao, UpdateAssetOrderCategory } from '@/core/dao/asset-extra-dao';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { OrderStateService } from '@/core/order-state/order-state.service';
import {
  connectTestDb,
  deleteOrders,
  findUnusedAsset,
  insertListing,
  sleep,
  storedBestListingId,
} from '@/test-support/db';
import { OrderTasksService } from './order.sync.service';

jest.mock('@/api/v3/order/order.service');

describe('_checkExtraOrder: an order whose start time has come is ranked (W7 H5)', () => {
  let sequelize: Sequelize;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  let assetExtraDao: AssetExtraDao;
  let orderState: OrderStateService;
  const created: string[] = [];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    assetExtraDao = new AssetExtraDao(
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
    asset = await findUnusedAsset(sequelize);
  });

  afterAll(async () => {
    await sequelize.query(`DELETE FROM order_sync_cursor WHERE name LIKE 'w7h5-dbtest-%' OR name LIKE 'v19-dbtest-%' OR name LIKE 'x9-dbtest-%'`);
    await deleteOrders(sequelize, created);
    await sequelize.close();
  });

  it('a cheaper listing that starts later becomes the stored best listing on the first run after its start', async () => {
    const now = Math.floor(Date.now() / 1000);
    const current = await insertListing(asset, { perPrice: 1 });
    created.push(current.id);
    await orderState.refreshDerived([current.id]);
    expect(await storedBestListingId(sequelize, asset.assetId)).toBe(current.id);

    // cheaper, starts in 2 s: not offerable yet
    const later = await insertListing(asset, { perPrice: 0.0001 });
    created.push(later.id);
    await sequelize.query(`UPDATE seaport_order SET start_time = :start WHERE id = :id`, {
      replacements: { start: now + 2, id: later.id },
    });
    await orderState.refreshDerived([later.id]);
    expect(await storedBestListingId(sequelize, asset.assetId)).toBe(current.id);

    // the queue job, run in place (OrderConsumer.updateBestOrder), for this
    // test's asset only; other assets of the shared database are left alone
    const queued: string[] = [];
    const orderQueueService = {
      updateAssetBestOrder: jest.fn(async (assetId: string, order: any, type: UpdateAssetOrderCategory) => {
        queued.push(assetId);
        if (assetId === asset.assetId) {
          await assetExtraDao.updateAssetExtraBestOrderByAssetId(assetId, order, type);
        }
      }),
    };
    const tasks = new OrderTasksService(
      null as any,
      null as any,
      null as any,
      sequelize as any,
      null as any,
      orderQueueService as any,
      null as any,
      orderState,
    );
    // review 5, V19: a position of its own (no stored row: the last hour);
    // the stack's running server moves the default one
    tasks.startedCursorName = `w7h5-dbtest-${now}-${Math.random().toString(36).slice(2)}`;

    // a run before the start changes nothing for it
    await tasks._checkExtraOrder();
    expect(await storedBestListingId(sequelize, asset.assetId)).toBe(current.id);

    await sleep(3000);
    await tasks._checkExtraOrder();
    expect(queued).toContain(asset.assetId);
    expect(await storedBestListingId(sequelize, asset.assetId)).toBe(later.id);
  }, 20_000);

  // review 6, X9: the offerable filter used the database clock, the stored
  // position Node's (Date.now()); with the API host ahead of Postgres an
  // order starting in between was passed over for good.
  it('API host clock 60 s ahead of Postgres: an order that starts in the gap is ranked', async () => {
    const [{ dbNow }] = (await sequelize.query(
      `SELECT FLOOR(EXTRACT(EPOCH FROM now()))::bigint AS "dbNow"`,
      { type: QueryTypes.SELECT },
    )) as { dbNow: string }[];
    const start = Number(dbNow) + 3;
    const asset = await findUnusedAsset(sequelize);
    const gap = await insertListing(asset, { perPrice: 0.00002 });
    created.push(gap.id);
    await sequelize.query(`UPDATE seaport_order SET start_time = :start WHERE id = :id`, {
      replacements: { start, id: gap.id },
    });
    const queued: string[] = [];
    const tasks = new OrderTasksService(
      null as any,
      null as any,
      null as any,
      sequelize as any,
      null as any,
      { updateAssetBestOrder: jest.fn(async (assetId: string) => queued.push(assetId)) } as any,
      null as any,
      orderState,
    );
    tasks.startedCursorName = `x9-dbtest-${dbNow}-${Math.random().toString(36).slice(2)}`;
    const realNow = Date.now.bind(Date);
    const ahead = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000);
    try {
      await tasks.recomputeStartedOrders(); // before the start (database clock)
      expect(queued).not.toContain(asset.assetId);
      await sleep(4000);
      await tasks.recomputeStartedOrders(); // after it
    } finally {
      ahead.mockRestore();
    }
    expect(queued).toContain(asset.assetId);
  }, 20_000);

  // review 5, V19: the window was kept in memory, so after a restart the
  // first run looked back STARTED_ORDERS_FIRST_WINDOW (1 h) only; an order
  // whose start time fell in a longer downtime was never ranked.
  it('after a restart following > 1 h of downtime, an order that started during the downtime is ranked', async () => {
    const now = Math.floor(Date.now() / 1000);
    // its own cursor: the stack's running server advances the default one
    const cursorName = `v19-dbtest-${now}-${Math.random().toString(36).slice(2)}`;
    // an asset of its own: no other order of it starts inside any window
    const asset = await findUnusedAsset(sequelize);
    const current = await insertListing(asset, { perPrice: 0.5 });
    created.push(current.id);
    await sequelize.query(`UPDATE seaport_order SET start_time = :start WHERE id = :id`, {
      replacements: { start: now - 9000, id: current.id },
    });
    await orderState.refreshDerived([current.id]);
    const before = await storedBestListingId(sequelize, asset.assetId);
    expect(before).toBe(current.id);

    const queued: string[] = [];
    const orderQueueService = {
      updateAssetBestOrder: jest.fn(async (assetId: string, order: any, type: UpdateAssetOrderCategory) => {
        queued.push(assetId);
        if (assetId === asset.assetId) {
          await assetExtraDao.updateAssetExtraBestOrderByAssetId(assetId, order, type);
        }
      }),
    };
    const makeTasks = () => {
      const tasks = new OrderTasksService(
        null as any,
        null as any,
        null as any,
        sequelize as any,
        null as any,
        orderQueueService as any,
        null as any,
        orderState,
      );
      tasks.startedCursorName = cursorName;
      return tasks;
    };

    // the last run before the process stopped, 2 h ago
    await makeTasks().recomputeStartedOrders(now - 7200);

    // during the downtime (90 min ago) a cheaper listing started; nothing
    // recomputed the asset since
    const gap = await insertListing(asset, { perPrice: 0.00001 });
    created.push(gap.id);
    await sequelize.query(`UPDATE seaport_order SET start_time = :start WHERE id = :id`, {
      replacements: { start: now - 5400, id: gap.id },
    });
    expect(await storedBestListingId(sequelize, asset.assetId)).toBe(before);

    // a new process: its runs (one 500-item batch each) reach the gap
    const restarted = makeTasks();
    queued.length = 0;
    for (let i = 0; i < 40 && !queued.includes(asset.assetId); i += 1) {
      await restarted.recomputeStartedOrders(now);
    }
    expect(queued).toContain(asset.assetId);
    expect(await storedBestListingId(sequelize, asset.assetId)).toBe(gap.id);
  }, 60_000);
});
