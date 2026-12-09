export interface ApiJobData {
  cacheKey: string;
  data: any;
}

export const QueueCollection = {
  name: 'Collection-Api',
  process: {
    collectionInfo: 'collectionInfo',
  },
};

export const QueueAsset = {
  name: 'Asset-Api',
  process: {
    assetInfo: 'assetInfo',
  },
};

export const QueueOrder = {
  name: 'Order',
  process: {
    updateBestOrder: 'updateBestOrder',
  },
};

/**
 * queue constant for explore api
 */
export const QueueExplore = {
  name: 'Explore-Api',
  process: {
    assets: 'assets',
  },
};

export const CACHE_API_DATA_DURATION = 86400;
export const QUEUE_REDIS_JOB_LOCK = 3; // 发送queue消息3s锁

/**
 * Review 5, V13: a cache hit of `@CacheOrQueue` queues no refresh job when
 * its queue already holds this many jobs (waiting + delayed + paused). Each
 * refresh queue carries one job type, except Explore-Api (`assets` and
 * `assetsTest`), whose two job types share the bound. The cached answer is
 * served either way; the refresh happens on a later hit once the queue has
 * drained. Bounds the Redis memory of distinct public argument sets.
 */
export const REFRESH_QUEUE_MAX_PENDING = 500;
