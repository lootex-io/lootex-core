import { OrderModule } from '@/api/v3/order/order.module';
import { MiddlewareConsumer, Module } from '@nestjs/common';
import { AppController } from '@/app.controller';
import { AssetModule } from '@/api/v3/asset/asset.module';
import { CollectionModule } from '@/api/v3/collection/collection.module';
import { ConfigurationService } from '@/configuration';
import { ContractModule } from '@/api/v3/contract/contract.module';
import { AuthModule } from '@/api/v3/auth/auth.module';

import { ThrottlerModule } from '@nestjs/throttler';
import { AppThrottlerGuard } from '@/common/guards/throttle';

import { HealthModule } from '@/common/health/health.module';
import { AccountModule } from '@/api/v3/account/account.module';
import { LibsModule } from '@/common/libs/libs.module';

import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import {
  ReadOnlyGuardInstaller,
  ReadOnlyInterceptor,
} from '@/common/read-only';
import { WalletModule } from '@/api/v3/wallet/wallet.module';
import { ExploreModule } from '@/api/v3/explore/explore.module';
import { CoreModule } from '@/core/core.module';
import { LegacyCachePurge } from '@/common/cache/legacy-cache-purge';
import { PreviewReqInfoMiddleware } from '@/common/middleware/preview-req-info.middleware';
import { CurrencyPriceModule } from '@/microservice/currency-price/currency.price.module';

@Module({
  imports: [
    CoreModule.forRoot(),
    ThrottlerModule.forRootAsync({
      inject: [ConfigurationService],
      useFactory: async (config: ConfigurationService) => {
        return {
          ttl: config.get('THROTTLER_TTL'),
          limit: config.get('THROTTLER_LIMIT'),
        };
      },
    }),
    HealthModule.forRootAsync({
      inject: [ConfigurationService],
      useFactory: async (config: ConfigurationService) => ({
        db: {
          enabled: true,
        },
        redis: {
          enabled: true,
          host: config.get('REDIS_HOST'),
          port: config.get('REDIS_PORT'),
          password: config.get('REDIS_PASSWORD'),
        },
      }),
    }),
    AuthModule.forRootAsync({
      inject: [ConfigurationService],
      useFactory: async () => ({}),
    }),
    // SentryModule.forRootAsync({
    //   inject: [ConfigurationService],
    //   enable: !!process.env.SENTRY_DSN,
    //   useFactory: async (config: ConfigurationService) => ({
    //     dsn: config.get('SENTRY_DSN'),
    //     debug: false,
    //     release: config.get('BUILD_ID'),
    //     environment: config.get('NODE_ENV'),
    //     tracesSampleRate: 1.0,
    //     logLevel: 'info',
    //     close: {
    //       enabled: true,
    //     },
    //   }),
    // }),
    // QueueModule.forRootAsync({
    //   type: PUBSUB_QUEUE,
    //   pubsubOptions: {
    //     inject: [ConfigurationService],
    //     useFactory: async (config: ConfigurationService) => ({
    //       projectName: config.get('GCP_PROJECT_NAME'),
    //     }),
    //   },
    // }),
    AccountModule,
    AssetModule,
    CollectionModule,
    ContractModule,
    ExploreModule,

    LibsModule,
    OrderModule,

    WalletModule,
    CurrencyPriceModule,
  ],
  controllers: [AppController],
  providers: [
    {
      provide: APP_GUARD,
      // the global limit, and the tighter @StrictThrottle() one (common/guards/throttle.ts)
      useClass: AppThrottlerGuard,
    },
    // GET handlers write only what @ReadOnly / @Refreshes declares
    // (READ_ONLY_GUARD, common/read-only/; third review T3)
    { provide: APP_INTERCEPTOR, useClass: ReadOnlyInterceptor },
    ReadOnlyGuardInstaller,
    // review 7, Y1: deletes cached answers of the old single-Redis layout
    // from the state store at start (API only; idempotent)
    LegacyCachePurge,
  ],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(PreviewReqInfoMiddleware).forRoutes('*');
  }
}
