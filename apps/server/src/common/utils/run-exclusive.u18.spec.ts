import { processJobLocks, runExclusive } from './run-exclusive';
import { confirmRanges, firstRead, JsonRpcBatch, RangeRead, RangeReadStore } from './poller-logs';

/**
 * U18 (review 4). runExclusive had no maximum run time: a run that hangs
 * renewed its lock for ever and the job never ran again (specs/JobLock.tla
 * L4). And the pollers' second read wrote its finalisation / rewind without
 * run.check() (L5).
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('runExclusive watchdog (U18)', () => {
  it('a hung run is told to stop after maxRunMs, its lock is released, the job runs again', async () => {
    const locks = processJobLocks();
    let release: () => void = () => undefined;
    let checkThrewLater = false;
    let signal: AbortSignal | undefined;
    const errors: string[] = [];
    const logger = { error: (m: string) => errors.push(m), warn: () => undefined, debug: () => undefined } as any;

    const first = runExclusive(
      locks,
      'hung-job',
      60,
      async (run) => {
        signal = run.signal;
        await new Promise<void>((resolve) => (release = resolve)); // hangs
        try {
          run.check();
        } catch {
          checkThrewLater = true;
        }
      },
      logger,
      { renewEveryMs: 10, maxRunMs: 80 },
    );
    // without the watchdog this never settles
    const outcome = await Promise.race([first.then(() => 'returned'), sleep(1000).then(() => 'hung')]);
    expect(outcome).toBe('returned');
    expect(signal?.aborted).toBe(true);
    expect(errors.some((m) => m.includes('max run time'))).toBe(true);

    // the lock is free and the in-process flag cleared: the job runs again
    expect(await runExclusive(locks, 'hung-job', 60, async () => undefined)).toBe(true);

    // the abandoned body wakes up: it can not write any more
    release();
    await sleep(10);
    expect(checkThrewLater).toBe(true);
  });

  it('a run that ends in time is not affected', async () => {
    const locks = processJobLocks();
    let aborted = true;
    expect(
      await runExclusive(
        locks,
        'quick-job',
        60,
        async (run) => {
          await sleep(20);
          aborted = run.signal.aborted;
        },
        undefined,
        { renewEveryMs: 5, maxRunMs: 500 },
      ),
    ).toBe(true);
    expect(aborted).toBe(false);
  });
});

describe('confirmRanges checks the lock before every write (U18)', () => {
  const memoryStore = (reads: RangeRead[]) => {
    const writes: string[] = [];
    const store: RangeReadStore = {
      record: async () => void writes.push('record'),
      pending: async () => reads,
      finalize: async () => void writes.push('finalize'),
      forgetFrom: async () => void writes.push('forget'),
    };
    return { store, writes };
  };
  // a node that has every block and no logs
  const emptyChain: JsonRpcBatch = async (calls) =>
    calls.map((call) =>
      call.method === 'eth_getBlockByNumber'
        ? { result: { number: (call.params[0] as string), hash: '0xabc' } }
        : { result: [] },
    );
  const lost = () => {
    throw new Error('job lock lost');
  };

  it('no finalisation once the lock was lost', async () => {
    const { store, writes } = memoryStore([firstRead([], 1, 10)]);
    await expect(
      confirmRanges({
        batch: emptyChain, filters: [{ address: '0x1' }], store,
        readCheckpoint: 10, latestBlock: 100, confirmations: 5,
        rewind: async () => void writes.push('rewind'), check: lost,
      }),
    ).rejects.toThrow('job lock lost');
    expect(writes).toEqual([]);
  });

  it('no rewind once the lock was lost', async () => {
    // the first read saw a log, the second read sees none: a rewind is due
    const first = firstRead(
      [{ blockNumber: 5, blockHash: '0x1', transactionHash: '0x2', logIndex: 0, address: '0x1' }],
      1,
      10,
    );
    const { store, writes } = memoryStore([first]);
    await expect(
      confirmRanges({
        batch: emptyChain, filters: [{ address: '0x1' }], store,
        readCheckpoint: 10, latestBlock: 100, confirmations: 5,
        rewind: async () => void writes.push('rewind'), check: lost,
      }),
    ).rejects.toThrow('job lock lost');
    expect(writes).toEqual([]);
  });
});
