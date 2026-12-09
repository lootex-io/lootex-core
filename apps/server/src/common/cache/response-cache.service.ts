import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { runAsCachePopulation } from '@/common/read-only/read-only-context';
import { createCacheStoreClient } from '@/core/clients/redis-clients';

/**
 * Review 7, Y1: the CACHE store - an evictable Redis of its own (compose
 * service `redis-cache`: `maxmemory REDIS_CACHE_MAXMEMORY`, policy
 * `allkeys-lru`, no persistence), holding only values that can be computed
 * again: cached answers (`@Cacheable`, `@CacheOrQueue`, `@WaitAndCache`) and
 * derived values whose keys follow request input (best orders per
 * collection, counts per query, view de-duplication, metadata breakers).
 *
 * Why a second Redis and not a second logical DB or an in-process LRU:
 *   - logical DBs of one instance share one `maxmemory` and one policy: an
 *     anonymous crawl filling the cache would still fill the memory the
 *     locks, sign-in challenges and queues need (as found, X19 / Y1);
 *   - an in-process LRU is per process: the pollers' invalidations of the
 *     best-order caches (OrderStateService.refreshDerived) would not reach
 *     the API process, nor one API replica another's.
 * It is the same dependency (Redis) as the state store, not a new one.
 *
 * Failure behaviour (every case answers from the database, never an error):
 *   - full: Redis evicts least-recently-used keys (a write never fails for
 *     lack of memory);
 *   - down / unreachable: the client does not queue commands
 *     (`enableOfflineQueue: false`), so every read is a miss and every write
 *     is dropped at once;
 *   - slow: every command is cut off after REDIS_CACHE_COMMAND_TIMEOUT_MS
 *     (miss / dropped);
 *   - not configured (REDIS_CACHE_HOST empty): the cache is off (a warning
 *     at boot), every read is a miss.
 * Each kind of failure is logged at error level, at most once per
 * FAILURE_LOG_INTERVAL_MS per process (a dead cache must not flood the log
 * at the request rate), with the number of failures since the last line.
 *
 * Bounds of what is written (a value larger than the cache could keep, or
 * a TTL that keeps a stale answer for long, is refused):
 *   - a value is at most RESPONSE_CACHE_MAX_VALUE_BYTES serialised;
 *   - a TTL is between 1 s and RESPONSE_CACHE_MAX_TTL_SECONDS.
 */
export const RESPONSE_CACHE_OPTIONS = 'RESPONSE_CACHE_OPTIONS';

export interface ResponseCacheOptions {
  host?: string;
  port?: number;
  password?: string;
  /** per command; default RESPONSE_CACHE_COMMAND_TIMEOUT_MS */
  commandTimeoutMs?: number;
  /** a ready client (tests); host / port are then ignored */
  client?: ResponseCacheClient;
}

/** The subset of ioredis this service uses. */
export interface ResponseCacheClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  scan(cursor: string, ...args: (string | number)[]): Promise<[string, string[]]>;
  ping(): Promise<string>;
  disconnect?(): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export const RESPONSE_CACHE_MAX_VALUE_BYTES = 512 * 1024;
export const RESPONSE_CACHE_MAX_TTL_SECONDS = 24 * 60 * 60;
export const RESPONSE_CACHE_COMMAND_TIMEOUT_MS = 300;
export const FAILURE_LOG_INTERVAL_MS = 60_000;

@Injectable()
export class ResponseCacheService implements OnModuleDestroy {
  protected readonly logger = new Logger('ResponseCache');
  private readonly client?: ResponseCacheClient;
  private readonly failures = new Map<string, { count: number; loggedAt: number }>();

  constructor(
    @Optional() @Inject(RESPONSE_CACHE_OPTIONS) options?: ResponseCacheOptions,
  ) {
    this.client = options?.client ?? createClient(options);
    if (!this.client) {
      this.logger.warn(
        'REDIS_CACHE_HOST is not set: the response cache is off (every answer is computed from the database)',
      );
    }
  }

  /** Whether a cache store is configured (not whether it answers now). */
  get enabled(): boolean {
    return this.client !== undefined;
  }

  onModuleDestroy() {
    try {
      this.client?.disconnect?.();
    } catch {
      // closing a client that never connected
    }
  }

  /** The cached value, or undefined (miss, cache off, down, slow, unparsable). */
  async getCache<T>(key: string): Promise<T | undefined> {
    if (!this.client) return undefined;
    try {
      const raw = await this.client.get(key);
      if (raw === null || raw === undefined) return undefined;
      return JSON.parse(raw) as T;
    } catch (error) {
      this.failed('read', error);
      return undefined;
    }
  }

  /**
   * Stores `value` for `ttlSeconds` (clamped to 1 s .. 24 h). Returns
   * whether it was stored; a refused or failed write is never an error for
   * the caller (the answer is served either way).
   */
  async setCache<T>(key: string, value: T, ttlSeconds?: number): Promise<boolean> {
    if (!this.client || value === undefined || value === null) return false;
    const ttl = Math.min(
      RESPONSE_CACHE_MAX_TTL_SECONDS,
      Math.max(1, Math.floor(Number(ttlSeconds) || 60)),
    );
    let text: string;
    try {
      text = JSON.stringify(value);
    } catch (error) {
      this.failed('serialise', error);
      return false;
    }
    if (text === undefined) return false;
    if (Buffer.byteLength(text) > RESPONSE_CACHE_MAX_VALUE_BYTES) {
      this.failed(
        'oversize',
        new Error(`value of ${key.slice(0, 80)} is ${Buffer.byteLength(text)} bytes (cap ${RESPONSE_CACHE_MAX_VALUE_BYTES})`),
      );
      return false;
    }
    try {
      // the one Redis write a GET handler may do without declaring it
      // (common/read-only/read-only-context.ts DEFAULT_ALLOWED_WRITES)
      await runAsCachePopulation(key, () => this.client!.set(key, text, 'EX', ttl));
      return true;
    } catch (error) {
      this.failed('write', error);
      return false;
    }
  }

  async delCache(key: string): Promise<boolean> {
    if (!this.client) return false;
    try {
      await this.client.del(key);
      return true;
    } catch (error) {
      this.failed('delete', error);
      return false;
    }
  }

  /**
   * Deletes every key matching a Redis glob pattern (SCAN, never KEYS: the
   * cache may hold many keys); returns how many. Best effort.
   */
  async delByPattern(pattern: string): Promise<number> {
    if (!this.client) return 0;
    let deleted = 0;
    try {
      let cursor = '0';
      do {
        const [next, keys] = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
        cursor = next;
        if (keys.length) deleted += await this.client.del(...keys);
      } while (cursor !== '0');
    } catch (error) {
      this.failed('delete by pattern', error);
    }
    return deleted;
  }

  /** Whether the cache store answers right now. */
  async healthCheck(): Promise<boolean> {
    if (!this.client) return false;
    try {
      return (await this.client.ping()) === 'PONG';
    } catch {
      return false;
    }
  }

  /** a failure, logged loudly but at most once per interval and kind */
  private failed(kind: string, error: unknown) {
    const now = Date.now();
    const entry = this.failures.get(kind) ?? { count: 0, loggedAt: 0 };
    entry.count += 1;
    if (now - entry.loggedAt >= FAILURE_LOG_INTERVAL_MS) {
      this.logger.error(
        `response cache ${kind} failed (${entry.count} time(s) since the last report; answers come from the database): ${
          (error as Error)?.message ?? error
        }`.slice(0, 500),
      );
      entry.count = 0;
      entry.loggedAt = now;
    }
    this.failures.set(kind, entry);
  }
}

/** The cache store's client: core/clients/redis-clients.ts (review 8, A1). */
const createClient = (options?: ResponseCacheOptions): ResponseCacheClient | undefined => {
  const host = options?.host?.trim();
  if (!host) return undefined;
  return createCacheStoreClient(
    { host, port: Number(options?.port) || 6379, password: options?.password || undefined },
    options?.commandTimeoutMs ?? RESPONSE_CACHE_COMMAND_TIMEOUT_MS,
  ) as ResponseCacheClient;
};
