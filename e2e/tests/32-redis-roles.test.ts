/**
 * Scenario 32: the two Redis roles (review 7, Y1).
 *
 * As found one `noeviction` Redis held the cached answers next to the job
 * locks, the sign-in challenges and the queues: a crawl of distinct assets
 * filled it, then the job locks could not be taken (no poller round ran) and
 * sign-in broke. Now cached answers live in `redis-cache` (allkeys-lru) and
 * the state store `redis` holds small things only. Each failure mode has a
 * defined answer:
 *
 *   A  cache store full  -> it evicts; GETs 200, sign-in works, pollers
 *      advance, no cached answer lands in the state store;
 *   B  cache store down  -> every read a miss: GETs 200 (from the database,
 *      quickly), sign-in works, pollers advance;
 *   C  state store full  -> sign-in challenge 503 with Retry-After (never a
 *      challenge that was not stored), poller rounds skipped and logged at
 *      error level; both recover once memory is freed.
 *   D  state store DOWN (review 8, Z1) -> no public GET hangs: a cached
 *      answer (asset info, collection info, explore assets: `@CacheOrQueue`)
 *      is served within CACHED_BOUND_MS (as found it waited on Bull's
 *      `queue.count()` for minutes); an uncached one is 200 or 503 within
 *      UNCACHED_BOUND_MS; sign-in is 503 + Retry-After; all recover.
 *
 * Leaves the stack as found: the fill keys are deleted, `redis-cache` is
 * started again, the state store's maxmemory is put back.
 */
import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  COLLECTION,
  activeChain,
  apiBaseUrl,
  chainId,
  compose,
  frontendUrl,
  seaportPollerBlock,
  sleep,
  waitFor,
} from '../helpers/harness';

const redisCli = (service: 'redis' | 'redis-cache', ...args: string[]) =>
  compose('exec', '-T', service, 'redis-cli', ...args).trim();

const info = (service: 'redis' | 'redis-cache', section: string): Record<string, string> =>
  Object.fromEntries(
    redisCli(service, 'info', section)
      .split('\n')
      .map((line) => line.trim().split(':'))
      .filter((kv) => kv.length === 2),
  );

const assetUrl = (tokenId: number) =>
  `${apiBaseUrl}/v3/assets/${activeChain.shortName}/${COLLECTION}/${tokenId}`;

const timedGet = async (url: string) => {
  const start = Date.now();
  const response = await fetch(url);
  await response.text();
  return { status: response.status, ms: Date.now() - start };
};

const challenge = (address: string) =>
  fetch(`${apiBaseUrl}/v3/auth/challenge/get?address=${address}&chainFamily=ETH`, {
    method: 'POST',
  });

/** a fresh wallet signs in the way the client does; the response status */
const signIn = async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const issued = await challenge(account.address);
  if (issued.status !== 200) return issued.status;
  const { challenge: message } = (await issued.json()) as { challenge: string };
  const response = await fetch(`${apiBaseUrl}/v3/auth/web3/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(frontendUrl).origin },
    body: JSON.stringify({
      chainFamily: 'ETH',
      address: account.address,
      message,
      signature: await account.signMessage({ message }),
    }),
  });
  await response.text();
  return response.status;
};

const pollerAdvances = async (timeoutMs = 90_000) => {
  const before = seaportPollerBlock();
  await waitFor('the Seaport poller to advance', async () => seaportPollerBlock() > before, {
    timeoutMs,
    intervalMs: 1000,
  });
};

/**
 * Review 8, Z1 / A3 bounds with the state store down (core/clients): a cached
 * answer never touches the state store on the request path; an uncached one
 * may need a few state-store commands, each cut off after 2 s (one retry).
 */
const CACHED_BOUND_MS = 1_500;
const UNCACHED_BOUND_MS = 10_000;

const FILL_KEYS = 240;
const fillCacheStore = () => {
  // 1 MB values, 8 per script (eviction runs between commands, so each
  // script stays small); 240 MB in all, far above REDIS_CACHE_MAXMEMORY
  for (let first = 1; first <= FILL_KEYS; first += 8) {
    redisCli(
      'redis-cache',
      'EVAL',
      "for i = tonumber(ARGV[1]), tonumber(ARGV[1]) + 7 do redis.call('SET', 'e2e32-fill:' .. i, string.rep('x', 1048576)) end return 1",
      '0',
      String(first),
    );
  }
};
const unfillCacheStore = () =>
  redisCli(
    'redis-cache',
    'EVAL',
    "local n = 0 for i = 1, tonumber(ARGV[1]) do n = n + redis.call('DEL', 'e2e32-fill:' .. i) end return n",
    '0',
    String(FILL_KEYS + 8),
  );

/** cached answers in the STATE store (a lock ends in :lock and is allowed) */
const answersInStateStore = () =>
  redisCli('redis', '--scan', '--pattern', 'CacheOrQueue:*')
    .split('\n')
    .filter((key) => key && !key.endsWith(':lock'));

describe('32 the two Redis roles (Y1)', () => {
  it('A: the cache store full evicts; answers, sign-in and pollers are unaffected, no answer in the state store', async () => {
    const policy = redisCli('redis-cache', 'config', 'get', 'maxmemory-policy');
    expect(policy).toMatch(/allkeys-lru/);
    expect(redisCli('redis', 'config', 'get', 'maxmemory-policy')).toMatch(/noeviction/);
    const evictedBefore = Number(info('redis-cache', 'stats').evicted_keys);
    try {
      fillCacheStore();
      const memory = info('redis-cache', 'memory');
      expect(Number(info('redis-cache', 'stats').evicted_keys)).toBeGreaterThan(evictedBefore);
      // evicting, never above its limit by more than one value
      expect(Number(memory.used_memory)).toBeLessThan(Number(memory.maxmemory) + 4 * 1048576);

      // a crawl of every asset of the collection's e2e range
      const before = new Set(answersInStateStore());
      for (let tokenId = 0; tokenId < 50; tokenId += 1) {
        expect((await timedGet(assetUrl(tokenId))).status).toBe(200);
      }
      expect((await timedGet(`${apiBaseUrl}/v3/collections?limit=5`)).status).toBe(200);
      // the answers went to the cache store, none to the state store (the
      // API deletes any of the old layout at start: LegacyCachePurge)
      expect(answersInStateStore().filter((key) => !before.has(key))).toEqual([]);
      expect(redisCli('redis-cache', '--scan', '--pattern', 'CacheOrQueue:Asset-Api:*')).not.toBe('');

      expect(await signIn()).toBe(201);
      await pollerAdvances();
    } finally {
      unfillCacheStore();
    }
  });

  it('B: the cache store down is a miss: answers from the database, quickly; sign-in and pollers unaffected', async () => {
    try {
      compose('stop', 'redis-cache');
      for (const tokenId of [1, 2, 3, 4, 5]) {
        const { status, ms } = await timedGet(assetUrl(tokenId));
        expect(status).toBe(200);
        expect(ms).toBeLessThan(5_000);
      }
      expect((await timedGet(`${apiBaseUrl}/v3/collections?limit=5`)).status).toBe(200);
      expect(await signIn()).toBe(201);
      await pollerAdvances();
    } finally {
      compose('start', 'redis-cache');
      await waitFor('redis-cache to answer', async () => redisCli('redis-cache', 'ping') === 'PONG', {
        timeoutMs: 60_000,
      });
    }
    // and it is used again
    await waitFor(
      'an answer cached again',
      async () => {
        await timedGet(assetUrl(7));
        return redisCli('redis-cache', '--scan', '--pattern', 'CacheOrQueue:Asset-Api:*') !== '';
      },
      { timeoutMs: 30_000, intervalMs: 1000 },
    );
  });

  it('C: the state store full: sign-in 503 + Retry-After, poller rounds skipped loudly; both recover', async () => {
    const original = redisCli('redis', 'config', 'get', 'maxmemory').split('\n')[1];
    expect(Number(original)).toBeGreaterThan(0);
    const since = new Date(Date.now() - 1000).toISOString();
    try {
      // below what it holds: every write is refused (noeviction), as at its limit
      redisCli('redis', 'config', 'set', 'maxmemory', '1mb');
      expect(redisCli('redis', 'set', 'e2e32-probe', '1')).toMatch(/OOM/);

      const account = privateKeyToAccount(generatePrivateKey());
      const refused = await challenge(account.address);
      expect(refused.status).toBe(503);
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(await refused.text()).not.toMatch(/OOM|maxmemory|redis/i);

      // the Seaport poller says, at error level, that its round did not run
      await waitFor(
        'the poller to log that its round did not run',
        async () =>
          /job lock could not be taken .*this round did NOT run/.test(
            compose('logs', '--no-log-prefix', '--since', since, 'event-poller'),
          ),
        { timeoutMs: 60_000, intervalMs: 2000 },
      );
    } finally {
      redisCli('redis', 'config', 'set', 'maxmemory', original);
      redisCli('redis', 'del', 'e2e32-probe');
    }
    expect(redisCli('redis', 'config', 'get', 'maxmemory').split('\n')[1]).toBe(original);
    // recovered: sign-in works again and the poller resumes (its backoff is at most 60 s)
    await waitFor('sign-in to work again', async () => (await signIn()) === 201, { timeoutMs: 30_000 });
    await pollerAdvances(120_000);
    await sleep(0);
  });

  it('D: the state store DOWN: no public GET hangs (cached 200 fast, uncached 200/503 fast); sign-in 503; all recover (Z1)', async () => {
    // warm the response cache (redis-cache stays up)
    const asset = await fetch(assetUrl(11));
    expect(asset.status).toBe(200);
    const { collectionSlug } = (await asset.json()) as { collectionSlug?: string };
    expect(collectionSlug).toBeTruthy();
    const cached: Record<string, string> = {
      'asset info': assetUrl(11),
      'collection info': `${apiBaseUrl}/v3/collections/${encodeURIComponent(collectionSlug!)}`,
      'explore assets': `${apiBaseUrl}/v3/explore/assets?chainId=${chainId}&limit=2&page=1`,
    };
    for (const url of Object.values(cached)) {
      expect((await timedGet(url)).status).toBe(200);
    }
    await waitFor(
      'the answers to be cached',
      async () =>
        ['Asset-Api', 'Collection-Api', 'Explore-Api'].every(
          (queue) => redisCli('redis-cache', '--scan', '--pattern', `CacheOrQueue:${queue}:*`) !== '',
        ),
      { timeoutMs: 30_000, intervalMs: 1000 },
    );
    const uncached: Record<string, string> = {
      'asset info (not cached)': assetUrl(41),
      'collections list': `${apiBaseUrl}/v3/collections?limit=5`,
    };

    const measured: Record<string, { status: number; ms: number }> = {};
    try {
      compose('stop', 'redis');
      for (const [name, url] of Object.entries(cached)) {
        // twice: the first hit after the stop, and one while ioredis reconnects
        for (const round of [1, 2]) {
          const r = await timedGet(url);
          measured[`${name} #${round}`] = r;
          expect({ name, ...r, fast: r.ms < CACHED_BOUND_MS }).toMatchObject({ status: 200, fast: true });
        }
      }
      for (const [name, url] of Object.entries(uncached)) {
        const r = await timedGet(url);
        measured[name] = r;
        expect([200, 503]).toContain(r.status);
        expect({ name, ms: r.ms, fast: r.ms < UNCACHED_BOUND_MS }).toMatchObject({ fast: true });
      }
      const start = Date.now();
      const refused = await challenge(privateKeyToAccount(generatePrivateKey()).address);
      measured['sign-in challenge'] = { status: refused.status, ms: Date.now() - start };
      expect(refused.status).toBe(503);
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(measured['sign-in challenge'].ms).toBeLessThan(UNCACHED_BOUND_MS);
    } finally {
      // the measurements, for verification/public-endpoints.md
      console.log(`32-D state store down: ${JSON.stringify(measured)}`);
      compose('start', 'redis');
      await waitFor('redis to answer', async () => redisCli('redis', 'ping') === 'PONG', {
        timeoutMs: 60_000,
      });
    }
    await waitFor('sign-in to work again', async () => (await signIn()) === 201, { timeoutMs: 60_000 });
    for (const url of Object.values(cached)) {
      expect((await timedGet(url)).status).toBe(200);
    }
    await pollerAdvances(120_000);
  });
});
