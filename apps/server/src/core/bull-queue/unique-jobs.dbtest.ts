/**
 * Review 6, X11, against real Bull and Redis (the e2e stack's,
 * TEST_REDIS_PORT, see e2e/run.sh db-test): a failing consumer of the Order
 * queue must not block the next recompute of the same asset. As found,
 * the job was kept on failure (removeOnFail: 5), Bull ignored the next add
 * of its id, and OrderQueueService waited on `job.finished()` of the failed
 * job, which rejects: nothing ran again. (Unit version with Bull's rules
 * modelled: queue/order-queue.spec.ts.)
 */
import Bull = require('bull');
import { UpdateAssetOrderCategory } from '@/core/dao/asset-extra-dao';
import { QueueOrder } from './bull-queue.constant';
import { QUEUE_DEFAULT_JOB_OPTIONS } from './bull-queue.module';
import { OrderQueueService } from './queue/order-queue.service';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const waitFor = async (check: () => boolean, ms = 10_000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) return false;
    await sleep(50);
  }
  return true;
};

describe('X11: Order queue against Redis - a failed job never blocks its asset', () => {
  let queue: Bull.Queue;

  beforeAll(async () => {
    queue = new Bull(`Order-x11-dbtest-${process.pid}-${Date.now()}`, {
      prefix: 'LootexQueueTest',
      redis: {
        host: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
        port: Number(process.env.TEST_REDIS_PORT ?? 16379),
        password: process.env.TEST_REDIS_PASSWORD || undefined,
      },
      defaultJobOptions: QUEUE_DEFAULT_JOB_OPTIONS,
    });
    await queue.isReady();
  });

  afterAll(async () => {
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
  });

  it('first job fails, the next call for the same asset runs again', async () => {
    const runs: string[] = [];
    let failures = 1;
    // the returned promise is the worker loop; failures surface in the jobs
    queue.process(QueueOrder.process.updateBestOrder, async (job) => {
      runs.push(job.data.assetId);
      if (failures > 0) {
        failures -= 1;
        throw new Error('database hiccup');
      }
      return true;
    }).catch(() => undefined);
    const service = new OrderQueueService(queue);

    await service.updateAssetBestOrder('x11-asset', null, UpdateAssetOrderCategory.ListingAndOffer);
    expect(await waitFor(() => runs.length === 1)).toBe(true);
    // let the failure be recorded (and the job removed or kept)
    await sleep(300);

    await service.updateAssetBestOrder('x11-asset', null, UpdateAssetOrderCategory.ListingAndOffer);
    expect(await waitFor(() => runs.length === 2, 5_000)).toBe(true);
  }, 30_000);
});
