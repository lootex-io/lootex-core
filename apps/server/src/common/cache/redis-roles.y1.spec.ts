/**
 * Review 7, Y1: the two Redis roles and every way each can fail.
 *
 * As found, one `noeviction` Redis held the cached answers next to the job
 * locks, sign-in challenges and queues: an anonymous crawl of distinct
 * assets filled it, then `SET NX` of a job lock threw (no poller round ran)
 * and the challenge write failed (sign-in broken, as "unknown challenge").
 *
 * Now (README "Redis: two roles", verification/public-endpoints.md):
 *   - CACHE store (ResponseCacheService, service `redis-cache`, allkeys-lru):
 *     full = evicts; down / slow / not configured = miss and dropped write,
 *     at once, logged at most once a minute per kind;
 *   - STATE store (CacheService, service `redis`, noeviction): small values
 *     only (STATE_VALUE_MAX_BYTES); the operations a caller relies on throw
 *     StateStoreUnavailableError (-> 503 + Retry-After) when Redis fails.
 */
import * as net from 'net';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  RESPONSE_CACHE_MAX_TTL_SECONDS,
  RESPONSE_CACHE_MAX_VALUE_BYTES,
  ResponseCacheClient,
  ResponseCacheService,
} from './response-cache.service';
import { responseCacheOptionsFrom } from './response-cache.options';
import {
  CacheService,
  STATE_STORE_CLIENT_OPTIONS,
  STATE_STORE_COMMAND_TIMEOUT_MS,
  STATE_VALUE_MAX_BYTES,
} from './cache.service';
import { StateStoreUnavailableError, isRedisUnavailable } from './redis-errors';
import { purgeLegacyCachedAnswers } from './legacy-cache-purge';

declare const describe: any, it: any, expect: any, jest: any, afterAll: any;

const OOM = Object.assign(new Error("OOM command not allowed when used memory > 'maxmemory'."), {
  name: 'ReplyError',
});
const CLOSED = new Error('Connection is closed.');

const quietLogger = () => ({ error: jest.fn(), warn: jest.fn(), log: jest.fn(), debug: jest.fn() });

const memoryClient = () => {
  const store = new Map<string, { value: string; ttl: number }>();
  const client: ResponseCacheClient & { store: typeof store } = {
    store,
    get: async (k) => store.get(k)?.value ?? null,
    set: async (k, v, _mode, ttl) => {
      store.set(k, { value: v, ttl });
      return 'OK';
    },
    del: async (...keys) => keys.filter((k) => store.delete(k)).length,
    scan: async (_cursor, _m, pattern) => {
      const re = new RegExp(`^${String(pattern).split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
      return ['0', [...store.keys()].filter((k) => re.test(k))];
    },
    ping: async () => 'PONG',
  };
  return client;
};

const failingClient = (error: Error): ResponseCacheClient => ({
  get: async () => {
    throw error;
  },
  set: async () => {
    throw error;
  },
  del: async () => {
    throw error;
  },
  scan: async () => {
    throw error;
  },
  ping: async () => {
    throw error;
  },
});

const cacheWith = (client: ResponseCacheClient) => {
  const service = new ResponseCacheService({ client });
  const logger = quietLogger();
  (service as any).logger = logger;
  return { service, logger };
};

describe('Y1 cache store (ResponseCacheService)', () => {
  it('stores and reads JSON with a TTL; TTL clamped to 1 s .. 24 h', async () => {
    const client = memoryClient();
    const { service } = cacheWith(client);
    expect(await service.setCache('a', { x: 1 }, 30)).toBe(true);
    expect(await service.getCache('a')).toEqual({ x: 1 });
    await service.setCache('b', 1, 10 * RESPONSE_CACHE_MAX_TTL_SECONDS);
    await service.setCache('c', 1, 0);
    expect(client.store.get('a')!.ttl).toBe(30);
    expect(client.store.get('b')!.ttl).toBe(RESPONSE_CACHE_MAX_TTL_SECONDS);
    expect(client.store.get('c')!.ttl).toBeGreaterThanOrEqual(1);
  });

  it('refuses a value above RESPONSE_CACHE_MAX_VALUE_BYTES (logged), never throws', async () => {
    const client = memoryClient();
    const { service, logger } = cacheWith(client);
    expect(await service.setCache('big', 'x'.repeat(RESPONSE_CACHE_MAX_VALUE_BYTES + 1), 60)).toBe(false);
    expect(client.store.has('big')).toBe(false);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('down (connection closed): every read a miss, every write dropped, logged once per kind and minute', async () => {
    const { service, logger } = cacheWith(failingClient(CLOSED));
    for (let i = 0; i < 50; i++) {
      expect(await service.getCache(`k${i}`)).toBeUndefined();
      expect(await service.setCache(`k${i}`, { i }, 60)).toBe(false);
    }
    expect(await service.delByPattern('k*')).toBe(0);
    expect(await service.delCache('k1')).toBe(false);
    expect(await service.healthCheck()).toBe(false);
    // read, write, delete by pattern, delete: one line each, not 100
    expect(logger.error).toHaveBeenCalledTimes(4);
  });

  it('full with a write refused (OOM; cannot happen with allkeys-lru, defined anyway): dropped, logged', async () => {
    const { service, logger } = cacheWith(failingClient(OOM));
    expect(await service.setCache('k', 1, 60)).toBe(false);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('not configured: off (every read a miss), no client, a warning at boot', async () => {
    const service = new ResponseCacheService({});
    expect(service.enabled).toBe(false);
    expect(await service.getCache('a')).toBeUndefined();
    expect(await service.setCache('a', 1, 5)).toBe(false);
  });

  it('delByPattern deletes the matching keys only (SCAN, not KEYS)', async () => {
    const client = memoryClient();
    const { service } = cacheWith(client);
    await service.setCache('CacheOrQueue:Asset-Api:1', 1, 60);
    await service.setCache('CacheOrQueue:Asset-Api:2', 1, 60);
    await service.setCache('other', 1, 60);
    expect(await service.delByPattern('CacheOrQueue:Asset-Api:*')).toBe(2);
    expect([...client.store.keys()]).toEqual(['other']);
  });
});

describe('Y1 cache store against a real ioredis client: down and slow answer at once', () => {
  const servers: net.Server[] = [];
  const sockets: net.Socket[] = [];
  afterAll(() => {
    for (const s of sockets) s.destroy();
    for (const s of servers) s.close();
  });

  const listen = (onConnection: (socket: net.Socket) => void) =>
    new Promise<number>((resolve) => {
      const server = net.createServer((socket) => {
        sockets.push(socket);
        onConnection(socket);
      });
      servers.push(server);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });

  const timed = async <T>(fn: () => Promise<T>) => {
    const start = Date.now();
    const value = await fn();
    return { value, ms: Date.now() - start };
  };

  it('nothing listens (Redis down): a miss within 1 s, not a wait for a reconnect', async () => {
    const port = await listen((socket) => socket.destroy());
    const service = new ResponseCacheService({ host: '127.0.0.1', port, commandTimeoutMs: 200 });
    (service as any).logger = quietLogger();
    await new Promise((r) => setTimeout(r, 100));
    const read = await timed(() => service.getCache('k'));
    const write = await timed(() => service.setCache('k', 1, 5));
    service.onModuleDestroy();
    expect(read.value).toBeUndefined();
    expect(write.value).toBe(false);
    expect(read.ms).toBeLessThan(1000);
    expect(write.ms).toBeLessThan(1000);
  });

  it('a server that accepts and never answers (slow): a miss after the command timeout', async () => {
    // answers the connection handshake commands? no: ioredis sends nothing
    // without a password but INFO for the ready check; never answered
    const port = await listen(() => undefined);
    const service = new ResponseCacheService({ host: '127.0.0.1', port, commandTimeoutMs: 200 });
    (service as any).logger = quietLogger();
    await new Promise((r) => setTimeout(r, 100));
    const read = await timed(() => service.getCache('k'));
    service.onModuleDestroy();
    expect(read.value).toBeUndefined();
    expect(read.ms).toBeLessThan(1500);
  });
});

describe('Y1 state store against a real ioredis client (the options of core.module.ts): down = 503 within seconds', () => {
  it('nothing listens: setIfAbsent (a lock) and putState (a challenge) throw StateStoreUnavailableError, no hang', async () => {
    const server = net.createServer((socket) => socket.destroy());
    const port = await new Promise<number>((r) =>
      server.listen(0, '127.0.0.1', () => r((server.address() as net.AddressInfo).port)),
    );
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { caching } = require('cache-manager');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const redisStore = require('cache-manager-ioredis');
    const manager = caching({ store: redisStore, host: '127.0.0.1', port, ...STATE_STORE_CLIENT_OPTIONS });
    const client = manager.store.getClient();
    client.on('error', () => undefined);
    const service = new CacheService(manager);
    (service as any).logger = quietLogger();
    const start = Date.now();
    const lock = await service.setIfAbsent('job-lock:x', 5).catch((e) => e);
    const put = await service.putState('auth:challenge:n', 'c', 300).catch((e) => e);
    const ms = Date.now() - start;
    client.disconnect();
    server.close();
    expect(lock).toBeInstanceOf(StateStoreUnavailableError);
    expect(put).toBeInstanceOf(StateStoreUnavailableError);
    expect(ms).toBeLessThan(2 * (STATE_STORE_COMMAND_TIMEOUT_MS + 2000));
  });
});

describe('Y1 upgrade: cached answers of the old layout leave the state store at start', () => {
  it('deletes CacheOrQueue answers, never a refresh lock or any other key; idempotent; a failure is only logged', async () => {
    const keys = new Set([
      'CacheOrQueue:Asset-Api:assetInfo:a',
      'CacheOrQueue:Asset-Api:assetInfo:b',
      'CacheOrQueue:Asset-Api:assetInfo:a:lock',
      'job-lock:seaport-poller:1868',
      'auth:challenge:n',
    ]);
    const client = {
      scan: async (_c: string, _m: string, pattern: string) => [
        '0',
        [...keys].filter((k) => k.startsWith(pattern.replace('*', ''))),
      ] as [string, string[]],
      del: async (...ks: string[]) => ks.filter((k) => keys.delete(k)).length,
    };
    const logger = { log: jest.fn(), warn: jest.fn() };
    expect(await purgeLegacyCachedAnswers(client, logger)).toBe(2);
    expect([...keys].sort()).toEqual([
      'CacheOrQueue:Asset-Api:assetInfo:a:lock',
      'auth:challenge:n',
      'job-lock:seaport-poller:1868',
    ]);
    expect(await purgeLegacyCachedAnswers(client, logger)).toBe(0);
    const failing = { scan: async () => { throw CLOSED; }, del: async () => 0 };
    expect(await purgeLegacyCachedAnswers(failing as any, logger)).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('Y1 the cache store is never the state store', () => {
  const config = (values: Record<string, string>) => (k: string) => values[k];
  it('same host and port as REDIS_HOST / REDIS_PORT: the response cache is off (logged)', () => {
    const logger = { error: jest.fn() };
    expect(
      responseCacheOptionsFrom(
        config({ REDIS_HOST: 'redis', REDIS_PORT: '6379', REDIS_CACHE_HOST: 'REDIS', REDIS_CACHE_PORT: '6379' }),
        logger,
      ),
    ).toEqual({});
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
  it('another instance: used, with REDIS_PASSWORD', () => {
    expect(
      responseCacheOptionsFrom(
        config({ REDIS_HOST: 'redis', REDIS_PORT: '6379', REDIS_CACHE_HOST: 'redis-cache', REDIS_CACHE_PORT: '6379', REDIS_PASSWORD: 'pw' }),
        { error: jest.fn() },
      ),
    ).toEqual({ host: 'redis-cache', port: 6379, password: 'pw' });
  });
  it('no REDIS_CACHE_HOST: off', () => {
    expect(responseCacheOptionsFrom(config({ REDIS_HOST: 'redis' }), { error: jest.fn() })).toEqual({});
  });
});

/** a CacheService over a cache manager whose Redis client fails with `error` */
const stateStoreFailing = (error: Error) => {
  const client = {
    set: async () => {
      throw error;
    },
    multi: () => ({ get: () => ({ del: () => ({ exec: async () => { throw error; } }) }) }),
    ping: async () => {
      throw error;
    },
  };
  const manager = {
    get: async () => {
      throw error;
    },
    set: async () => {
      throw error;
    },
    del: async () => {
      throw error;
    },
    store: { getClient: () => client },
  };
  const service = new CacheService(manager as any);
  (service as any).logger = quietLogger();
  return service;
};

describe('Y1 state store (CacheService): what a caller relies on fails loudly', () => {
  for (const [name, error] of [
    ['out of memory (noeviction at its limit)', OOM],
    ['down (connection closed)', CLOSED],
  ] as const) {
    it(`${name}: setIfAbsent / takeCache / putState / getState throw StateStoreUnavailableError (503)`, async () => {
      const service = stateStoreFailing(error);
      await expect(service.setIfAbsent('job-lock:x', 5)).rejects.toBeInstanceOf(StateStoreUnavailableError);
      await expect(service.takeCache('auth:challenge:n')).rejects.toBeInstanceOf(StateStoreUnavailableError);
      await expect(service.putState('auth:challenge:n', 'c', 300)).rejects.toBeInstanceOf(StateStoreUnavailableError);
      await expect(service.getState('auth:challenge:n')).rejects.toBeInstanceOf(StateStoreUnavailableError);
      const thrown = await service.setIfAbsent('job-lock:x', 5).catch((e) => e);
      expect(thrown.getStatus()).toBe(503);
      expect(thrown.retryAfterSeconds).toBeGreaterThan(0);
    });

    it(`${name}: best-effort bookkeeping (getCache / setCache) is a miss / dropped, logged`, async () => {
      const service = stateStoreFailing(error);
      expect(await service.getCache('event:1')).toBeUndefined();
      expect(await service.setCache('event:1', true, 30)).toBeUndefined();
      expect((service as any).logger.error).toHaveBeenCalled();
    });
  }

  it(`a value above STATE_VALUE_MAX_BYTES is refused (it belongs in the cache store)`, async () => {
    const set = jest.fn(async () => undefined);
    const service = new CacheService({ get: async () => undefined, set, del: async () => undefined } as any);
    (service as any).logger = quietLogger();
    expect(await service.setCache('k', 'x'.repeat(STATE_VALUE_MAX_BYTES + 1), 60)).toBeUndefined();
    await expect(service.putState('k', 'x'.repeat(STATE_VALUE_MAX_BYTES + 1), 60)).rejects.toThrow(/larger than/);
    expect(set).not.toHaveBeenCalled();
    await service.setCache('k', 'small', 60);
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('isRedisUnavailable: Redis failures yes, other errors no', () => {
    expect(isRedisUnavailable(OOM)).toBe(true);
    expect(isRedisUnavailable(CLOSED)).toBe(true);
    expect(isRedisUnavailable(Object.assign(new Error('x'), { name: 'MaxRetriesPerRequestError' }))).toBe(true);
    expect(isRedisUnavailable(new Error('Command timed out'))).toBe(true);
    expect(isRedisUnavailable(new Error('relation "x" does not exist'))).toBe(false);
    expect(isRedisUnavailable(Object.assign(new Error('WRONGTYPE Operation'), { name: 'ReplyError' }))).toBe(false);
  });
});

/**
 * Mechanical guard: every call of the STATE store's get/set API in the
 * server is one of the classified state sites below (W2 notes, "call-site
 * classification"). A new `cacheService.setCache(...)` / `getCache(...)` of
 * a cached answer fails here: it belongs in ResponseCacheService.
 */
describe('Y1 guard: the state store holds only classified state', () => {
  const STATE_SITES: Record<string, string> = {
    // file -> why its values are state (bounded) and not cached answers
    'core/third-party-api/moralis/moralis-nft-api.service.ts': 'monthly API-key usage counter (one key per key and month)',
    'core/third-party-api/rpc/rpc-handler.service.ts': 'RPC call counters (one key per class.method)',
    'core/third-party-api/currency/currency.service.ts': 'USD price per configured symbol (a handful of keys)',
    // review 9 R1: the same keys, read (not written) for the activity row of an order's first transition to active
    'core/order-state/order-state.service.ts': 'USD price per configured symbol, read only (CurrencyService keys)',
    'core/bull-queue/cache/cache-or-queue.decorator.ts': 'the 3 s refresh lock (written only while the queue is below REFRESH_QUEUE_MAX_PENDING)',
    'core/dao/asset-dao.ts': 'metadata breaker per non-whitelisted contract (decision 12; must not be evicted early)',
    'microservice/event-poller/event-poller.service.ts': 'applied-event marker, 30 s',
    'microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts': 'synced-at-block per asset (poller-driven, TTL)',
    'api/v3/collection/collection.service.ts': 'totals per collection (DB rows, not request input) and their refresh locks',
    'api/v3/asset/asset.controller.ts': 'owner-sync status per wallet behind its lock (TTL, strict throttle)',
    'api/v3/asset/asset.service.ts': 'collection re-sync task flag (owner only)',
    'test-support/fixtures/handler-writes.fixture.ts': 'test fixture',
  };

  const root = join(__dirname, '..', '..');
  const files = (): string[] => {
    const { execFileSync } = require('child_process');
    return String(
      execFileSync('grep', ['-rlE', '(cacheService|redisService)\\.(setCache|getCache)(<[^(]*>)?\\(', root, '--include=*.ts'], {
        encoding: 'utf8',
      }),
    )
      .split('\n')
      .filter(Boolean)
      .filter((f) => !/\.(spec|dbtest)\.ts$/.test(f))
      .map((f) => f.slice(root.length + 1));
  };

  it('every state-store get/set call site is classified (and no classification is stale)', () => {
    const found = files();
    expect(found.filter((f) => !(f in STATE_SITES))).toEqual([]);
    expect(Object.keys(STATE_SITES).filter((f) => !found.includes(f))).toEqual([]);
  });

  it('the cache decorators write the answer to the cache store, not the state store', () => {
    const read = (f: string) => readFileSync(join(root, f), 'utf8');
    expect(read('common/decorator/cacheable.decorator.ts')).not.toMatch(/Inject\(CacheService\)/);
    expect(read('core/bull-queue/cache/wait-and-cache.decorator.ts')).not.toMatch(/Inject\(CacheService\)/);
    const coq = read('core/bull-queue/cache/cache-or-queue.decorator.ts');
    expect(coq).toMatch(/responseCache\.getCache\(cacheKey\)/);
    expect(coq).toMatch(/responseCache\.setCache\(cacheKey, data, ttl\)/);
    expect(coq).not.toMatch(/redisService\.(get|set)Cache\(cacheKey\b/);
  });

  it('compose: two Redis instances, the state store noeviction, the cache store allkeys-lru, the server pointed at both', () => {
    const compose = readFileSync(join(root, '..', '..', '..', 'docker-compose.yml'), 'utf8');
    const service = (name: string) => {
      const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)\\n  [a-z][a-z-]*:\\n`).exec(compose);
      return m?.[1] ?? '';
    };
    expect(service('redis')).toMatch(/maxmemory-policy noeviction/);
    expect(service('redis-cache')).toMatch(/maxmemory-policy allkeys-lru/);
    expect(service('redis-cache')).toMatch(/save ""/);
    expect(compose).toMatch(/REDIS_HOST: redis\n/);
    expect(compose).toMatch(/REDIS_CACHE_HOST: redis-cache\n/);
  });
});
