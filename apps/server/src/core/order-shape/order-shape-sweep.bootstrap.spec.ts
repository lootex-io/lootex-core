import { OrderShapeSweepService, STARTUP_JOBS } from './order-shape-sweep.service';

declare const describe: any, it: any, expect: any, jest: any;

/**
 * Review 7 Y5 / review 8 Z5 (class rule A4; model specs/SignedOrderRepair.tla
 * "retryOnTimer", "retryDeferred"): the start-up steps are jobs of the
 * StartupJobRunner (core/startup-jobs). The signed item order repair runs
 * under its job lock; the hash check and the shape sweep run only after it
 * (the rows it has not reached have no item_index: they would report /
 * invalidate recoverable orders) - on THIS replica too once the repair is
 * done anywhere, not "left to the replica that repairs" (as found: skipped
 * until the next start). The other steps do not wait for the repair.
 *
 * Review 7's version of this spec asserted the as-found skip ("the hash
 * check and the shape sweep are left to it"); review 8 Z5 replaced it: a
 * held lock now means "pending, retried", see startup-job-runner.dbtest.ts.
 */
const serviceWith = (repair: Record<string, unknown> = {}) => {
  const calls: string[] = [];
  const step = (name: string, value: unknown = undefined) =>
    jest.fn(async () => {
      calls.push(name);
      return value;
    });
  const service: any = Object.create(OrderShapeSweepService.prototype);
  Object.assign(service, {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    runRepair: step('repair', {
      looked: 2,
      matched: 1,
      problems: [],
      deferred: 0,
      retryLater: 0,
      alerted: 0,
      refreshed: 1,
      invalidated: [],
      ...repair,
    }),
    checkSignedOrderHashes: step('hash check', { open: 1, failing: [], invalidated: [] }),
    sweep: step('shape sweep', { open: 1, failing: [], invalidated: [] }),
    invalidateCollectionOffersWithoutNftTarget: step('collection offer targets', { checked: 0, invalidated: [], unknown: [] }),
    orderStateService: {
      invalidateQuarantinedOrders: step('quarantined orders'),
      invalidateCounterAhead: step('counter check'),
    },
  });
  return { service, calls };
};

const ctx = (firstRunHere = true) => ({
  run: { signal: new AbortController().signal, check: () => undefined },
  firstRunHere,
  previous: {},
});

describe('Z5: the start-up steps are jobs', () => {
  it('every step is a job, in order; the hash check and the sweep run after the repair', () => {
    const { service } = serviceWith();
    const jobs = service.startupJobs();
    expect(jobs.map((j: any) => j.name)).toEqual([
      STARTUP_JOBS.repair,
      STARTUP_JOBS.hashCheck,
      STARTUP_JOBS.shapeSweep,
      STARTUP_JOBS.collectionOfferTargets,
      STARTUP_JOBS.quarantinedOrders,
      STARTUP_JOBS.counterCheck,
    ]);
    const after = Object.fromEntries(jobs.map((j: any) => [j.name, j.after ?? []]));
    expect(after[STARTUP_JOBS.hashCheck]).toEqual([STARTUP_JOBS.repair]);
    expect(after[STARTUP_JOBS.shapeSweep]).toEqual([STARTUP_JOBS.repair, STARTUP_JOBS.hashCheck]);
    expect(after[STARTUP_JOBS.collectionOfferTargets]).toEqual([]);
    // the repair keeps its job lock name (review 7 Y5)
    expect(jobs[0].lockName).toBe('signed-item-order-repair');
  });

  it('the repair is complete only when no deferred order is left to retry', async () => {
    const done = serviceWith().service.startupJobs()[0];
    expect((await done.run(ctx())).complete).toBe(true);
    const deferred = serviceWith({ deferred: 1, retryLater: 1 }).service.startupJobs()[0];
    expect(await deferred.run(ctx())).toMatchObject({ complete: false, progress: { deferred: 1, retryLater: 1 } });
    // at the alert limit: not retried by this process any more
    const alerted = serviceWith({ deferred: 1, retryLater: 0, alerted: 1 }).service.startupJobs()[0];
    expect((await alerted.run(ctx())).complete).toBe(true);
  });

  it('a retry within the process leaves out the orders already alerted; the first run of a start tries them', async () => {
    const { service } = serviceWith();
    const repair = service.startupJobs()[0];
    await repair.run(ctx(true));
    await repair.run(ctx(false));
    expect(service.runRepair.mock.calls.map(([o]: any) => o.skipAlerted)).toEqual([false, true]);
  });

  it('a collection offer target the chain could not be asked about keeps the job pending', async () => {
    const { service } = serviceWith();
    service.invalidateCollectionOffersWithoutNftTarget = jest.fn(async () => ({ checked: 1, invalidated: [], unknown: ['o1'] }));
    const job = service.startupJobs()[3];
    expect(await job.run(ctx())).toMatchObject({ complete: false, progress: { undecided: 1 } });
  });
});
