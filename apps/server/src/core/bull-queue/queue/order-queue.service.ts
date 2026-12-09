import { Injectable, Logger } from '@nestjs/common';
import { UpdateAssetOrderCategory } from '@/core/dao/asset-extra-dao';
import { SeaportOrder } from '@/model/entities';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { QueueOrder } from '@/core/bull-queue/bull-queue.constant';
import { getCacheKey } from '@/common/decorator/cacheable.decorator';
import { enqueueUnique } from '@/core/bull-queue/enqueue-unique';

@Injectable()
export class OrderQueueService {
  private logger = new Logger(OrderQueueService.name);
  constructor(
    @InjectQueue(QueueOrder.name) private readonly orderQueue: Queue,
  ) {}

  async updateAssetBestOrder(
    assetId: string,
    order: SeaportOrder | null,
    type: UpdateAssetOrderCategory,
  ) {
    const jobId = getCacheKey(
      'AssetQueueService',
      'updateAssetBestOrder',
      [assetId, order, type],
      true,
    );
    const data = {
      assetId: assetId,
      order: order?.toJSON(),
      updateCategory: type,
      exeDate: new Date().toLocaleString(),
    };
    // review 6, X11: a failed recompute of this asset no longer blocks the
    // next ones (core/bull-queue/enqueue-unique.ts); one running now is
    // followed by a new one, the data may have changed after it read it
    await enqueueUnique(
      this.orderQueue,
      QueueOrder.process.updateBestOrder,
      data,
      jobId,
      'requeue',
    );
  }
}
