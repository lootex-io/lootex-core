import { CollectionService } from '@/api/v3/collection/collection.service';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Sequelize } from 'sequelize-typescript';
import { CollectionTradingData, TradingRecordLog } from '@/model/entities';
import { InjectModel } from '@nestjs/sequelize';
import { logRunDuration } from '@/common/decorator/log-run-duration.decorator';
import { ProviderTokens } from '@/model/providers';
import { QueryTypes } from 'sequelize';
import {
  TimeRange,
  TRADING_BOARD_TABLE,
} from '@/api/v3/collection/collection.interface';
import { Promise as Bluebird } from 'bluebird';
import { inBackground } from '@/common/utils/background';
import { CacheService } from '@/common/cache/cache.service';
import { ExclusiveRun, runExclusive } from '@/common/utils/run-exclusive';
import { COLLECTIONS_FLOOR_SQL, floorReplacements } from '@/core/dao/floor-price';

@Injectable()
export class CollectionTradingDataService {
  private readonly logger = new Logger(CollectionTradingDataService.name);

  constructor(
    private readonly collectionService: CollectionService,

    @Inject(ProviderTokens.Sequelize)
    private readonly sequelize: Sequelize,

    @InjectModel(TradingRecordLog)
    private readonly tradingRecordLogRepository: typeof TradingRecordLog,

    @InjectModel(CollectionTradingData)
    private readonly collectionTradingDataRepository: typeof CollectionTradingData,

    private readonly cacheService: CacheService,
  ) { }

  @Cron('0 */10 * * * *')
  async handleCron() {
    this.logger.debug(
      `CollectionTradingDataService at ${new Date().getTime() / 1000}`,
    );
    inBackground(this.logger, '_recordCollectionTradingData', this._recordCollectionTradingData());
  }

  // 1 min refresh for high-frequency data. Every refresh runs under a job
  // lock (T9): REFRESH MATERIALIZED VIEW takes an ACCESS EXCLUSIVE lock, and
  // a slow one must not be started again on top of itself, here or in
  // another replica.
  @Cron('0 */1 * * * *')
  async handleCronOneHour() {
    await runExclusive(
      this.cacheService,
      'collection-trading-data:refresh-one-hour',
      300,
      async (run) => {
        await this._refreshMaterializedView([TimeRange.ONE_HOUR], run);
        run.check();
        await this.collectionService.getTradingBoard({
          timeRange: TimeRange.ONE_HOUR,
          limit: 30,
          page: 1,
        });
      },
      this.logger,
    );
  }

  // 10 min refresh for daily trends
  @Cron('0 */10 * * * *')
  async handleCronDaily() {
    await runExclusive(
      this.cacheService,
      'collection-trading-data:refresh-one-day',
      900,
      (run) => this._refreshMaterializedView([TimeRange.ONE_DAY], run),
      this.logger,
    );
  }

  // 1 hour refresh for weekly and monthly trends
  @Cron('0 0 */1 * * *')
  async handleCronWeeklyMonthly() {
    await runExclusive(
      this.cacheService,
      'collection-trading-data:refresh-week-month',
      1800,
      (run) =>
        this._refreshMaterializedView([TimeRange.ONE_WEEK, TimeRange.ONE_MONTH], run),
      this.logger,
    );
  }

  /** Refreshes the views one after another; stops when the job lock was lost. */
  async _refreshMaterializedView(views: TimeRange[], run?: ExclusiveRun) {
    // The views have no unique index, so they cannot be refreshed CONCURRENTLY.
    for (const range of views) {
      run?.check();
      const view = TRADING_BOARD_TABLE[range];
      this.logger.debug(`refresh materialized view ${view}`);
      try {
        await this.sequelize.query(`REFRESH MATERIALIZED VIEW ${TRADING_BOARD_TABLE[range]}`, {
          type: QueryTypes.RAW,
        });
        // Stagger refreshes to avoid IO spikes
        await Bluebird.delay(5000);
      } catch (error) {
        this.logger.error(`Failed to refresh view ${view}: ${error.message}`);
      }
    }
  }

  /**
   * One row per collection for the last full hour, written together with its
   * `trading_record_log` row in one transaction (a failure between the two used
   * to leave the rows without the log, and the next run wrote the hour again),
   * never by two runs at once (review 2, tasks/*).
   */
  async _recordCollectionTradingData() {
    await runExclusive(
      this.cacheService,
      'collection-trading-data:record',
      600,
      (run) => this.recordLastHour(run),
      this.logger,
    );
  }

  @logRunDuration(new Logger(CollectionTradingDataService.name))
  private async recordLastHour(run?: ExclusiveRun) {
    try {
      // 現在的小時
      // yyyy-MM-dd HH:mm:ss
      // 然後把 mm, ss 都設為 0
      const now = new Date();
      const currentHour = now.getHours();
      const startTime = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        currentHour - 1,
        0,
        0,
      );
      const endTime = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        currentHour,
        0,
        0,
      );

      const formattedDateStartTime = startTime
        .toISOString()
        .replace('T', ' ')
        .replace('Z', ' +00:00');
      const formattedDateEndTime = endTime
        .toISOString()
        .replace('T', ' ')
        .replace('Z', ' +00:00');

      // 查詢這個小時的所有交易
      const isLogged = await this.tradingRecordLogRepository.findOne({
        where: {
          time: formattedDateStartTime,
        },
      });

      if (isLogged) {
        return;
      }

      const tradingData = await this.sequelize.query(
        `
      SELECT
          sum(soh.usd_price) AS volume,
          count(*) AS count,
          encode(soh.contract_address, 'escape') AS contract_address,
          soh.chain_id
      FROM 
          seaport_order_history soh
      JOIN 
          blockchain ON blockchain.chain_id = soh.chain_id
      WHERE 
          soh.created_at >= date_trunc('day', CURRENT_DATE - INTERVAL '30 days')
          AND soh.category = 'sale'::asset_event_history_category
          AND soh.currency_symbol::text <> ''
          AND soh.start_time >= :startTime
          -- half-open [start, end): a sale at HH:00:00 belongs to one hour only
          AND soh.start_time < :endTime
      GROUP BY 
          soh.contract_address,
          soh.chain_id;
      `,
        {
          type: QueryTypes.SELECT,
          replacements: {
            startTime: formattedDateStartTime,
            endTime: formattedDateEndTime,
          },
        },
      );

      // THE collection floor (core/dao/floor-price.ts: active, unexpired,
      // not shape-failing, paid in the native currency / its wrapped token
      // only; product owner 2026-12-08), per collection of the configured chain
      const floorPriceData = await this.sequelize.query(COLLECTIONS_FLOOR_SQL, {
        type: QueryTypes.SELECT,
        replacements: floorReplacements(),
      });

      if (!tradingData.length && !floorPriceData.length) {
        return;
      }

      // 整合數據
      const resultMap = new Map();

      // 遍歷交易數據，將其放入 resultMap 中
      tradingData.forEach((data: any) => {
        const key = `${data.contract_address}-${data.chain_id}`;
        resultMap.set(key, {
          contractAddress: data.contract_address,
          chainId: +data.chain_id,
          tradingVolume: +data.volume || 0, // 如果 volume 是 null，則設為 0
          tradingCount: +data.count || 0, // 如果 count 是 null，則設為 0
          floorPrice: 0, // 預設為 0，稍後會根據 floorPriceData 設置
          time: formattedDateStartTime,
        });
      });

      // 遍歷 floorPriceData，將其與交易數據合併
      floorPriceData.forEach((data: any) => {
        const key = `${data.contract_address}-${data.chain_id}`;
        if (resultMap.has(key)) {
          // 如果已經存在該 contract_address 和 chain_id 的交易數據，則更新 floorPrice
          const existingData = resultMap.get(key);
          existingData.floorPrice = +data.floor_price || 0; // 如果 floor_price 是 null，則設為 0
        } else {
          // 如果該 contract_address 和 chain_id 不存在於交易數據中，則新建一個項目
          resultMap.set(key, {
            contractAddress: data.contract_address,
            chainId: +data.chain_id,
            tradingVolume: 0, // 沒有交易數據，設為 0
            tradingCount: 0, // 沒有交易數據，設為 0
            floorPrice: +data.floor_price || 0, // 如果 floor_price 是 null，則設為 0
            time: formattedDateStartTime,
          });
        }
      });

      // 將結果轉換為陣列格式
      const record = Array.from(resultMap.values());

      // const record = await tradingData.map(async (data: any) => ({
      //   contractAddress: data.contract_address,
      //   chainId: +data.chain_id,
      //   tradingVolume: +data.volume,
      //   tradingCount: +data.count,
      //   floorPrice: (
      //     await this.collectionService.getCollectionBestListingFromCache(
      //       data.contract_address,
      //       data.chain_id,
      //     )
      //   )?.perPrice,
      //   time: formattedDateStartTime,
      // }));

      // not written by a run whose job lock was lost (another replica may
      // be writing the same hour)
      run?.check();
      // collection_trading_data and its trading_record_log row: both or neither
      await this.sequelize.transaction(async (transaction) => {
        await this.collectionTradingDataRepository.bulkCreate(record, {
          transaction,
        });
        await this.tradingRecordLogRepository.create(
          { time: formattedDateStartTime },
          { transaction },
        );
      });
    } catch (error) {
      this.logger.error(
        `recording trading data failed (retried next run): ${error?.message}`,
      );
    }
  }
}
