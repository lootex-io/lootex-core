import { Injectable, Logger } from '@nestjs/common';
import { Cron, Timeout } from '@nestjs/schedule';
import { CurrencyService as ThridPartyCurrencyService } from '@/core/third-party-api/currency/currency.service';
import { CacheService } from '@/common/cache/cache.service';
import { runExclusive } from '@/common/utils/run-exclusive';
import { urlsToHost } from '@/core/exception/redact';

@Injectable()
export class CurrencyTasksService {
  private readonly logger = new Logger(CurrencyTasksService.name);
  private failing = false;

  constructor(
    private readonly thirdPartyCurrencyService: ThridPartyCurrencyService,
    private readonly cacheService: CacheService,
  ) { }

  // under the job lock (T9): one update at a time, across replicas
  @Cron('0 */5 * * * *')
  async handleCron() {
    await runExclusive(this.cacheService, 'currency-price:update', 240, () => this.updatePrices(), this.logger);
  }

  @Timeout(0)
  async handleTimeout() {
    await runExclusive(this.cacheService, 'currency-price:update', 240, () => this.updatePrices(), this.logger);
  }

  // USD prices are optional (orders are stored with USD price 0 without them),
  // so a failing feed is reported once, not on every run.
  private async updatePrices() {
    try {
      await this.thirdPartyCurrencyService.updatePricesToCache();
      if (this.failing) {
        this.logger.log('Price feed recovered');
      }
      this.failing = false;
    } catch (err) {
      if (!this.failing) {
        this.logger.warn(
          `Price feed update failed, USD prices will be stale or 0 until it recovers (check PRICE_FEED_RPC_URL): ${urlsToHost(String(err?.message ?? err))}`,
        );
      }
      this.failing = true;
    }
  }
}
