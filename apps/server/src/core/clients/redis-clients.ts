/**
 * Review 8, class A rule A1: the ONE place a Redis client of this process is
 * configured (core/clients/clients.a1.spec.ts fails on `new Redis(`,
 * `new IORedis`, `cache-manager-ioredis` `create(`, Bull redis options or a
 * health ping built anywhere else).
 *
 * Every client gets explicit connect / command timeouts and a bounded number
 * of tries per command, so that a request never waits longer than the
 * budget below for a Redis that is down, unreachable or not answering:
 *
 *   client                       offline queue   tries   command timeout   worst case per command
 *   state store (CacheService)   bounded (*)     1+1     2 s               ~2 s  (StateStoreUnavailableError -> 503)
 *   cache store (ResponseCache)  off             1       300 ms            ~300 ms (miss / dropped write)
 *   Bull producer ("client")     bounded (*)     1+1     2 s               ~2 s  (never awaited on a GET: Z1)
 *   Bull blocking / subscriber   Bull's rules    -       none (blocking)   worker processes only
 *   health ping                  -               1       1 s               1 s
 *
 * (*) "bounded": a command issued while disconnected waits in ioredis'
 * offline queue at most the command timeout (ioredis starts the timer when
 * the command is issued) and is rejected after one failed reconnect; the
 * queue is kept so that commands issued in the first milliseconds after
 * start-up (before the socket is ready) are not refused.
 *
 * Reconnects never stop (long-lived processes must come back when Redis
 * does) but back off up to RECONNECT_MAX_DELAY_MS.
 */
import { createRequire } from 'module';

export interface RedisConnection {
  host: string;
  port: number;
  password?: string;
}

export const RECONNECT_MAX_DELAY_MS = 5_000;
const reconnect = (times: number) => Math.min(times * 200, RECONNECT_MAX_DELAY_MS);

/** Reads REDIS_HOST / REDIS_PORT / REDIS_PASSWORD (the STATE store). */
export const stateStoreConnection = (get: (key: string) => any): RedisConnection => ({
  host: `${get('REDIS_HOST') ?? ''}`.trim() || '127.0.0.1',
  port: Number(get('REDIS_PORT')) || 6379,
  password: get('REDIS_PASSWORD') || undefined,
});

// --- state store -----------------------------------------------------------

/**
 * Review 7, Y1: as found the defaults applied: a command while Redis was
 * down waited in the offline queue through 20 reconnect attempts, and a
 * command to a Redis that stopped answering waited for ever. Now a command
 * fails after one reconnect attempt or STATE_STORE_COMMAND_TIMEOUT_MS, and
 * the caller answers 503 (StateStoreUnavailableError).
 */
export const STATE_STORE_COMMAND_TIMEOUT_MS = 2_000;
export const STATE_STORE_CLIENT_OPTIONS = {
  maxRetriesPerRequest: 1,
  commandTimeout: STATE_STORE_COMMAND_TIMEOUT_MS,
  connectTimeout: 5_000,
  retryStrategy: reconnect,
} as const;

/** cache-manager options of the state store (CacheService, core.module.ts). */
export const stateStoreCacheManagerOptions = (connection: RedisConnection) => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const redisStore = require('cache-manager-ioredis');
  return {
    store: redisStore,
    host: connection.host,
    port: connection.port,
    password: connection.password,
    ...STATE_STORE_CLIENT_OPTIONS,
  };
};

// --- cache store -----------------------------------------------------------

/**
 * An ioredis client of the CACHE store that fails fast: no offline queue (a
 * command while disconnected fails at once instead of waiting for a
 * reconnect), one try per command, a command timeout, reconnects in the
 * background. The ioredis that cache-manager-ioredis brings (no new
 * dependency).
 */
export const createCacheStoreClient = (
  connection: RedisConnection,
  commandTimeoutMs: number,
) => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { create } = require('cache-manager-ioredis');
  const store = create({
    host: connection.host,
    port: connection.port,
    password: connection.password || undefined,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: commandTimeoutMs,
    connectTimeout: 2_000,
    retryStrategy: reconnect,
    lazyConnect: false,
  });
  const client = store.getClient();
  // connection errors are reported by the commands that fail; without a
  // listener ioredis prints every reconnect attempt as an unhandled error
  client.on?.('error', () => undefined);
  return client;
};

// --- Bull --------------------------------------------------------------------

export const BULL_PREFIX = 'LootexQueue';
export const BULL_COMMAND_TIMEOUT_MS = 2_000;

/**
 * Review 8, Z1: Bull's options (BullModule.forRootAsync, core.module.ts).
 * As found only host / port / password were set: Bull's "client" (the one
 * `add`, `count`, `getJob` use) had ioredis defaults - offline queue, 20
 * reconnects per command - so with the state Redis down `queue.count()` on
 * a cached GET waited ~4 minutes.
 *
 *  - "client" (producer + job bookkeeping): one retry, a command timeout;
 *  - "bclient" (BRPOPLPUSH) and "subscriber": Bull requires
 *    `maxRetriesPerRequest: null` and `enableReadyCheck: false` and a
 *    blocking command must not time out; used by worker loops only, never
 *    awaited by a request.
 */
export const bullRedisOptions = (connection: RedisConnection) => {
  // the ioredis Bull itself depends on (not a dependency of this package)
  const Redis = createRequire(require.resolve('bull'))('ioredis');
  const base = {
    host: connection.host,
    port: connection.port,
    password: connection.password || undefined,
    connectTimeout: 5_000,
    retryStrategy: reconnect,
    enableReadyCheck: false,
  };
  return {
    prefix: BULL_PREFIX,
    redis: base,
    createClient: (type: 'client' | 'subscriber' | 'bclient') =>
      type === 'client'
        ? new Redis({ ...base, maxRetriesPerRequest: 1, commandTimeout: BULL_COMMAND_TIMEOUT_MS })
        : new Redis({ ...base, maxRetriesPerRequest: null }),
  };
};

// --- health ------------------------------------------------------------------

export const HEALTH_PING_TIMEOUT_MS = 1_000;

/** Options of the terminus Redis ping (common/health/health.controller.ts). */
export const healthRedisPingOptions = (connection: RedisConnection) => ({
  timeout: HEALTH_PING_TIMEOUT_MS,
  options: {
    host: connection.host,
    port: connection.port,
    password: connection.password,
    // one attempt: a health check reports, it does not wait for Redis
    retryAttempts: 0,
    maxRetriesPerRequest: 0,
    connectTimeout: HEALTH_PING_TIMEOUT_MS,
    commandTimeout: HEALTH_PING_TIMEOUT_MS,
    enableOfflineQueue: false,
  },
});
