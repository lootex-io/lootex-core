import { AsyncLocalStorage } from 'async_hooks';
import { randomBytes } from 'crypto';
import { Logger } from '@nestjs/common';
import type { CacheService } from '@/common/cache/cache.service';

/**
 * A lock with an owner: whoever acquired it with `token` is the only one who
 * can extend or delete it (T9, review 3). As found the lock was a bare
 * `SET NX EX` deleted with a plain DEL: a run that outlived its TTL deleted
 * the lock of the replica that had taken it over.
 */
export interface JobLocks {
  /** SET key token NX EX ttl: true for the one caller that created it */
  acquire(key: string, token: string, ttlSeconds: number): Promise<boolean>;
  /** extends the TTL if the key still holds `token` (else false: lost) */
  renew(key: string, token: string, ttlSeconds: number): Promise<boolean>;
  /** deletes the key if it still holds `token` (else false: not ours any more) */
  release(key: string, token: string): Promise<boolean>;
}

// compare-and-expire / compare-and-delete, atomic in Redis
const RENEW_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], tonumber(ARGV[2])) else return 0 end`;
const RELEASE_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

type RedisClient = {
  set(key: string, value: string, ...args: (string | number)[]): Promise<string | null>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
};

/** The locks in Redis (an ioredis client). */
export const redisJobLocks = (redis: RedisClient): JobLocks => ({
  acquire: async (key, token, ttlSeconds) =>
    (await redis.set(key, token, 'EX', ttlSeconds, 'NX')) === 'OK',
  renew: async (key, token, ttlSeconds) =>
    Number(await redis.eval(RENEW_SCRIPT, 1, key, token, ttlSeconds)) === 1,
  release: async (key, token) => Number(await redis.eval(RELEASE_SCRIPT, 1, key, token)) === 1,
});

/** The locks of one process (a cache store without Redis: one replica). */
export const processJobLocks = (now: () => number = Date.now): JobLocks => {
  const held = new Map<string, { token: string; until: number }>();
  const holder = (key: string) => {
    const lock = held.get(key);
    if (lock && lock.until <= now()) held.delete(key);
    return held.get(key);
  };
  return {
    acquire: async (key, token, ttlSeconds) => {
      if (holder(key)) return false;
      held.set(key, { token, until: now() + ttlSeconds * 1000 });
      return true;
    },
    renew: async (key, token, ttlSeconds) => {
      if (holder(key)?.token !== token) return false;
      held.set(key, { token, until: now() + ttlSeconds * 1000 });
      return true;
    },
    release: async (key, token) => {
      if (holder(key)?.token !== token) return false;
      held.delete(key);
      return true;
    },
  };
};

const thisProcess = processJobLocks();
const fallbackLogger = new Logger('runExclusive');

/**
 * The locks behind a CacheService: its Redis client, or (an in-memory cache
 * store, or no cache at all, as in unit tests) this process's locks.
 */
export const jobLocksOf = (source: JobLocks | CacheService | undefined): JobLocks => {
  if (typeof (source as JobLocks)?.acquire === 'function') return source as JobLocks;
  const client = (source as CacheService)?.redisClient?.() as RedisClient | undefined;
  return client ? redisJobLocks(client) : thisProcess;
};

/** Thrown by `run.check()` when the run's lock was lost. */
export class JobLockLostError extends Error {}

export interface ExclusiveRun {
  /** aborted once a renewal finds the lock gone (expired or taken over) */
  signal: AbortSignal;
  /** throws JobLockLostError if the lock was lost: call it between steps */
  check(): void;
}

const running = new Set<string>();

/**
 * Review 7, Y1: a job lock that can not be taken because the state store
 * (Redis) failed - down, out of memory (noeviction), a command timed out -
 * is neither "running elsewhere" nor a reason to run without the lock. The
 * round is skipped, logged at ERROR level every time it is attempted (the
 * operator must see that no poller round runs), and the job is not
 * attempted again in this process before a backoff (1 s, doubling, at most
 * LOCK_FAILURE_MAX_BACKOFF_MS) has passed; the first successful
 * acquisition resets it. As found the error escaped runExclusive: pollers
 * logged it, @Cron callers left it unhandled, and nothing slowed the retries.
 */
export const LOCK_FAILURE_MAX_BACKOFF_MS = 60_000;
const lockFailures = new Map<string, { failures: number; notBefore: number }>();

/** for tests: forget the backoff state */
export const resetLockFailureBackoff = () => lockFailures.clear();

/**
 * Review 5 V9: the run a piece of code executes in, whatever its call depth
 * (handlers, DAOs, OrderStateService). A body that the watchdog abandoned or
 * whose lock was lost keeps running until its next await settles; every
 * write it would do after that is refused by `assertRunActive`. Model:
 * specs/JobLock.tla `EffectWrite`, L5b (as found "abortInHandlers").
 */
const currentRun = new AsyncLocalStorage<{ name: string; signal: AbortSignal }>();

/**
 * Throws JobLockLostError when the code runs inside a `runExclusive` body
 * that was told to stop (lock lost, or abandoned by the watchdog). Called
 * before every write of a poller / job handler (order state, history rows,
 * owners, checkpoints). Outside a run (API requests, tests) it does nothing.
 */
export const assertRunActive = (what?: string): void => {
  const run = currentRun.getStore();
  if (run?.signal.aborted) {
    throw new JobLockLostError(
      `${run.name}: the run was told to stop (job lock lost or max run time); ${what ?? 'write'} refused`,
    );
  }
};

/** The signal of the run the caller executes in, if any. */
export const currentRunSignal = (): AbortSignal | undefined => currentRun.getStore()?.signal;

/**
 * U18 (review 4): a run still going after this many TTLs is told to stop
 * (`signal` aborted, `check()` throws), its lock is no longer renewed but
 * released, and the job is free to run again (in this process too). As found
 * a hung run (an await that never settles) renewed its lock for ever and the
 * job never ran again on any replica. Model: specs/JobLock.tla `Watchdog`,
 * L4 / L5.
 */
export const MAX_RUN_TTLS = 10;

/**
 * Review 4 (found by e2e 12 F9 once a held RPC call sat inside the locked
 * round): a poller killed in the middle of a round leaves its lock behind
 * until the TTL runs out, and its successor (the restarted container) waits
 * that long before polling. 30 s (renewed every 10 s) bounds that wait; the
 * maximum run time stays 20 minutes (the watchdog is not tied to the TTL
 * for pollers: a long catch-up round must not be cut).
 */
export const POLLER_LOCK_TTL_SECONDS = 30;
export const POLLER_MAX_RUN_MS = 20 * 60 * 1000;

/**
 * Runs `fn` unless a run under the same `name` is already in progress — in
 * this process (a flag) or in another replica (a Redis lock of `ttlSeconds`
 * that holds a random owner token). While `fn` runs the lock is extended
 * every third of its TTL; a renewal that finds the lock gone aborts
 * `run.signal` (the job should stop at its next `run.check()`). The lock is
 * deleted only if it still holds this run's token. The TTL bounds how long a
 * crashed holder blocks the job. Every `@Cron` / `setInterval` job of
 * tasks/** and microservice/** runs through it (review 2 and 3, T9).
 * Returns whether `fn` ran.
 */
export const runExclusive = async (
  /** the CacheService (its Redis client is used) or explicit JobLocks */
  locksOrCache: JobLocks | CacheService | undefined,
  name: string,
  ttlSeconds: number,
  fn: (run: ExclusiveRun) => Promise<unknown>,
  logger?: Logger,
  options: { renewEveryMs?: number; maxRunMs?: number } = {},
): Promise<boolean> => {
  if (running.has(name)) {
    logger?.debug(`${name}: previous run still in progress, skipped`);
    return false;
  }
  running.add(name);
  const locks = jobLocksOf(locksOrCache);
  const key = `job-lock:${name}`;
  const token = randomBytes(16).toString('hex');
  try {
    const backoff = lockFailures.get(name);
    if (backoff && Date.now() < backoff.notBefore) {
      logger?.debug(`${name}: state store failed earlier, next attempt in ${backoff.notBefore - Date.now()} ms`);
      return false;
    }
    let acquired: boolean;
    try {
      acquired = await locks.acquire(key, token, ttlSeconds);
    } catch (err) {
      const failures = (backoff?.failures ?? 0) + 1;
      const waitMs = Math.min(LOCK_FAILURE_MAX_BACKOFF_MS, 1000 * 2 ** (failures - 1));
      lockFailures.set(name, { failures, notBefore: Date.now() + waitMs });
      (logger ?? fallbackLogger).error(
        `${name}: job lock could not be taken (state store / Redis failed: ${`${err?.message ?? err}`.slice(0, 200)}); this round did NOT run (failure ${failures} in a row, next attempt in ${waitMs} ms)`,
      );
      return false;
    }
    lockFailures.delete(name);
    if (!acquired) {
      logger?.debug(`${name}: running elsewhere, skipped`);
      return false;
    }
    const controller = new AbortController();
    const lost = (why: string) => {
      if (!controller.signal.aborted) {
        logger?.error(`${name}: job lock lost while running (${why}); the run is told to stop`);
        controller.abort();
      }
    };
    // renewals one after another, never two at once
    let renewal: Promise<void> = Promise.resolve();
    const timer = setInterval(
      () => {
        renewal = renewal.then(async () => {
          if (controller.signal.aborted) return;
          try {
            if (!(await locks.renew(key, token, ttlSeconds))) lost('expired or taken over');
          } catch (err) {
            lost(`renewal failed: ${err?.message ?? err}`);
          }
        });
      },
      options.renewEveryMs ?? Math.max(100, Math.floor((ttlSeconds * 1000) / 3)),
    );
    timer.unref?.();
    const maxRunMs = options.maxRunMs ?? ttlSeconds * 1000 * MAX_RUN_TTLS;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const overrun = new Promise<'overrun'>((resolve) => {
      watchdog = setTimeout(() => resolve('overrun'), maxRunMs);
      (watchdog as { unref?: () => void }).unref?.();
    });
    try {
      // the body runs in its own async context (V9): every write in it
      // checks this run's signal (assertRunActive)
      const body = currentRun.run({ name, signal: controller.signal }, () =>
        fn({
          signal: controller.signal,
          check: () => {
            if (controller.signal.aborted) throw new JobLockLostError(`${name}: job lock lost`);
          },
        }),
      );
      const finished = Promise.resolve(body).then(() => 'finished' as const);
      // an abandoned body that fails later is logged, never unhandled
      finished.catch(() => undefined);
      if ((await Promise.race([finished, overrun])) === 'overrun') {
        logger?.error(
          `${name}: still running after ${maxRunMs} ms (max run time), told to stop; its lock is released and the job may run again (the abandoned run can not write: run.check() and assertRunActive() throw at its next write)`,
        );
        controller.abort();
        Promise.resolve(body).catch((err) =>
          logger?.warn(`${name}: the abandoned run ended with: ${err?.message ?? err}`),
        );
      }
    } finally {
      clearTimeout(watchdog);
      clearInterval(timer);
      await renewal;
      let released = false;
      try {
        released = await locks.release(key, token);
      } catch (err) {
        logger?.warn(`${name}: job lock not released (expires in ${ttlSeconds} s): ${err?.message ?? err}`);
      }
      if (!released && !controller.signal.aborted) {
        logger?.warn(`${name}: job lock was not this run's any more at the end; left alone`);
      }
    }
    return true;
  } finally {
    running.delete(name);
  }
};
