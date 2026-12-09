import { Inject } from '@nestjs/common';
import { ResponseCacheService } from '@/common/cache/response-cache.service';
import { CACHE_API_DATA_DURATION } from '@/core/bull-queue/bull-queue.constant';

/**
 * 等待函数执行，并缓存结果
 * @param ttl 单位s
 * @constructor
 */
export function WaitAndCache(ttl?: number): MethodDecorator {
  ttl = ttl || CACHE_API_DATA_DURATION; // 默认1天
  // review 7, Y1: the refreshed answer goes to the evictable cache store
  const cacheInjection = Inject(ResponseCacheService);
  return function (target, propertyKey, descriptor: PropertyDescriptor) {
    cacheInjection(target, 'responseCache');
    const originalMethod = descriptor.value; // 目标方法（handleBackgroundTask）
    descriptor.value = async function (...args: any[]) {
      const job = args[0]; // 获取 Bull 任务
      const { cacheKey } = job.data; // ApiJobDto 类型
      const responseCache: ResponseCacheService = this.responseCache;
      // console.log(
      //   `WaitAndCache: ⏳ 执行方法 ${String(propertyKey)}，等待任务完成`,
      // );
      const result = await originalMethod.apply(this, args); // 执行原始方法

      if (result) {
        // console.log(
        //   `WaitAndCache: ✅ 任务完成，更新缓存 ${cacheKey}，TTL: ${ttl} 秒`,
        // );
        await responseCache.setCache(cacheKey, result, ttl);
      }
      return result;
    };
    return descriptor;
  };
}
