import { Process, Processor } from '@nestjs/bull';
import { QueueOrder } from '@/core/bull-queue/bull-queue.constant';
import { Logger } from '@nestjs/common';
import { Job } from 'bull';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { JobWrites } from '@/core/bull-queue/job-writes.decorator';

@Processor(QueueOrder.name)
export class OrderConsumer {
  private logger = new Logger(OrderConsumer.name);
  constructor(private readonly assetExtraDao: AssetExtraDao) {
    this.logger.log('OrderConsumer constructor');
  }

  @Process(QueueOrder.process.updateBestOrder)
  // review 5, V13: AssetExtraDao.refreshBestOrders, one asset_extra row
  @JobWrites('asset_extra best listing / best offer of one asset', {
    tables: ['asset_extra'],
    maxRows: 1,
  })
  async updateBestOrder(job: Job<any>) {
    this.logger.debug(
      `updateBestOrder jobId: ${job.id} Start. data: ${JSON.stringify(job.data)}`,
    );
    const { assetId, order, updateCategory } = job.data;

    // await sleep(3000); // 3 seconds
    return this.assetExtraDao.updateAssetExtraBestOrderByAssetId(
      assetId,
      order,
      updateCategory,
    );
    // this.logger.log(`updateBestOrder jobId: ${job.id} End.`);
  }
}
