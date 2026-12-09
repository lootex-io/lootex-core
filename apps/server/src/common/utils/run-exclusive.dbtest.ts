/* eslint-disable @typescript-eslint/no-var-requires */
import { randomBytes } from 'crypto';
import { caching } from 'cache-manager';
import { CacheService } from '@/common/cache/cache.service';
import type { runExclusive as RunExclusive } from './run-exclusive';

/**
 * T9 (review 3): the job lock of `runExclusive` against a real Redis (the e2e
 * stack's, TEST_REDIS_PORT, see e2e/run.sh db-test), through the real
 * CacheService and cache store the server uses.
 *
 * As found the lock had no owner: a run longer than its TTL lost the lock
 * (no renewal), a second replica took it, and the first one's `finally`
 * deleted the second one's lock, so a third replica could start as well.
 */
const redisStore = require('cache-manager-ioredis');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A replica: its own copy of the module (its own in-process "running" set). */
const replica = (): typeof RunExclusive => {
  let fn: typeof RunExclusive;
  jest.isolateModules(() => {
    fn = require('./run-exclusive').runExclusive;
  });
  return fn;
};

describe('runExclusive against Redis (two contenders, TTL expiry)', () => {
  let cacheManager: any;
  let cache: CacheService;
  let redis: any;

  beforeAll(async () => {
    cacheManager = caching({
      store: redisStore,
      host: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
      port: Number(process.env.TEST_REDIS_PORT ?? 16379),
      password: process.env.TEST_REDIS_PASSWORD || undefined,
      ttl: 60,
    } as any);
    cache = new CacheService(cacheManager);
    redis = cacheManager.store.getClient();
    expect(await redis.ping()).toBe('PONG');
  });

  afterAll(async () => {
    await redis?.quit();
  });

  const jobName = () => `test-run-exclusive:${randomBytes(6).toString('hex')}`;

  it('a run longer than its TTL keeps its lock: a second replica does not start', async () => {
    const name = jobName();
    const [a, b] = [replica(), replica()];
    let release: () => void = () => undefined;
    const ranA = a(cache, name, 1, () => new Promise<void>((r) => (release = r)));
    await sleep(2200); // two TTLs
    let ranB = false;
    const startedB = await b(cache, name, 1, async () => {
      ranB = true;
    });
    release();
    expect(await ranA).toBe(true);
    expect(startedB).toBe(false);
    expect(ranB).toBe(false);
    // and the lock is gone after the run
    expect(await redis.exists(`job-lock:${name}`)).toBe(0);
  });

  it('a holder whose lock expired never deletes the next holder\'s lock (and is told to stop)', async () => {
    const name = jobName();
    const key = `job-lock:${name}`;
    const [a, b, c] = [replica(), replica(), replica()];
    let releaseA: () => void = () => undefined;
    let signalA: AbortSignal | undefined;
    const ranA = a(cache, name, 1, (run?: { signal: AbortSignal }) => {
      signalA = run?.signal;
      return new Promise<void>((r) => (releaseA = r));
    });
    await sleep(100);
    // A stalls longer than its TTL (event loop blocked, GC, a slow Redis):
    // its lock is gone
    await redis.del(key);

    let releaseB: () => void = () => undefined;
    const ranB = b(cache, name, 30, () => new Promise<void>((r) => (releaseB = r)));
    await sleep(1500); // A's renewal (every third of its TTL) runs meanwhile
    // A ends while B is still running
    releaseA();
    expect(await ranA).toBe(true);
    // B still holds the lock (A did not delete it)
    expect(await redis.exists(key)).toBe(1);
    // A's renewal found its lock gone and told the run to stop
    expect(signalA?.aborted).toBe(true);

    // a third replica is kept out
    let ranC = false;
    expect(
      await c(cache, name, 30, async () => {
        ranC = true;
      }),
    ).toBe(false);
    expect(ranC).toBe(false);

    releaseB();
    expect(await ranB).toBe(true);
    expect(await redis.exists(key)).toBe(0);
  });
});
