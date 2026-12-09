import {
  CACHE_MANAGER,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { getQueueToken } from '@nestjs/bull';
import { Queue } from 'bull';
import { Sequelize } from 'sequelize-typescript';
import {
  QueueAsset,
  QueueCollection,
  QueueExplore,
  QueueOrder,
} from '@/core/bull-queue/bull-queue.constant';

const QUEUES = {
  QueueAsset,
  QueueCollection,
  QueueExplore,
  QueueOrder,
};
import { readOnlyGuardMode } from '@/configuration/read-only-guard';
import {
  installRedisGuardEverywhere,
  installSequelizeReadOnlyGuard,
} from './install';

/**
 * Installs the runtime read-only guard's database and Redis checks at boot
 * (the checks do nothing outside a request of a GET handler; mode `off`
 * installs nothing). The Sequelize hook is also installed by the
 * 'SEQUELIZE' provider (model/providers/sequelize.provider.ts).
 */
@Injectable()
export class ReadOnlyGuardInstaller implements OnModuleInit {
  private readonly logger = new Logger(ReadOnlyGuardInstaller.name);

  constructor(
    private readonly sequelize: Sequelize,
    @Optional() @Inject(CACHE_MANAGER) private readonly cacheManager?: any,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  onModuleInit() {
    const mode = readOnlyGuardMode();
    if (mode === 'off') return;
    installSequelizeReadOnlyGuard(this.sequelize);
    const cacheClient = this.cacheManager?.store?.getClient?.();
    const redis = installRedisGuardEverywhere(cacheClient ? [cacheClient] : []);
    // Connect every bull queue now, outside any request: a connection first
    // opened inside a request would carry that request's context into its
    // socket callbacks (ioredis flushes its offline queue from them).
    for (const name of Object.values(QUEUES).map((q) => q.name)) {
      try {
        const queue = this.moduleRef?.get<Queue>(getQueueToken(name), {
          strict: false,
        });
        queue?.isReady().catch(() => undefined);
      } catch {
        // queue not registered in this process
      }
    }
    this.logger.log(
      `READ_ONLY_GUARD=${mode}: GET handlers may write only what their @ReadOnly / @Refreshes declaration allows (${redis} ioredis copies wrapped)`,
    );
  }
}
