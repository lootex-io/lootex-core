import { Cache } from 'cache-manager';
import { CACHE_MANAGER, Inject, Injectable, Logger } from '@nestjs/common';
import {

  CACHE_EXPIRE_SECONDS,
  CONTRACT_UPDATE_ASSETS_QUEUE,
} from '../utils/constants';
import { ChainId } from '@/common/utils/types';
import { runAsCachePopulation } from '@/common/read-only/read-only-context';
import { asStateStoreError } from './redis-errors';

/**
 * Review 7, Y1: the largest value the STATE store takes (serialised). The
 * state store (`noeviction`) holds small things only - locks, sign-in
 * challenges, counters, queue status, poller bookkeeping - so that its
 * memory is bounded by construction (verification/public-endpoints.md,
 * "Redis memory"). Cached answers go to ResponseCacheService.
 */
export const STATE_VALUE_MAX_BYTES = 16 * 1024;

/**
 * Review 7, Y1 / review 8, A1: the ioredis options of the state store's
 * client live in core/clients/redis-clients.ts (the one Redis factory);
 * re-exported here for the callers of review 7.
 */
export {
  STATE_STORE_CLIENT_OPTIONS,
  STATE_STORE_COMMAND_TIMEOUT_MS,
} from '@/core/clients/redis-clients';

/**
 * The STATE store (compose service `redis`, `maxmemory-policy noeviction`):
 * nothing is evicted, a write past the memory limit fails. Review 7, Y1:
 * cached answers live in the evictable cache store (ResponseCacheService),
 * never here.
 *
 * `getCache` / `setCache` / `delCache` are best effort (a Redis failure is
 * logged, the read is a miss, the write is dropped) for bookkeeping whose
 * loss is harmless (event de-duplication, counters). The operations a
 * caller relies on - `getState` / `putState` (sign-in challenges),
 * `setIfAbsent` (locks), `takeCache` (consume once) - throw
 * StateStoreUnavailableError when Redis fails: the API answers 503 with
 * Retry-After (core/exception/all-exception.filter.ts), never a 500 and
 * never a wrong answer such as "unknown challenge".
 */
@Injectable()
export class CacheService {
  protected readonly logger = new Logger(CacheService.name);

  constructor(@Inject(CACHE_MANAGER) protected readonly cacheManager: Cache) { }

  async getCache<T>(key: string): Promise<T | undefined> {
    try {
      const value: T | undefined = await this.cacheManager.get<T>(key);
      // this.logger.debug(`get key: ${key}, value: ${JSON.stringify(value)}`);
      return value;
    } catch (e) {
      this.logger.error(e);
      return undefined;
    }
  }

  async setCache<T>(
    key: string,
    value: T,
    ttl?: number,
  ): Promise<T | undefined> {
    if (!this.fitsStateStore(key, value)) {
      return undefined;
    }
    try {
      // the one Redis write a GET handler may do without declaring it
      // (common/read-only/read-only-context.ts DEFAULT_ALLOWED_WRITES)
      const savedValue: T | undefined = await runAsCachePopulation(key, () =>
        this.cacheManager.set<T>(key, value, {
          ttl: ttl ? ttl : CACHE_EXPIRE_SECONDS,
        }),
      );
      // this.logger.debug(
      //   `set key ${key} value ${JSON.stringify(value)} ttl ${ttl}`,
      // );

      return savedValue;
    } catch (e) {
      this.logger.error(e);
      return undefined;
    }
  }

  async delCache(key: string): Promise<boolean> {
    try {
      await this.cacheManager.del(key);
      this.logger.debug(`del key ${key}`);
      return true;
    } catch (e) {
      this.logger.error(e);
      return false;
    }
  }

  /**
   * Review 7, Y1: a value the state store keeps must be small (its memory
   * is not evictable). A larger one is refused and logged: it belongs in the
   * response cache.
   */
  private fitsStateStore(key: string, value: unknown): boolean {
    let size = 0;
    try {
      size = Buffer.byteLength(JSON.stringify(value) ?? '');
    } catch {
      size = Number.POSITIVE_INFINITY;
    }
    if (size > STATE_VALUE_MAX_BYTES) {
      this.logger.error(
        `state store: value of ${key.slice(0, 80)} refused (${size} bytes, cap ${STATE_VALUE_MAX_BYTES}); cached answers belong in ResponseCacheService`,
      );
      return false;
    }
    return true;
  }

  /**
   * Stores a value the caller relies on (a sign-in challenge) for
   * `ttlSeconds`. Throws StateStoreUnavailableError when Redis fails (503).
   */
  async putState<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    if (!this.fitsStateStore(key, value)) {
      throw new Error(`state store: value of ${key.slice(0, 80)} is larger than ${STATE_VALUE_MAX_BYTES} bytes`);
    }
    try {
      await this.cacheManager.set<T>(key, value, { ttl: ttlSeconds });
    } catch (error) {
      throw asStateStoreError(`put ${key.split(':')[0]}`, error);
    }
  }

  /**
   * Reads a value the caller relies on. Undefined means "not there";
   * a Redis failure throws StateStoreUnavailableError (503), so that it is
   * never mistaken for "not there" (an expired / unknown challenge).
   */
  async getState<T>(key: string): Promise<T | undefined> {
    try {
      const value = await this.cacheManager.get<T>(key);
      return value === null ? undefined : value;
    } catch (error) {
      throw asStateStoreError(`get ${key.split(':')[0]}`, error);
    }
  }

  /** The Redis client behind the cache store, or undefined (in-memory store). */
  redisClient(): unknown {
    return (this.cacheManager as any).store?.getClient?.();
  }

  private get redis(): any {
    return this.redisClient();
  }

  /**
   * Reads a key and deletes it in one atomic step: of any number of
   * concurrent callers exactly one gets the value.
   */
  async takeCache<T>(key: string): Promise<T | undefined> {
    const redis = this.redis;
    try {
      if (!redis) {
        const value = await this.cacheManager.get<T>(key);
        if (value !== undefined && value !== null) {
          await this.cacheManager.del(key);
        }
        return value ?? undefined;
      }
      // review 8, Z12(b): BOTH results count. A value whose DEL failed (a
      // read-only replica, OOM) is still stored and could be taken again:
      // it is never returned (503 instead). An aborted transaction (null)
      // or a short answer is a failure too.
      const results = await redis.multi().get(key).del(key).exec();
      if (!Array.isArray(results) || results.length !== 2) {
        throw new Error(`MULTI GET+DEL answered ${JSON.stringify(results)?.slice(0, 100)}`);
      }
      const [[getError, raw], [delError, deleted]] = results;
      if (getError) {
        throw getError;
      }
      if (delError) {
        throw delError;
      }
      if (raw === null || raw === undefined) {
        return undefined;
      }
      if (Number(deleted) !== 1) {
        throw new Error(`DEL of a value just read removed ${deleted} key(s)`);
      }
      return JSON.parse(raw);
    } catch (error) {
      throw asStateStoreError(`take ${key.split(':')[0]}`, error);
    }
  }

  /**
   * SET NX with a TTL: true for the one caller that created the key.
   */
  async setIfAbsent(key: string, ttlSeconds: number): Promise<boolean> {
    const redis = this.redis;
    try {
      if (!redis) {
        if (await this.cacheManager.get(key)) {
          return false;
        }
        await this.cacheManager.set(key, true, { ttl: ttlSeconds });
        return true;
      }
      return (await redis.set(key, '1', 'EX', ttlSeconds, 'NX')) === 'OK';
    } catch (error) {
      // a lock that can not be taken is not "taken by someone else": the
      // caller must not proceed as if it were, nor without it (503)
      throw asStateStoreError(`lock ${key.split(':')[0]}`, error);
    }
  }

  /** Deletes every key matching a Redis glob pattern; returns how many. */
  async delByPattern(pattern: string): Promise<number> {
    try {
      const keys: string[] =
        (await (this.cacheManager as any).store?.keys?.(pattern)) ?? [];
      for (const key of keys) {
        await this.cacheManager.del(key);
      }
      return keys.length;
    } catch (e) {
      this.logger.error(e);
      return 0;
    }
  }

  /**
   * Whether the state store answers. A PING, not a write (third review T3:
   * it used to SET a key). Review 7, Y1: @Cacheable no longer calls it (it
   * uses the cache store, ResponseCacheService, which fails fast itself).
   */
  async healthCheck() {
    try {
      const redis = this.redis;
      if (redis) {
        return (await redis.ping()) === 'PONG';
      }
      await this.cacheManager.get('healthCheck');
      return true;
    } catch (e) {
      this.logger.error(`healthCheck ${e}`);
    }
    return false;
  }
}

export class CacheKeys {
  static chainIdKey(chainId: ChainId) {
    return `ChainId:${chainId}`;
  }

  static contractKeyWithChainId(chainId: ChainId, address: string) {
    return `Contract:${chainId}:${address}`;
  }

  static ethAccountKey(address: string) {
    return `EthAccount:${address}`;
  }

  static walletSummaryKey(address: string, contract?: string, chain?: number) {
    if (!contract) {
      return `aws-sqs-wallet-summary-url-${chain}-${address.toLowerCase()}`;
    } else {
      return `aws-sqs-wallet-summary-url-${chain}-${address.toLowerCase()}-${contract}`;
    }
  }

  static accountSummaryStatsKey(account: string) {
    return `aws-sqs-account-summary-url-${account}`;
  }

  static accountSummarySyncTaskKey() {
    return `aws-sqs-account-summary-url-accountSummarySyncTask`;
  }

  static contractAssetsQueueKey(chainId: number, contractAddress: string) {
    return `${CONTRACT_UPDATE_ASSETS_QUEUE}-${contractAddress}-${chainId}`;
  }

  static aggregatorOpenSeaDeleteSlugKey(slug: string) {
    return `aggregator:disableCollectionOrders:${slug}`;
  }

  static aggregatorOpenSeaNFTSoldKey(
    chainId: number,
    contract: string,
    tokenId: string,
  ) {
    return `aggregator:aggregatorOpenSeaNFTSoldKey:${chainId}:${contract}:${tokenId}`;
  }
}
