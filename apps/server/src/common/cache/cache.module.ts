import {
  CacheModule as NestCacheModule,
  Module,
  Global,
  DynamicModule,
  CacheModuleAsyncOptions,
  Provider,
} from '@nestjs/common';
import { CacheService } from './cache.service';
import {
  RESPONSE_CACHE_OPTIONS,
  ResponseCacheOptions,
  ResponseCacheService,
} from './response-cache.service';

/**
 * Review 7, Y1: two Redis roles. `options` configure the STATE store
 * (CacheService: the `redis` service, noeviction); `responseCache` the
 * evictable CACHE store (ResponseCacheService: the `redis-cache` service).
 * Without `responseCache` the response cache is off (every read a miss).
 */
@Global()
@Module({})
export class CacheModule {
  public static forRootAsync(
    options: CacheModuleAsyncOptions,
    responseCache?: {
      inject?: any[];
      useFactory: (...args: any[]) => ResponseCacheOptions | Promise<ResponseCacheOptions>;
    },
  ): DynamicModule {
    return {
      module: CacheModule,
      imports: [NestCacheModule.registerAsync(options)],
      providers: [CacheService, ResponseCacheService, responseCacheOptions(responseCache)],
      exports: [CacheService, ResponseCacheService],
    };
  }

  public static register(options?: CacheModuleAsyncOptions): DynamicModule {
    return {
      module: CacheModule,
      imports: [NestCacheModule.register(options)],
      providers: [CacheService, ResponseCacheService, responseCacheOptions()],
      exports: [CacheService, ResponseCacheService],
    };
  }
}

const responseCacheOptions = (responseCache?: {
  inject?: any[];
  useFactory: (...args: any[]) => ResponseCacheOptions | Promise<ResponseCacheOptions>;
}): Provider =>
  responseCache
    ? { provide: RESPONSE_CACHE_OPTIONS, inject: responseCache.inject ?? [], useFactory: responseCache.useFactory }
    : { provide: RESPONSE_CACHE_OPTIONS, useValue: {} };
