/**
 * Review 6, X11: OrderQueueService.updateAssetBestOrder queued the recompute
 * of an asset's best listing / offer under a fixed job id (per asset) on a
 * queue whose jobs were kept on failure (`removeOnFail: 5`). Bull ignores an
 * add whose id is stored in any state, and the service, finding the failed
 * job, waited for `job.finished()` - which rejects at once - and queued
 * nothing: after ONE failed recompute that asset's best order was never
 * recomputed again (until 5 other jobs had failed, if ever).
 *
 * A failing consumer against the queue rules of Bull (fake-bull-queue.ts;
 * against real Bull and Redis: unique-jobs.dbtest.ts).
 */
import { UpdateAssetOrderCategory } from '@/core/dao/asset-extra-dao';
import { QUEUE_DEFAULT_JOB_OPTIONS } from '@/core/bull-queue/bull-queue.module';
import { FakeBullQueue } from '@/core/bull-queue/fake-bull-queue';
import { OrderQueueService } from './order-queue.service';

const flush = () => new Promise((r) => setImmediate(r));

const setup = () => {
  const queue = new FakeBullQueue(QUEUE_DEFAULT_JOB_OPTIONS);
  const service = new OrderQueueService(queue as any);
  const runs: string[] = [];
  let failNext = 0;
  const consume = () =>
    queue.drain(async (job) => {
      runs.push(job.data.assetId);
      if (failNext > 0) {
        failNext -= 1;
        throw new Error('database hiccup');
      }
    });
  return { queue, service, runs, consume, failOnce: () => (failNext = 1) };
};

describe('X11: a failed best-order recompute never blocks the next ones of that asset', () => {
  it('after a failed job, the next call queues a new one and it runs', async () => {
    const { service, runs, consume, failOnce } = setup();
    failOnce();
    await service.updateAssetBestOrder('asset-1', null, UpdateAssetOrderCategory.ListingAndOffer);
    await consume();
    expect(runs).toEqual(['asset-1']); // ran and failed

    await service.updateAssetBestOrder('asset-1', null, UpdateAssetOrderCategory.ListingAndOffer);
    await flush();
    await consume();
    expect(runs).toEqual(['asset-1', 'asset-1']);
  });

  it('a call while the job runs queues one more after it, whether it completes or fails', async () => {
    const { queue, service, runs } = setup();
    await service.updateAssetBestOrder('asset-2', null, UpdateAssetOrderCategory.ListingAndOffer);
    const [job] = [...queue.jobs.values()];
    job.state = 'active'; // a worker took it
    await service.updateAssetBestOrder('asset-2', null, UpdateAssetOrderCategory.ListingAndOffer);
    job.settle('failed', new Error('database hiccup'));
    await flush();
    await flush();
    await queue.drain(async (j) => {
      runs.push(j.data.assetId);
    });
    expect(runs).toEqual(['asset-2']);
    expect(queue.jobs.size).toBe(0);
  });

  it('a call while the job waits adds nothing (one pending job per asset)', async () => {
    const { queue, service } = setup();
    await service.updateAssetBestOrder('asset-3', null, UpdateAssetOrderCategory.ListingAndOffer);
    await service.updateAssetBestOrder('asset-3', null, UpdateAssetOrderCategory.ListingAndOffer);
    expect(queue.added).toHaveLength(1);
  });
});
