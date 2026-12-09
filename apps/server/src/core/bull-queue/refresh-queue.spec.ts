/**
 * Review 5, V13: `@CacheOrQueue` queued one refresh job per distinct public
 * argument set (only a 3 s lock per argument set throttled it), and the
 * Bull consumers that run those jobs wrote outside any declaration.
 *
 *  - a cache hit queues at most one pending job per argument set (job id =
 *    the cache key) and none when the queue already holds
 *    REFRESH_QUEUE_MAX_PENDING jobs: the cached answer is served either way;
 *  - every `@Process` handler declares its writes (`@JobWrites`), and runs
 *    under the same read-only guard as a `@Refreshes` GET.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CacheOrQueue } from './cache/cache-or-queue.decorator';
import { REFRESH_QUEUE_MAX_PENDING } from './bull-queue.constant';

declare const describe: any, it: any, expect: any;

class Proxy {
  // review 7, Y1: the answer is cached in the cache store (responseCache),
  // the refresh lock in the state store (redisService); one fake serves both
  constructor(public redisService: any, public moduleRef: any, public responseCache: any = redisService) {}
  @CacheOrQueue('Q', 'job')
  get(dto: unknown) {
    return Promise.resolve({ fresh: dto });
  }
}

const hitWithoutLock = () => {
  const writes: string[] = [];
  return {
    writes,
    getCache: async (k: string) => (k.endsWith(':lock') ? undefined : { cached: true }),
    setCache: async (k: string) => {
      writes.push(k);
      return 0;
    },
  };
};

const queueWith = (pending: number) => {
  const added: { name: string; opts: any }[] = [];
  return {
    added,
    queue: {
      count: async () => pending,
      // review 6, X11: CacheOrQueue goes through enqueueUnique, which looks
      // the job id up first (nothing stored here)
      getJob: async () => null,
      add: async (name: string, _data: unknown, opts: any) => added.push({ name, opts }),
    },
  };
};

// review 8, Z1: a hit queues its refresh without awaiting it; let it run
const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('V13: CacheOrQueue bounds the refresh queue', () => {
  it('queues one job per argument set, with the cache key as job id (a pending duplicate is not queued twice)', async () => {
    const { queue, added } = queueWith(0);
    const proxy = new Proxy(hitWithoutLock(), { get: async () => queue });
    expect(await proxy.get({ a: 1 })).toEqual({ cached: true });
    await settled();
    expect(added).toHaveLength(1);
    expect(added[0].opts.jobId).toMatch(/^CacheOrQueue:Q:job:/);
    await proxy.get({ a: 1 });
    await settled();
    expect(added[1].opts.jobId).toBe(added[0].opts.jobId);
  });

  it('queues nothing when the queue already holds REFRESH_QUEUE_MAX_PENDING jobs; the cached answer is still served', async () => {
    const { queue, added } = queueWith(REFRESH_QUEUE_MAX_PENDING);
    const proxy = new Proxy(hitWithoutLock(), { get: async () => queue });
    for (let i = 0; i < 5; i += 1) {
      expect(await proxy.get({ page: i })).toEqual({ cached: true });
    }
    await settled();
    expect(added).toHaveLength(0);
  });

  // review 6, X19: the per-key lock was written before the capacity check,
  // so a full queue still cost one Redis key per distinct argument set per hit
  it('a full queue: no per-key lock is written either', async () => {
    const { queue } = queueWith(REFRESH_QUEUE_MAX_PENDING);
    const cache = hitWithoutLock();
    const proxy = new Proxy(cache, { get: async () => queue });
    for (let i = 0; i < 5; i += 1) await proxy.get({ page: i });
    await settled();
    expect(cache.writes).toEqual([]);
  });

  // review 6, X11: a failed refresh job of a key never blocks that key
  it('a stored failed refresh job of the key is replaced by a new one', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { FakeBullQueue } = require('./fake-bull-queue');
    const queue = new FakeBullQueue({ removeOnFail: 5 });
    const proxy = new Proxy(hitWithoutLock(), { get: async () => queue });
    await proxy.get({ a: 2 });
    await settled();
    const [first] = queue.added;
    // kept on failure, as by the options before this change
    queue.jobs.get(first.jobId).opts.removeOnFail = 5;
    queue.jobs.get(first.jobId).settle('failed', new Error('upstream down'));
    expect(queue.jobs.get(first.jobId).state).toBe('failed');
    await proxy.get({ a: 2 });
    await settled();
    expect(queue.added).toHaveLength(2);
    expect(queue.jobs.get(first.jobId).state).toBe('waiting');
  });
});

const SRC = path.resolve(__dirname, '../..');
const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(p);
    return /\.ts$/.test(e.name) && !/\.(spec|dbtest|test)\.ts$/.test(e.name) ? [p] : [];
  });

// review 6, X19: Redis memory is bounded with `noeviction` (docker-compose:
// locks and nonces carry TTLs, so no volatile-* policy is safe); cached
// answers must therefore expire by themselves, and a refused write must not
// fail a request that has an answer.
describe('X19: cached answers expire; a refused refresh never fails the request', () => {
  it('a cache miss stores the answer with a TTL; WaitAndCache (the refresh job) too', async () => {
    const ttls: (number | undefined)[] = [];
    const cache = {
      getCache: async () => undefined,
      setCache: async (_k: string, _v: unknown, ttl?: number) => {
        ttls.push(ttl);
        return 0;
      },
    };
    const proxy = new Proxy(cache, { get: async () => queueWith(0).queue });
    expect(await proxy.get({ b: 1 })).toEqual({ fresh: { b: 1 } });

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { WaitAndCache } = require('./cache/wait-and-cache.decorator');
    class Consumer {
      // review 7, Y1: WaitAndCache writes to the cache store
      constructor(public responseCache: any) {}
      @WaitAndCache()
      async run(_job: unknown) {
        return { refreshed: true };
      }
    }
    await new Consumer(cache).run({ data: { cacheKey: 'k' } });
    expect(ttls).toHaveLength(2);
    for (const ttl of ttls) expect(ttl).toBeGreaterThan(0);
  });

  it('Redis refusing the refresh job (memory limit): the cached answer is still served', async () => {
    // CacheService.setCache already logs and swallows a refused write; a
    // Bull add does not
    const { queue } = queueWith(0);
    queue.add = async () => {
      throw new Error("OOM command not allowed when used memory > 'maxmemory'.");
    };
    const proxy = new Proxy(hitWithoutLock(), { get: async () => queue });
    expect(await proxy.get({ c: 1 })).toEqual({ cached: true });
  });
});

describe('V13: every Bull consumer handler declares its writes', () => {
  it('each @Process(...) method also carries @JobWrites(...)', () => {
    const missing: string[] = [];
    let processes = 0;
    for (const file of sourceFiles(SRC)) {
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes('@Process(')) continue;
      // the decorator block of each method: consecutive lines starting with @
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (!/^\s*@Process\(/.test(lines[i])) continue;
        processes += 1;
        let j = i;
        while (j > 0 && /^\s*(@|\)|\w+[,(]|['"`])/.test(lines[j - 1])) j -= 1;
        let k = i;
        while (k + 1 < lines.length && !/^\s*(async\s+)?\w+\s*\(/.test(lines[k + 1])) k += 1;
        const block = lines.slice(j, k + 1).join('\n');
        if (!/@JobWrites\(/.test(block)) {
          missing.push(`${path.relative(SRC, file)}:${i + 1}`);
        }
      }
    }
    expect(processes).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });
});

describe('V13: @JobWrites runs the job under the read-only guard', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { JobWrites } = require('./job-writes.decorator');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { checkSqlWrite, classifySql } = require('@/common/read-only');

  class Consumer {
    @JobWrites('one asset_extra row', { tables: ['asset_extra'], maxRows: 1 })
    async run(sql: string) {
      // what the Sequelize hook does before each statement
      const refused = checkSqlWrite(classifySql(sql), sql);
      if (refused) throw refused;
      return 'ok';
    }
  }

  it('a declared write passes; an undeclared table fails the job (READ_ONLY_GUARD=throw)', async () => {
    const saved = process.env.READ_ONLY_GUARD;
    process.env.READ_ONLY_GUARD = 'throw';
    try {
      const c = new Consumer();
      await expect(c.run('UPDATE asset_extra SET best_offer_order_id = NULL WHERE asset_id = 1')).resolves.toBe('ok');
      await expect(c.run('UPDATE seaport_order SET status = 1')).rejects.toThrow(
        /READ_ONLY_GUARD throw: refreshes handler Consumer\.run \(bull job\) wrote table seaport_order/,
      );
      process.env.READ_ONLY_GUARD = 'off';
      await expect(c.run('UPDATE seaport_order SET status = 1')).resolves.toBe('ok');
    } finally {
      if (saved === undefined) delete process.env.READ_ONLY_GUARD;
      else process.env.READ_ONLY_GUARD = saved;
    }
  });
});
