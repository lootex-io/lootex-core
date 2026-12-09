import { OrderService } from '@/api/v3/order/order.service';
import { OrderTasksService } from './order.sync.service';

jest.mock('@/api/v3/order/order.service');

/**
 * Review 2 (tasks/*): the 30-second cron must not overlap itself, in one
 * process or across API replicas (a slow sweep used to be started again
 * every 30 s, each run labelling the same orders).
 */
describe('OrderTasksService overlap guard', () => {
  const make = (locks: Map<string, string>) => {
    let release: () => void = () => undefined;
    const orderService = {
      syncExpiredOrders: jest.fn(
        () => new Promise((resolve) => (release = () => resolve({}))),
      ),
    } as unknown as OrderService;
    // the job locks of runExclusive (JobLocks: owner token, T9), shared by
    // the "replicas" of one test
    const cache = {
      acquire: jest.fn(async (key: string, token: string) => {
        if (locks.has(key)) return false;
        locks.set(key, token);
        return true;
      }),
      renew: jest.fn(async (key: string, token: string) => locks.get(key) === token),
      release: jest.fn(async (key: string, token: string) =>
        locks.get(key) === token ? locks.delete(key) : false,
      ),
    };
    const service = new OrderTasksService(
      null as any,
      null as any,
      null as any,
      { query: jest.fn().mockResolvedValue([]) } as any,
      orderService,
      null as any,
      cache as any,
      null as any, // OrderStateService (W7 H5)
    );
    return { service, orderService, release: () => release() };
  };

  it('a run that starts while one is in progress does nothing', async () => {
    const { service, orderService, release } = make(new Map());
    const first = service.handleCron();
    await new Promise((r) => setImmediate(r));
    await service.handleCron();
    expect(orderService.syncExpiredOrders).toHaveBeenCalledTimes(1);
    release();
    await first;
    // and the lock is released afterwards
    const third = service.handleCron();
    await new Promise((r) => setImmediate(r));
    expect(orderService.syncExpiredOrders).toHaveBeenCalledTimes(2);
    release();
    await third;
  });

  it('another replica holding the lock: this one skips', async () => {
    const locks = new Map<string, string>();
    const a = make(locks);
    const b = make(locks);
    const first = a.service.handleCron();
    await new Promise((r) => setImmediate(r));
    await b.service.handleCron();
    expect(b.orderService.syncExpiredOrders).not.toHaveBeenCalled();
    a.release();
    await first;
  });
});
