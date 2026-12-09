import { processJobLocks, runExclusive } from './run-exclusive';
import { applyRound, DeadLetterStore, PollerEvent } from './poller-retry';
import { OrderStateService } from '@/core/order-state/order-state.service';
import { OrderState } from '@/core/order-state/order-state';

declare const describe: any, it: any, expect: any, jest: any;

/**
 * Review 5 V9: a run that the lock watchdog abandoned (or whose lock was
 * lost) kept executing its handlers next to the run that replaced it; only
 * checkpoint writes called run.check(). Now every handler write checks the
 * run's signal (assertRunActive, an AsyncLocalStorage of the run): the
 * abandoned run stops at its next write. Model: specs/JobLock.tla
 * `EffectWrite`, L5b_NoEffectAfterStop (as found "abortInHandlers").
 */
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** a run that hangs until `release()`, then goes on with `after` */
const abandonedRun = async (after: () => Promise<void>) => {
  let release!: () => void;
  const hung = new Promise<void>((resolve) => (release = resolve));
  let outcome: { ok: boolean; error?: unknown } | undefined;
  const ran = await runExclusive(
    processJobLocks(),
    `v9-${Math.random()}`,
    1,
    async () => {
      await hung; // e.g. an RPC call that does not answer
      try {
        await after();
        outcome = { ok: true };
      } catch (error) {
        outcome = { ok: false, error };
      }
    },
    undefined,
    { maxRunMs: 30, renewEveryMs: 1000 },
  );
  expect(ran).toBe(true); // the watchdog gave up on it
  release(); // the abandoned body wakes up
  await tick(20);
  return outcome;
};

describe('an abandoned run stops at its next write (review 5 V9)', () => {
  it('a state change (OrderStateService.transition) is refused, nothing reaches the database', async () => {
    const query = jest.fn().mockResolvedValue([[{ id: 'o', hash: '0x', chainId: 1 }]]);
    const service: any = Object.assign(Object.create(OrderStateService.prototype), {
      sequelize: { transaction: async (fn: (t: unknown) => unknown) => fn({}), query },
      labelHistory: jest.fn(),
      afterTransition: jest.fn(),
    });
    const outcome = await abandonedRun(async () => {
      await service.transition(['o'], OrderState.INVALIDATED);
    });
    expect(outcome?.ok).toBe(false);
    expect(`${(outcome?.error as Error)?.message}`).toMatch(/told to stop|lock lost/);
    expect(query).not.toHaveBeenCalled();
  });

  it('a poller round applies no further event and records no failure', async () => {
    const applied: string[] = [];
    const store: DeadLetterStore = {
      find: async () => new Map(),
      recordFailure: jest.fn(),
      resolve: jest.fn(),
    };
    const events: PollerEvent<null>[] = ['a', 'b'].map((key, i) => ({
      key,
      blockNumber: i + 1,
      payload: null,
      item: null,
    }));
    const outcome = await abandonedRun(async () => {
      await applyRound(
        events,
        async (event) => {
          applied.push(event.key);
        },
        store,
        { concurrency: 1, logger: { error: jest.fn(), warn: jest.fn() }, label: 'v9' },
      );
    });
    expect(outcome?.ok).toBe(false);
    expect(applied).toEqual([]);
    expect(store.recordFailure).not.toHaveBeenCalled();
  });

  it('outside a run, and in a run that was not told to stop, writes go ahead', async () => {
    const query = jest.fn().mockResolvedValue([[]]);
    const service: any = Object.assign(Object.create(OrderStateService.prototype), {
      sequelize: { transaction: async (fn: (t: unknown) => unknown) => fn({}), query },
      labelHistory: jest.fn(),
      afterTransition: jest.fn(),
    });
    await service.transition(['o'], OrderState.INVALIDATED);
    await runExclusive(processJobLocks(), `v9-ok-${Math.random()}`, 1, async () => {
      await service.transition(['o'], OrderState.INVALIDATED);
    });
    expect(query).toHaveBeenCalledTimes(2);
  });
});
