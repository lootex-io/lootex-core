import {
  DeadLetterState,
  DeadLetterStore,
  PollerEvent,
  TransientError,
  applyRound,
  fromRpc,
  isNodeFailure,
  isTransientError,
  dispositionOf,
  progressAfterRound,
  retryBackoffMs,
} from './poller-retry';

// An in-memory poller_dead_letter with the same rules as PollerDeadLetterDao.
const memoryStore = (maxAttempts: number, maxBackoffMs: number, clock: { now: number }) => {
  const rows = new Map<string, DeadLetterState & { id: string; transientFailures?: number }>();
  let nextId = 1;
  const store: DeadLetterStore = {
    find: async (keys) =>
      new Map(keys.filter((k) => rows.has(k)).map((k) => [k, rows.get(k)!])),
    recordFailure: async (event, _error, options) => {
      const row = rows.get(event.key) ?? {
        id: String(nextId++),
        status: 'retrying' as const,
        attempts: 0,
        transientFailures: 0,
        nextAttemptAt: new Date(0),
      };
      if (options?.transient) {
        // not an attempt: never parks
        row.transientFailures = (row.transientFailures ?? 0) + 1;
        if (row.status === 'resolved') row.status = 'retrying';
        row.nextAttemptAt = new Date(clock.now + retryBackoffMs(row.transientFailures, maxBackoffMs));
        rows.set(event.key, row);
        return { attempts: row.attempts, status: row.status, id: row.id };
      }
      row.attempts += 1;
      row.status = row.attempts >= maxAttempts ? 'parked' : 'retrying';
      row.nextAttemptAt = new Date(clock.now + retryBackoffMs(row.attempts, maxBackoffMs));
      rows.set(event.key, row);
      return { attempts: row.attempts, status: row.status, id: row.id };
    },
    // review 10 T2: the store is told each applied event's block
    resolve: async (applied) => {
      for (const { key: k } of applied) {
        const row = rows.get(k);
        if (row) row.status = 'resolved';
      }
    },
  };
  return { store, rows };
};

const silent = { error: () => undefined, warn: () => undefined };

// A deterministic pseudo-random generator, so a failing seed can be replayed.
const rng = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};

describe('poller retry and dead letters', () => {
  it('backs off exponentially up to the cap', () => {
    expect([1, 2, 3, 4, 10].map((a) => retryBackoffMs(a, 5000))).toEqual([
      1000, 2000, 4000, 5000, 5000,
    ]);
  });

  it('applies new and resolved events, waits for retrying ones that are not due, skips parked ones', () => {
    const now = new Date(10_000);
    expect(dispositionOf(undefined, now)).toBe('apply');
    expect(dispositionOf({ status: 'resolved', attempts: 3, nextAttemptAt: new Date(99_999) }, now)).toBe('apply');
    expect(dispositionOf({ status: 'retrying', attempts: 1, nextAttemptAt: new Date(9_000) }, now)).toBe('apply');
    expect(dispositionOf({ status: 'retrying', attempts: 1, nextAttemptAt: new Date(11_000) }, now)).toBe('wait');
    expect(dispositionOf({ status: 'parked', attempts: 20, nextAttemptAt: new Date(0) }, now)).toBe('skip');
  });

  it('stops progress in front of a failing event and moves past it once it is parked', async () => {
    const clock = { now: 0 };
    const { store, rows } = memoryStore(3, 1000, clock);
    const events: PollerEvent<number>[] = [1, 2, 3].map((b) => ({
      key: `tx${b}:0`,
      blockNumber: b,
      payload: {},
      item: b,
    }));
    const applied: number[] = [];
    const apply = async (e: PollerEvent<number>) => {
      if (e.item === 2) throw new Error('poison');
      applied.push(e.item);
    };
    const progress: number[] = [];
    for (let round = 0; round < 3; round++) {
      const r = await applyRound(events, apply, store, {
        concurrency: 2, logger: silent, label: 'test', now: () => new Date(clock.now),
      });
      progress.push(progressAfterRound(3, r.blocked));
      clock.now += 10_000;
    }
    expect(progress).toEqual([1, 1, 3]);
    expect(rows.get('tx2:0')).toMatchObject({ status: 'parked', attempts: 3 });
    expect(applied.filter((b) => b === 1)).toHaveLength(3); // safe to repeat
  });

  // R13: the shapes an RPC outage takes, and the ones that are the handler's.
  // S17 (review 2) changed the contract: these shapes are classified where an
  // RPC request is made (`fromRpc`); afterwards only the type counts
  // (TransientError, database outage), never the text.
  it('tells an RPC / network failure from a handler failure', () => {
    const transient = [
      new TransientError('node behind'),
      // ethers v5: a failed eth_call that is not a revert
      Object.assign(new Error('missing revert data in call exception'), {
        code: 'CALL_EXCEPTION',
        data: '0x',
        error: { body: '{"error":{"code":-32000,"message":"e2e: injected RPC failure"}}' },
      }),
      Object.assign(new Error('missing revert data in call exception'), {
        code: 'CALL_EXCEPTION',
        data: '0x',
        error: { body: '{"error":{"code":-32000,"message":"header not found"}}' },
      }),
      Object.assign(new Error('could not detect network'), { code: 'NETWORK_ERROR' }),
      Object.assign(new Error('bad response'), { code: 'SERVER_ERROR', status: 503 }),
      Object.assign(new Error('x'), { status: 429 }),
      // ethers v5, a JSON-RPC error answer to eth_getBlockByHash
      Object.assign(new Error('e2e: injected RPC failure'), { code: -32000 }),
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:8545'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('wrapped'), { cause: { code: 'TIMEOUT' } }),
    ];
    const deterministic = [
      new Error('asset 0xabc/1 could not be imported'),
      Object.assign(new Error('call revert exception'), { code: 'CALL_EXCEPTION', data: '0xdf2d9b42' }),
      Object.assign(new Error('x'), {
        code: 'CALL_EXCEPTION',
        data: '0x',
        error: { message: 'execution reverted' },
      }),
      new Error('null value in column "hash" violates not-null constraint'),
      Object.assign(new Error('execution reverted'), { code: -32000 }),
      Object.assign(new Error('invalid params'), { code: -32602 }),
      'a string',
      // S17: text alone no longer makes an error transient
      new Error('header not found'),
      Object.assign(new Error('chain read getOrderStatus failed: timeout'), {
        cause: new Error('timeout'),
      }),
    ];
    // at the RPC boundary
    expect(transient.map((e) => isTransientError(fromRpc(e, 'rpc')))).toEqual(transient.map(() => true));
    expect(transient.map(isNodeFailure)).toEqual(transient.map(() => true));
    expect(deterministic.map((e) => isTransientError(fromRpc(e, 'rpc')))).toEqual(
      deterministic.map(() => false),
    );
    // ... and as OrderStateService.call wraps the boundary's error after its retries
    const wrapped = Object.assign(new Error('chain read ownerOf failed'), {
      cause: fromRpc(transient[2], 'eth_call ownerOf'),
    });
    expect(isTransientError(wrapped)).toBe(true);
    // not through the boundary: only a TransientError is transient
    expect(transient.map(isTransientError)).toEqual(transient.map((e) => e instanceof TransientError));
  });

  it('an RPC outage longer than the attempt budget parks nothing; the events are applied once it recovers', async () => {
    const clock = { now: 0 };
    const maxAttempts = 3;
    const { store, rows } = memoryStore(maxAttempts, 1000, clock);
    const events: PollerEvent<number>[] = [1, 2].map((b) => ({
      key: `tx${b}:0`,
      blockNumber: b,
      payload: {},
      item: b,
    }));
    let rpcDown = true;
    const applied = new Set<number>();
    const apply = async (e: PollerEvent<number>) => {
      if (rpcDown) {
        // as OrderStateService.call throws it: the RPC boundary's error as cause
        throw Object.assign(new Error('chain read getOrderStatus failed'), {
          cause: fromRpc(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }), 'eth_call'),
        });
      }
      applied.add(e.item);
    };
    let progress = 0;
    for (let round = 0; round < 4 * maxAttempts; round++) {
      const r = await applyRound(events, apply, store, {
        concurrency: 2, logger: silent, label: 'test', now: () => new Date(clock.now),
      });
      expect(r.parked).toEqual([]);
      progress = progressAfterRound(2, r.blocked);
      expect(progress).toBe(0);
      clock.now += 10_000;
    }
    expect([...rows.values()].map((row) => row.status)).toEqual(['retrying', 'retrying']);
    expect([...rows.values()].map((row) => row.attempts)).toEqual([0, 0]);

    rpcDown = false;
    const r = await applyRound(events, apply, store, {
      concurrency: 2, logger: silent, label: 'test', now: () => new Date(clock.now),
    });
    expect(progressAfterRound(2, r.blocked)).toBe(2);
    expect([...applied]).toEqual([1, 2]);
    expect([...rows.values()].map((row) => row.status)).toEqual(['resolved', 'resolved']);
  });

  // The property of specs/PollerProgress.tla, on the real round function:
  // S7: progress never passes an event that is neither applied nor parked;
  // L : once failures stop being drawn, every event ends up applied or parked.
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('random fault schedules (seed %i)', async (seed) => {
    const random = rng(seed);
    const maxAttempts = 4;
    const clock = { now: 0 };
    const { store, rows } = memoryStore(maxAttempts, 4000, clock);
    const blocks = 12;
    const events: PollerEvent<number>[] = Array.from({ length: blocks }, (_, i) => ({
      key: `tx${i + 1}:0`,
      blockNumber: i + 1,
      payload: {},
      item: i + 1,
    }));
    const poison = new Set(events.filter(() => random() < 0.2).map((e) => e.item));
    const applied = new Set<number>();
    let progress = 0;
    for (let round = 0; round < 200 && progress < blocks; round++) {
      const from = progress + 1;
      const to = Math.min(blocks, from + Math.floor(random() * 4));
      const range = events.filter((e) => e.blockNumber >= from && e.blockNumber <= to);
      const transient = round < 40; // transient failures only for a while
      const r = await applyRound(
        range,
        async (e) => {
          if (poison.has(e.item) || (transient && random() < 0.3)) {
            throw new Error('fail');
          }
          applied.add(e.item);
        },
        store,
        { concurrency: 3, logger: silent, label: 'test', now: () => new Date(clock.now) },
      );
      progress = Math.max(progress, progressAfterRound(to, r.blocked));
      for (let b = 1; b <= progress; b++) {
        const parked = rows.get(`tx${b}:0`)?.status === 'parked';
        expect(applied.has(b) || parked).toBe(true);
      }
      clock.now += 1000 + Math.floor(random() * 3000);
    }
    expect(progress).toBe(blocks);
    for (const e of events) {
      const parked = rows.get(e.key)?.status === 'parked';
      // (an event applied once can still be parked later: it is handled again
      // while a later block of its range is retried, and may fail then)
      expect(applied.has(e.item) || parked).toBe(true);
      if (poison.has(e.item)) expect(parked).toBe(true);
    }
  });
});

// review 8, Z15 at the RPC boundary (W2 handoff H3): a gateway text that
// merely MENTIONS "revert" is the node's failure, not the contract's answer
// (as found it counted toward EVENT_POLLER_MAX_ATTEMPTS and could park a
// healthy event)
describe('review 8 Z15: isNodeFailure and the word "revert"', () => {
  it('a gateway error mentioning "revert" is a node failure; "execution reverted" and revert data are not', () => {
    const gateway = Object.assign(new Error('missing revert data in call exception'), {
      code: 'CALL_EXCEPTION',
      data: '0x',
      error: { body: '{"error":{"code":-32000,"message":"gateway: request reverted by rate limiter"}}' },
    });
    const jsonRpc = Object.assign(new Error('upstream reverted to standby'), { code: -32000 });
    expect(isNodeFailure(gateway)).toBe(true);
    expect(isNodeFailure(jsonRpc)).toBe(true);
    const revert = Object.assign(new Error('x'), {
      code: 'CALL_EXCEPTION',
      data: '0x',
      error: { body: '{"error":{"code":3,"message":"execution reverted","data":"0x"}}' },
    });
    const revertText = Object.assign(new Error('x'), { code: -32000, message: 'execution reverted: not owner' });
    expect(isNodeFailure(revert)).toBe(false);
    expect(isNodeFailure(revertText)).toBe(false);
  });
});
