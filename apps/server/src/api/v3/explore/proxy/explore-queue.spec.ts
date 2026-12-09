/**
 * Review 4 (W8 handoff H4): a cache refresh queued by `GET explore/assets/test`
 * must recompute the `/test` answer, not the `/assets` one. For every job the
 * proxy queues, the consumer method registered for that job name calls the
 * same data method as the proxy method.
 */
import 'reflect-metadata';
import { ExploreProxyService } from './explore-proxy.service';
import { ExploreConsumer } from './explore.consumer';

declare const describe: any, it: any, expect: any;

/** the @Process name of a consumer method (read from whatever metadata key carries `{ name }`) */
const processName = (fn: unknown): string | undefined => {
  for (const key of Reflect.getMetadataKeys(fn as object)) {
    const value = Reflect.getMetadata(key, fn as object);
    if (value && typeof value === 'object' && typeof value.name === 'string') return value.name;
  }
  return undefined;
};

describe('explore cache refresh jobs reach the matching handler', () => {
  it('assets and assetsTest each refresh their own answer', async () => {
    const calls: string[] = [];
    const dataService = {
      assets: async () => (calls.push('assets'), ['a']),
      assetsTest: async () => (calls.push('assetsTest'), ['t']),
    };
    const queued: string[] = [];
    const proxy = Object.assign(Object.create(ExploreProxyService.prototype), {
      dataService,
      // a cache hit without a lock: the proxy queues a refresh job
      redisService: { getCache: async (k: string) => (k.endsWith(':lock') ? undefined : ['cached']), setCache: async () => 0 },
      // review 7, Y1: the cached answer comes from the cache store
      responseCache: { getCache: async () => ['cached'], setCache: async () => true },
      // review 6 X11: CacheOrQueue looks the job id up first (enqueueUnique)
      moduleRef: { get: async () => ({ count: async () => 0, getJob: async () => null, add: async (name: string) => queued.push(name) }) },
    });
    const consumer = Object.assign(Object.create(ExploreConsumer.prototype), {
      dataService,
      logger: { log: () => 0 },
      // review 7, Y1: WaitAndCache writes to the cache store
      responseCache: { setCache: async () => true },
    });
    const handlers = new Map<string, (job: unknown) => Promise<unknown>>();
    for (const method of Object.getOwnPropertyNames(ExploreConsumer.prototype)) {
      const name = processName((ExploreConsumer.prototype as any)[method]);
      if (name) handlers.set(name, (job) => (consumer as any)[method](job));
    }

    for (const method of ['assets', 'assetsTest'] as const) {
      queued.length = 0;
      calls.length = 0;
      await proxy[method]({ limit: 1, page: 1 });
      // review 8, Z1: the refresh is queued without being awaited; let it run
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(queued.length).toBe(1);
      const handler = handlers.get(queued[0]);
      expect(handler).toBeDefined();
      await handler!({ data: { cacheKey: 'k', data: {} } });
      expect(calls).toEqual([method]);
    }
  });
});
