/**
 * Review 6, X9: recomputeStartedOrders filtered "offerable" with the
 * database clock (`start_time <= now()` in OFFERABLE_SO_SQL) but moved its
 * stored position up to Node's clock (Date.now()). With the API host's
 * clock ahead of Postgres, an order whose start time fell between the two
 * was not offerable yet, the position moved past it anyway, and no later
 * run looked at it again: its asset's stored best listing never included it.
 *
 * The fake database below does what the SQL says, for the statement as it
 * was (a `:now` bound from Node) and as it is (a bound read from now() in
 * the same statement). Against Postgres: order-sync-started.dbtest.ts.
 */
import { OrderTasksService } from './order.sync.service';

jest.mock('@/api/v3/order/order.service');

type Order = { id: string; startTime: number; assetId: string };

/** Postgres with its own clock: the cursor table and seaport_order (active, offerable from start_time on) */
const makeDb = (orders: Order[], clock: { db: number }) => {
  const cursor = new Map<string, { startTime: number; orderId: string }>();
  const after = (o: Order, t: number, id: string) =>
    o.startTime > t || (o.startTime === t && o.id > id);
  const query = jest.fn(async (sql: string, options: any) => {
    const r = options?.replacements ?? {};
    if (/FROM order_sync_cursor/.test(sql)) {
      const row = cursor.get(r.name);
      return row ? [row] : [];
    }
    if (/INSERT INTO order_sync_cursor/.test(sql)) {
      const prev = cursor.get(r.name);
      if (!prev || prev.startTime < r.startTime || (prev.startTime === r.startTime && prev.orderId < r.orderId)) {
        cursor.set(r.name, { startTime: r.startTime, orderId: r.orderId });
      }
      return [];
    }
    // the started-orders statement
    const dbNow = clock.db;
    const offerable = (o: Order) => o.startTime <= dbNow; // OFFERABLE_SO_SQL, database clock
    const bound = 'now' in r ? r.now : Math.min(dbNow, r.asOf ?? Infinity);
    const sinceTime = 'now' in r ? r.sinceTime : r.sinceTime ?? bound - r.firstWindow;
    const picked = orders
      .filter((o) => offerable(o) && after(o, sinceTime, r.sinceId) && o.startTime <= bound)
      .sort((a, b) => a.startTime - b.startTime || (a.id < b.id ? -1 : 1))
      .slice(0, r.batch)
      .map((o) => ({ bound, sinceTime, startTime: o.startTime, orderId: o.id, assetId: o.assetId, collectionOffer: false, token: null, chainId: 1868 }));
    if ('now' in r) return picked; // the statement as it was
    return picked.length ? picked : [{ bound, sinceTime, orderId: null, startTime: null, assetId: null }];
  });
  return { query, cursor };
};

const make = (db: ReturnType<typeof makeDb>) => {
  const orderQueueService = { updateAssetBestOrder: jest.fn(async () => undefined) };
  const tasks = new OrderTasksService(
    null as any,
    null as any,
    null as any,
    { query: db.query } as any,
    null as any,
    orderQueueService as any,
    null as any,
    { refreshBestCollectionOffer: jest.fn() } as any,
  );
  return { tasks, orderQueueService };
};

describe('X9: recomputeStartedOrders uses the database clock only', () => {
  afterEach(() => jest.restoreAllMocks());

  it('API host clock 60 s ahead of Postgres: an order starting in the gap is ranked once it starts', async () => {
    const clock = { db: 1_700_000_000 };
    const nodeAhead = 60;
    jest.spyOn(Date, 'now').mockImplementation(() => (clock.db + nodeAhead) * 1000);
    // starts 30 s from now by the database clock (30 s ago by Node's)
    const order: Order = { id: '00000000-0000-0000-0000-000000000001', startTime: clock.db + 30, assetId: 'gap-asset' };
    const db = makeDb([order], clock);
    db.cursor.set('started-orders', { startTime: clock.db - 30, orderId: 'ffffffff-ffff-ffff-ffff-ffffffffffff' });
    const { tasks, orderQueueService } = make(db);

    // the cron runs every 30 s, by the database clock
    for (let run = 0; run < 4; run += 1) {
      await tasks.recomputeStartedOrders();
      clock.db += 30;
    }
    expect(orderQueueService.updateAssetBestOrder).toHaveBeenCalledWith('gap-asset', null, expect.anything());
    // and the stored position never runs ahead of the database clock
    expect(db.cursor.get('started-orders')!.startTime).toBeLessThanOrEqual(clock.db);
  });

  it('a run reads no clock of its own (Date.now is not called)', async () => {
    const clock = { db: 1_700_000_000 };
    const spy = jest.spyOn(Date, 'now');
    const db = makeDb([], clock);
    await make(db).tasks.recomputeStartedOrders();
    expect(spy).not.toHaveBeenCalled();
  });
});
