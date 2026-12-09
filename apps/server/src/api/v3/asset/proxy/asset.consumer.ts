import { Process, Processor } from '@nestjs/bull';
import { ApiJobData, QueueAsset } from '@/core/bull-queue/bull-queue.constant';
import { Logger } from '@nestjs/common';
import { WaitAndCache } from '@/core/bull-queue/cache/wait-and-cache.decorator';
import { Job } from 'bull';
import { AssetDataService } from '@/api/v3/asset/proxy/asset-data.service';
import { JobWrites } from '@/core/bull-queue/job-writes.decorator';
import {
  ASSET_IMPORT,
  BEST_COLLECTION_OFFER,
  ORDER_REVALIDATION,
  refreshScope,
  times,
} from '@/common/read-only/refresh-scopes';
import { ASSET_PAGE_REVALIDATIONS_MAX } from '@/api/v3/asset/asset.controller';

@Processor(QueueAsset.name)
export class AssetConsumer {
  private logger = new Logger(AssetConsumer.name);
  constructor(private readonly dataService: AssetDataService) {}

  @Process(QueueAsset.process.assetInfo)
  // review 5, V13: what GET assets/:chain/:contract/:tokenId may write
  // (asset.controller.ts), without its queue part
  @JobWrites(
    'asset page refresh: import of a missing asset, best orders',
    refreshScope(
      1,
      ASSET_IMPORT,
      times(ASSET_PAGE_REVALIDATIONS_MAX, ORDER_REVALIDATION),
      BEST_COLLECTION_OFFER,
    ),
  )
  @WaitAndCache()
  assetInfo(job: Job<ApiJobData>) {
    this.logger.log(`assetInfo ${JSON.stringify(job.data)}`);
    const { data } = job.data;
    return this.dataService.getAssetInfo(data);
  }
}
