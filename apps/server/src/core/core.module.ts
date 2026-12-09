import { Global, Module } from '@nestjs/common';
import { SequelizeModule } from '@nestjs/sequelize';
import { entities } from '@/model/entities';
import { CacheModule } from '@/common/cache';
import { responseCacheOptionsFrom } from '@/common/cache/response-cache.options';
import {
  bullRedisOptions,
  stateStoreCacheManagerOptions,
  stateStoreConnection,
} from '@/core/clients/redis-clients';
import { sequelizeOptions } from '@/core/clients/postgres-client';
import { HttpClientModule } from '@/core/clients/http-clients';
import { ConfigurationModule, ConfigurationService } from '@/configuration';
import { LoggerModule } from 'nestjs-pino';
import { AssetDao } from '@/core/dao/asset-dao';
import { RpcService } from '@/core/third-party-api/rpc/rpc.service';
import { GatewayService } from '@/core/third-party-api/gateway/gateway.service';
import { CurrencyService } from '@/core/third-party-api/currency/currency.service';
import { CollectionDao } from '@/core/dao/collection-dao';
import { LibsDao } from '@/core/dao/libs-dao';
import { LibsService } from '@/common/libs/libs.service';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { TraitDao } from '@/core/dao/trait-dao';
import { CWLogService } from '@/core/third-party-api/cloudwatch-log/cw-log.service';
import { APP_FILTER } from '@nestjs/core';
import { AllExceptionFilter } from '@/core/exception/all-exception.filter';
import { AppLogger } from '@/core/log/app-log';
import { loggerParams } from '@/core/log/pino-options';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { RpcHandlerService } from '@/core/third-party-api/rpc/rpc-handler.service';
import { OrderDao } from '@/core/dao/order-dao';
import { LogService } from '@/core/log/log.service';
import { OrderStateService } from '@/core/order-state/order-state.service';

import { providers } from '@/model/providers';

import { EventPollerDao } from '@/core/dao/event-poller.dao';
import { PollerDeadLetterDao } from '@/core/dao/poller-dead-letter-dao';
import { MoralisNftApiService } from '@/core/third-party-api/moralis/moralis-nft-api.service';
import { AlchemyNftApiService } from '@/core/third-party-api/alchemy/alchemy-nft-api.service';
import { NftscanNftApiService } from '@/core/third-party-api/nftscan/nftscan-nft-api.service';

import { BullModule } from '@nestjs/bull';
import { BullQueueModule } from '@/core/bull-queue/bull-queue.module';
import { OrderQueueService } from '@/core/bull-queue/queue/order-queue.service';

interface CoreOptions {
  dbPoolMax?: number;
  dbPoolMin?: number;
  dbPoolAcquire?: number;
  dbPoolIdle?: number;
}

@Global()
@Module({})
export class CoreModule {
  private tag = CoreModule.name;

  constructor() {}

  static forRoot(options?: CoreOptions) {
    // defaults: core/clients/postgres-client.ts (review 8, A1: acquire
    // 10 s, as found 60 s)
    options = { ...options };

    return {
      module: CoreModule,
      imports: [
        BullModule.forRootAsync({
          inject: [ConfigurationService],
          // review 8, Z1 / A1: fail-fast producer client (core/clients)
          useFactory: async (config: ConfigurationService) =>
            bullRedisOptions(stateStoreConnection((key) => config.get(key))),
        }),
        BullQueueModule,
        ConfigurationModule,
        // Every line of every process is redacted inside the logger (review 4
        // U21; core/log/pino-options.ts, core/log/redact.ts)
        LoggerModule.forRootAsync({
          inject: [ConfigurationService],
          useFactory: async (config: ConfigurationService) =>
            loggerParams({ production: config.get('NODE_ENV') === 'production' }),
        }),
        // Review 7, Y1: two Redis roles. The STATE store (REDIS_HOST, compose
        // service `redis`, noeviction): locks, sign-in challenges, queues,
        // poller bookkeeping. The CACHE store (REDIS_CACHE_HOST, compose
        // service `redis-cache`, allkeys-lru): cached answers only
        // (common/cache/response-cache.service.ts).
        CacheModule.forRootAsync(
          {
            inject: [ConfigurationService],
            // fail within seconds, never hang a request (Y1; core/clients)
            useFactory: async (config: ConfigurationService) =>
              stateStoreCacheManagerOptions(stateStoreConnection((key) => config.get(key))),
          },
          {
            inject: [ConfigurationService],
            useFactory: (config: ConfigurationService) =>
              responseCacheOptionsFrom((key) => config.get(key)),
          },
        ),
        HttpClientModule,
        // review 8, A1: connect / pool / statement timeouts (core/clients)
        SequelizeModule.forRootAsync({
          inject: [ConfigurationService],
          useFactory: async (config: ConfigurationService) =>
            sequelizeOptions((key) => config.get(key), options, entities) as any,
        }),
        SequelizeModule.forFeature(entities),
      ],
      providers: [
        {
          provide: APP_FILTER,
          useClass: AllExceptionFilter,
        },
        ConfigurationService,
        AppLogger,
        LibsDao,
        AssetDao,
        AssetExtraDao,
        CollectionDao,
        SeaportOrderHistoryDao,
        OrderDao,
        OrderStateService,
        MoralisNftApiService,
        AlchemyNftApiService,
        NftscanNftApiService,
        TraitDao,
        LibsService,
        RpcService,
        RpcHandlerService,
        GatewayService,
        CurrencyService,
        CWLogService,
        LogService,

        EventPollerDao,
        PollerDeadLetterDao,

        OrderQueueService,
        // CoreConsumer,
        ...providers,
      ],
      exports: [
        ConfigurationService,
        HttpClientModule,
        AppLogger,
        LibsDao,
        AssetDao,
        AssetExtraDao,
        CollectionDao,
        SeaportOrderHistoryDao,
        TraitDao,
        OrderDao,
        OrderStateService,
        RpcService,
        RpcHandlerService,
        GatewayService,
        CurrencyService,
        CWLogService,
        LogService,
        MoralisNftApiService,
        AlchemyNftApiService,
        NftscanNftApiService,

        EventPollerDao,
        PollerDeadLetterDao,

        OrderQueueService,
      ],
    };
  }
}
