import { Inject, Logger } from '@nestjs/common';
import {
  CACHE_API_DATA_DURATION,
  QUEUE_REDIS_JOB_LOCK,
  REFRESH_QUEUE_MAX_PENDING,
} from '@/core/bull-queue/bull-queue.constant';
import { CacheService } from '@/common/cache/cache.service';
import { ResponseCacheService } from '@/common/cache/response-cache.service';
import { Queue } from 'bull';
import { getCacheKey } from '@/common/decorator/cacheable.decorator';
import { ModuleRef } from '@nestjs/core';
import { enqueueUnique } from '@/core/bull-queue/enqueue-unique';

const logger = new Logger('CacheOrQueue');

/** Review 8, Z1: how long a background refresh may take to be queued. */
export const REFRESH_ENQUEUE_TIMEOUT_MS = 3_000;

const withDeadline = <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
};

/**
 * Review 5, V13 / review 6, X19: every distinct public argument set is a
 * cache key, so the queue is bounded here: at most one pending job per key
 * (job id = cache key, enqueueUnique) and none while the queue is full. The
 * capacity is checked BEFORE the per-key lock is written, so a full queue
 * costs no Redis write per hit. Best effort: the caller has already got
 * the cached answer (review 8, Z1).
 */
async function queueRefresh(
  moduleRef: ModuleRef,
  redisService: CacheService,
  queueName: string,
  job: string,
  cacheKey: string,
  data: unknown,
  queueJobLock: number,
): Promise<void> {
  const queue = await moduleRef.get<Queue>(`BullQueue_${queueName}`, { strict: false });
  if ((await queue.count()) >= REFRESH_QUEUE_MAX_PENDING) return;
  const lockKey = `${cacheKey}:lock`;
  if (await redisService.getCache(lockKey)) return;
  await redisService.setCache(lockKey, '1', queueJobLock);
  // a running refresh of this key is recent enough: 'skip'; a failed one
  // never blocks the key (review 6, X11)
  await enqueueUnique(queue, job, { cacheKey, data }, cacheKey, 'skip');
}

export function CacheOrQueue(
  queueName: string,
  job: string,
  queueJobLock: number = QUEUE_REDIS_JOB_LOCK,
  ttl?: number,
) {
  ttl = ttl || CACHE_API_DATA_DURATION;
  // review 7, Y1: the answer is cached in the evictable cache store
  // (ResponseCacheService); the short refresh lock stays in the state store
  const redisInjection = Inject(CacheService);
  const cacheInjection = Inject(ResponseCacheService);
  const moduleRefInjection = Inject(ModuleRef);
  return (target, propertyKey, descriptor: PropertyDescriptor) => {
    redisInjection(target, 'redisService');
    cacheInjection(target, 'responseCache');
    moduleRefInjection(target, 'moduleRef');
    const originalMethod = descriptor.value; // 目标方法（handleBackgroundTask）
    descriptor.value = async function (...args: any[]) {
      const moduleRef: ModuleRef = this.moduleRef; // 获取 ModuleRef
      const data = args[0];
      const redisService: CacheService = this.redisService;
      const responseCache: ResponseCacheService = this.responseCache;

      const cacheKey = getCacheKey(
        `CacheOrQueue:${queueName}:${job}`,
        propertyKey,
        args,
        true,
      );
      const cacheData = await responseCache.getCache(cacheKey);
      if (cacheData) {
        // Review 8, Z1: the cached answer is served FIRST; the refresh is
        // queued without being awaited (as found the hit awaited Bull's
        // `queue.count()`, which with the state Redis down waited minutes in
        // ioredis' offline queue). The refresh gives up after
        // REFRESH_ENQUEUE_TIMEOUT_MS; a failure is logged, never thrown.
        withDeadline(
          queueRefresh(moduleRef, redisService, queueName, job, cacheKey, data, queueJobLock),
          REFRESH_ENQUEUE_TIMEOUT_MS,
        ).catch((err) =>
          logger.warn(
            `refresh of ${queueName}:${job} not queued: ${(err as Error)?.message ?? err}`,
          ),
        );
        return cacheData;
      } else {
        // console.log(`🚀 缓存未命中，执行实际方法逻辑`);
        const data = await originalMethod.apply(this, args);
        if (data) {
          // console.log(`✅ 任务完成，更新缓存 ${cacheKey}，TTL: ${ttl} 秒`);
          await responseCache.setCache(cacheKey, data, ttl);
        }
        return data;
      }
    };
    return descriptor;
  };
}
