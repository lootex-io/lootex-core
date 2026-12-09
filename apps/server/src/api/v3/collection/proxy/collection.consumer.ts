import { Process, Processor } from '@nestjs/bull';
import { Job } from 'bull';
import { Logger } from '@nestjs/common';
import {
  ApiJobData,
  QueueCollection,
} from '@/core/bull-queue/bull-queue.constant';
import { WaitAndCache } from '@/core/bull-queue/cache/wait-and-cache.decorator';
import { CollectionDataService } from '@/api/v3/collection/proxy/collection-data.service';
import { JobWrites } from '@/core/bull-queue/job-writes.decorator';
import {
  BEST_COLLECTION_OFFER,
  CONTRACT_TOTALS,
  refreshScope,
} from '@/common/read-only/refresh-scopes';

@Processor(QueueCollection.name)
export class CollectionConsumer {
  private logger = new Logger(CollectionConsumer.name);
  constructor(private readonly collectionCoreService: CollectionDataService) {}

  @Process(QueueCollection.process.collectionInfo)
  // review 5, V13: what GET collections/:slug may write
  // (collection.controller.ts), without its queue part
  @JobWrites(
    'collection page refresh: best collection offer, cached totals',
    refreshScope(1, CONTRACT_TOTALS, BEST_COLLECTION_OFFER),
  )
  @WaitAndCache()
  collectionInfo(job: Job<ApiJobData>) {
    this.logger.log(`collectionInfo ${JSON.stringify(job.data)}`);
    const { data } = job.data;
    return this.collectionCoreService.getCollectionInfo(data);
  }
}
