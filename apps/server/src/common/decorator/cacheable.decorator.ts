import { createHash } from 'crypto';
import * as serialize from 'serialize-javascript';
import { Inject } from '@nestjs/common';
import { ResponseCacheService } from '@/common/cache/response-cache.service';

// G15: a method that returns nothing (a void route such as PUT assets/fetch)
// is cached too, as this marker; otherwise its work ran on every call. null /
// false / 0 / '' are still not cached: many callers return null for a
// transient miss (an RPC error, a receipt not mined yet) that must be retried.
const CACHED_UNDEFINED = { __cacheable__: 'undefined' } as const;
const isCachedUndefined = (cached: any) =>
  cached?.__cacheable__ === CACHED_UNDEFINED.__cacheable__;

export function Cacheable(
  options: {
    key?: string;
    seconds?: number;
    keyHash?: boolean;
    /**
     * false: an `undefined` result is not cached either. Review 4: an RPC
     * read that failed returns undefined through @RpcCall, and the receipt
     * of a transaction was then "not found" for the cache's lifetime (found
     * by e2e 23 run twice within 2 minutes).
     */
    cacheUndefined?: boolean;
  } = {},
) {
  if (options.seconds === null || options.seconds === undefined) {
    options.seconds = 3; // 3 second
  }
  if (options.keyHash === null || options.keyHash === undefined) {
    options.keyHash = true;
  }
  // Review 7, Y1: cached answers live in the evictable cache store
  // (ResponseCacheService, `redis-cache`), never in the state store: a crawl
  // that fills the cache evicts old answers instead of failing the locks,
  // sign-in challenges and queues. A cache that is down or slow is a miss.
  const cacheInjection = Inject(ResponseCacheService);
  return (
    target: Object,
    propertyKey: string,
    descriptor?: PropertyDescriptor,
  ) => {
    cacheInjection(target, 'responseCache');

    const originalMethod = descriptor?.value;

    const newDescriptor: PropertyDescriptor = {
      ...descriptor,
      value: async function (...args: any[]): Promise<any> {
        const responseCache: ResponseCacheService = this.responseCache;
        // no cache configured: just the method (a cache that is down or slow
        // answers every read as a miss, every write is dropped)
        if (!responseCache || responseCache.enabled === false) {
          return originalMethod?.apply(this, args);
        }

        const finalKey = getCacheKey(
          options.key,
          propertyKey,
          args,
          options.keyHash,
        );
        const cacheData = await responseCache.getCache(finalKey);
        if (isCachedUndefined(cacheData)) {
          return undefined;
        }
        if (cacheData) {
          return cacheData;
        }
        const data = await originalMethod?.apply(this, args);
        if (data === undefined) {
          if (options.cacheUndefined !== false) {
            await responseCache.setCache(finalKey, CACHED_UNDEFINED, options.seconds);
          }
        } else if (data) {
          await responseCache.setCache(finalKey, data, options.seconds);
        }
        return data;
      },
    };
    return newDescriptor;
  };
}

interface CacheOptions {
  key: string;
  seconds: number;
}

export const getCacheKey = (
  passedInKey: string | string[],
  methodName: string,
  args: any[],
  enHash,
): string => {
  // Fall back to a default value (md5 hash of serialized arguments and context,
  // which is the instance the method was called from)
  const callMap = {
    methodName,
    args,
  };
  // console.log("callMap ", callMap);
  const serializedKey = serialize(callMap);
  // console.log(serializedKey);
  let hash = serializedKey;
  if (enHash) {
    hash = createHash('md5').update(serializedKey).digest('hex');
  }
  if (passedInKey) {
    return `${passedInKey}:${hash}`;
  }
  return hash;
};
