import { OrderStateService } from './order-state.service';
import { EventPollerService } from '@/microservice/event-poller/event-poller.service';

declare const describe: any, it: any, expect: any, jest: any;

/**
 * Review 6 X16: the retries of failed side re-derivations
 * (`OrderStateService.retryFailedRevalidations`) ran serially at the START
 * of every Seaport poller round, before its event range, with no row or
 * time budget: an order whose contract's reads never answer (3 x 10 s per
 * call, up to 50 rows) used up the round and the range was never read.
 * Now: after the range, a row / time budget per round, each row cut off
 * after a timeout, and a per-contract circuit breaker.
 * Model: specs/PollerProgress.tla "retryAfterRange",
 * PollerProgress.sideretry.live.cfg.
 */
const HUNG = '0x00000000000000000000000000000000000000ee';
const GOOD = '0x00000000000000000000000000000000000000aa';

const deadLetterRow = (orderId: string) => ({
  eventKey: orderId,
  blockNumber: 100,
  payload: { orderId },
});

const retryService = (rows: string[]) => {
  const applied: string[] = [];
  const recorded: { key: string; transient?: boolean }[] = [];
  const service: any = Object.assign(Object.create(OrderStateService.prototype), {
    logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
    retryBreaker: new Map(),
    pollerDeadLetterDao: {
      requeued: async () => rows.map(deadLetterRow),
      storeFor: () => ({
        find: async () => new Map(),
        recordFailure: async (event: { key: string }, _m: string, o: { transient?: boolean }) => {
          recorded.push({ key: event.key, transient: o?.transient });
          return { attempts: 0, status: 'retrying', id: '1', transientFailures: 1 };
        },
        resolve: async () => undefined,
      }),
    },
    // the NFT contract of each order: h* on the hung contract
    nftContractsOf: async () =>
      new Map(rows.map((id) => [id, [id.startsWith('h') ? HUNG : GOOD]])),
    revalidate: jest.fn((id: string) =>
      id.startsWith('h')
        ? new Promise(() => undefined) // its ownerOf never answers
        : Promise.resolve(applied.push(id) && 'active'),
    ),
    refreshDerived: jest.fn(),
  });
  return { service, applied, recorded };
};

describe('X16: retries of failed side re-derivations are budgeted and circuit-broken', () => {
  it('a row whose contract hangs is cut off, opens its contract\'s breaker; the other rows are still retried', async () => {
    const { service, applied, recorded } = retryService(['h1', 'g1', 'h2', 'g2']);
    const started = Date.now();
    const done = await service.retryFailedRevalidations(1868, {
      rowTimeoutMs: 50,
      budgetMs: 5_000,
      breakerOpenMs: 60_000,
    });
    // bounded: one timeout, not one per hung row, and never "for ever"
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(done).toBe(2);
    expect(applied).toEqual(['g1', 'g2']);
    // h1 timed out (transient: retried later); h2 was not even tried
    expect(recorded).toEqual([{ key: 'h1', transient: true }]);
    expect(service.revalidate).not.toHaveBeenCalledWith('h2', expect.anything());

    // the next round: the breaker is still open, the hung contract is skipped
    const next = retryService(['h1', 'h2']);
    next.service.retryBreaker = service.retryBreaker;
    expect(await next.service.retryFailedRevalidations(1868, { rowTimeoutMs: 50 })).toBe(0);
    expect(next.service.revalidate).not.toHaveBeenCalled();
    expect(next.service.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/circuit breaker open/));
  });

  it('at most maxRows rows per round', async () => {
    const { service, applied } = retryService(['g1', 'g2', 'g3', 'g4']);
    expect(await service.retryFailedRevalidations(1868, { maxRows: 2 })).toBe(2);
    expect(applied).toEqual(['g1', 'g2']);
  });
});

describe('X16: the Seaport poller retries after its event range, never in front of it', () => {
  it('pollRound does not retry side re-derivations; evmPoll does, after pollRound', async () => {
    const order: string[] = [];
    const poller: any = Object.assign(Object.create(EventPollerService.prototype), {
      logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      cacheService: {},
      orderStateService: {
        retryFailedRevalidations: jest.fn(async () => {
          order.push('retry');
          return 0;
        }),
      },
    });
    poller.eventProvider = () => ({});
    poller.getLastPolledBlockNumber = async () => 10;
    poller.eventPollerDao = { getLatestBlockNumber: async () => 12 };
    poller.retryRequeued = async () => undefined;
    poller.confirmFinality = async () => {
      order.push('range');
      return false;
    };
    // caught up: nothing to read after the finality check
    await poller.pollRound(1868, [], 10);
    expect(order).toEqual(['range']);
    expect(poller.orderStateService.retryFailedRevalidations).not.toHaveBeenCalled();

    // evmPoll: the round, then the retries
    const source = EventPollerService.prototype.evmPoll.toString();
    expect(source.indexOf('pollRound(')).toBeGreaterThan(-1);
    expect(source.indexOf('retrySideFailures(')).toBeGreaterThan(source.indexOf('pollRound('));
    await poller.retrySideFailures(1868);
    expect(order).toEqual(['range', 'retry']);
  });
});
