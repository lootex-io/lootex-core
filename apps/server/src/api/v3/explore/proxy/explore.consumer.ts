import { Process, Processor } from '@nestjs/bull';
import { Job } from 'bull';
import { Logger } from '@nestjs/common';
import {
  ApiJobData,
  QueueExplore,
} from '@/core/bull-queue/bull-queue.constant';
import { WaitAndCache } from '@/core/bull-queue/cache/wait-and-cache.decorator';
import { ExploreDataService } from '@/api/v3/explore/proxy/explore-data.service';
import { EXPLORE_ASSETS_TEST_JOB } from './explore-queue';
import { JobWrites } from '@/core/bull-queue/job-writes.decorator';
import {
  BEST_COLLECTION_OFFER,
  refreshScope,
} from '@/common/read-only/refresh-scopes';
import { RESTRICTED_LIMIT } from '@/common/utils/constants';

// review 5, V13: what GET explore/assets may write (explore.controller.ts),
// without its queue part
const EXPLORE_ASSETS_JOB_WRITES = refreshScope(RESTRICTED_LIMIT, BEST_COLLECTION_OFFER);

@Processor(QueueExplore.name)
export class ExploreConsumer {
  private logger = new Logger(ExploreConsumer.name);
  constructor(private readonly dataService: ExploreDataService) {}

  @Process(QueueExplore.process.assets)
  @JobWrites('explore assets refresh: best collection offers', EXPLORE_ASSETS_JOB_WRITES)
  @WaitAndCache(3)
  assets(job: Job<ApiJobData>) {
    this.logger.log(`assets ${JSON.stringify(job.data)}`);
    const { data } = job.data;
    return this.dataService.assets(data);
  }

  @Process(EXPLORE_ASSETS_TEST_JOB)
  @JobWrites('explore assets refresh: best collection offers', EXPLORE_ASSETS_JOB_WRITES)
  @WaitAndCache(3)
  assetsTest(job: Job<ApiJobData>) {
    const { data } = job.data;
    return this.dataService.assetsTest(data);
  }
}
