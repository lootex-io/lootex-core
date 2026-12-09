/**
 * W7 handoff H5 (review 4), unit part: what recomputeStartedOrders does with
 * the started orders it reads — assets to the queue, collection offers to
 * OrderStateService.refreshBestCollectionOffer, and how the position
 * advances. Review 5, V19: the position is stored (`order_sync_cursor`), so
 * a new process continues where the last one stopped.
 * (Against Postgres: order-sync-started.dbtest.ts.)
 */
import { UpdateAssetOrderCategory } from '@/core/dao/asset-extra-dao';
import {
  OrderTasksService,
  STARTED_ORDERS_BATCH,
  STARTED_ORDERS_FIRST_WINDOW,
} from './order.sync.service';

jest.mock('@/api/v3/order/order.service');

const MAX_UUID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * a fake database: the cursor table (shared by every service made from it)
 * and the started-orders reads. Review 6, X9: the read returns the bound
 * (the database clock `dbNow`, lowered by `asOf`) and the resolved start on
 * every row, and one row of them alone when no order started.
 */
const makeDb = (rowsPerRead: any[][], dbNow = () => 1_000_000_000) => {
  const cursor = new Map<string, { startTime: number; orderId: string }>();
  const reads: any[] = [];
  const query = jest.fn(async (sql: string, options: any) => {
    const r = options?.replacements ?? {};
    if (/FROM order_sync_cursor/.test(sql)) {
      const row = cursor.get(r.name);
      return row ? [row] : [];
    }
    if (/INSERT INTO order_sync_cursor/.test(sql)) {
      cursor.set(r.name, { startTime: r.startTime, orderId: r.orderId });
      return [];
    }
    reads.push(r);
    const bound = Math.min(dbNow(), r.asOf ?? Infinity);
    const sinceTime = r.sinceTime ?? bound - r.firstWindow;
    const rows = rowsPerRead.shift() ?? [];
    return rows.length
      ? rows.map((row) => ({ bound, sinceTime, ...row }))
      : [{ bound, sinceTime, orderId: null, startTime: null, assetId: null }];
  });
  return { query, cursor, reads };
};

const make = (db: ReturnType<typeof makeDb>) => {
  const orderQueueService = { updateAssetBestOrder: jest.fn(async () => undefined) };
  const orderStateService = { refreshBestCollectionOffer: jest.fn(async () => undefined) };
  const tasks = new OrderTasksService(
    null as any,
    null as any,
    null as any,
    { query: db.query } as any,
    null as any,
    orderQueueService as any,
    null as any,
    orderStateService as any,
  );
  return { tasks, orderQueueService, orderStateService };
};

const TOKEN = `0x${'Ab'.repeat(20)}`;
const uuid = (n: number) => `00000000-0000-0000-0000-${n.toString(16).padStart(12, '0')}`;

describe('recomputeStartedOrders (W7 H5, review 5 V19)', () => {
  it('assets once each to the queue, collection offers once per contract to refreshBestCollectionOffer', async () => {
    const db = makeDb([
      [
        { startTime: 990, orderId: uuid(1), assetId: 'a1', collectionOffer: false, token: TOKEN, chainId: 1868 },
        { startTime: 991, orderId: uuid(2), assetId: 'a1', collectionOffer: false, token: TOKEN, chainId: 1868 },
        { startTime: 992, orderId: uuid(3), assetId: null, collectionOffer: true, token: TOKEN, chainId: 1868 },
        { startTime: 993, orderId: uuid(4), assetId: null, collectionOffer: true, token: TOKEN.toLowerCase(), chainId: 1868 },
        // an order without an NFT item (LEFT JOIN): counted, nothing to recompute
        { startTime: 994, orderId: uuid(5), assetId: null, collectionOffer: null, token: null, chainId: 1868 },
      ],
    ]);
    const { tasks, orderQueueService, orderStateService } = make(db);
    const result = await tasks.recomputeStartedOrders(1000);
    expect(orderQueueService.updateAssetBestOrder.mock.calls).toEqual([
      ['a1', null, UpdateAssetOrderCategory.ListingAndOffer],
    ]);
    expect(orderStateService.refreshBestCollectionOffer.mock.calls).toEqual([[TOKEN.toLowerCase(), 1868]]);
    // no stored position: the last STARTED_ORDERS_FIRST_WINDOW seconds
    expect(db.reads[0]).toMatchObject({
      sinceTime: null,
      sinceId: ZERO_UUID,
      asOf: 1000,
      firstWindow: STARTED_ORDERS_FIRST_WINDOW,
    });
    expect(result.since).toEqual({ startTime: 1000 - STARTED_ORDERS_FIRST_WINDOW, orderId: ZERO_UUID });
    // not a full batch: everything up to now is handled, and stored
    expect(result.next).toEqual({ startTime: 1000, orderId: MAX_UUID });
    expect(db.cursor.get('started-orders')).toEqual({ startTime: 1000, orderId: MAX_UUID });
  });

  it('V19: a new process continues from the stored position, however long the downtime', async () => {
    const db = makeDb([[], []]);
    await make(db).tasks.recomputeStartedOrders(1000);
    // the process stops; it starts again 5 h later
    await make(db).tasks.recomputeStartedOrders(1000 + 5 * 3600);
    expect(db.reads[1]).toMatchObject({ sinceTime: 1000, sinceId: MAX_UUID, asOf: 1000 + 5 * 3600 });
  });

  it('a full batch continues strictly after its last order, ties of start time included', async () => {
    // STARTED_ORDERS_BATCH orders, all in one second: the old window could not move past it
    const full = Array.from({ length: STARTED_ORDERS_BATCH }, (_, i) => ({
      startTime: 1001,
      orderId: uuid(i + 1),
      assetId: `a${i}`,
      collectionOffer: false,
      token: TOKEN,
      chainId: 1868,
    }));
    const db = makeDb([full, []]);
    const { tasks } = make(db);
    db.cursor.set('started-orders', { startTime: 1000, orderId: MAX_UUID });
    const first = await tasks.recomputeStartedOrders(1030);
    expect(db.reads[0]).toMatchObject({ sinceTime: 1000, sinceId: MAX_UUID, asOf: 1030 });
    expect(first.next).toEqual({ startTime: 1001, orderId: uuid(STARTED_ORDERS_BATCH) });
    await tasks.recomputeStartedOrders(1060);
    expect(db.reads[1]).toMatchObject({ sinceTime: 1001, sinceId: uuid(STARTED_ORDERS_BATCH) });
  });

  it('a failure does not advance the stored position', async () => {
    const db = makeDb([
      [{ startTime: 990, orderId: uuid(1), assetId: 'a1', collectionOffer: false, token: TOKEN, chainId: 1868 }],
      [],
    ]);
    const { tasks, orderQueueService } = make(db);
    orderQueueService.updateAssetBestOrder.mockRejectedValueOnce(new Error('redis down'));
    await expect(tasks.recomputeStartedOrders(1000)).rejects.toThrow('redis down');
    expect(db.cursor.size).toBe(0);
    await tasks.recomputeStartedOrders(1030);
    expect(db.reads[1].sinceTime).toBeNull(); // still no position
  });
});
