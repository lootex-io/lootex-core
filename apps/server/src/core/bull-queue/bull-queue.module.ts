import {
  QueueAsset,
  QueueCollection,
  QueueOrder,
  QueueExplore,
} from '@/core/bull-queue/bull-queue.constant';
import { BullModule } from '@nestjs/bull';
import { UNIQUE_JOB_OPTIONS } from '@/core/bull-queue/enqueue-unique';
import { Module } from '@nestjs/common';

/**
 * Review 6, X11: what every job of the Order queue gets unless
 * the add says otherwise; a kept failed (or completed) job would block its
 * job id. core/bull-queue/unique-jobs.spec.ts holds it to UNIQUE_JOB_OPTIONS.
 */
export const QUEUE_DEFAULT_JOB_OPTIONS = { ...UNIQUE_JOB_OPTIONS };

// Review 7 (open item of review 6): the `BiruStore` queue (no producer, no
// consumer) is no longer registered.
@Module({
  imports: [
    BullModule.registerQueue(
      { name: QueueCollection.name },
      { name: QueueAsset.name },
      { name: QueueExplore.name },
      {
        name: QueueOrder.name,
        limiter: {
          max: 40, // 每秒最多处理 40 个任务
          duration: 1000, // 限制周期（毫秒）
        },
        // review 6, X11: a kept failed job blocks its job id; failures are
        // logged by the consumer (JobWrites)
        defaultJobOptions: QUEUE_DEFAULT_JOB_OPTIONS,
      },
    ),
  ],
  providers: [],
  exports: [BullModule], // 让其他模块可以复用
})
export class BullQueueModule {}
