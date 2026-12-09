import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { OrderService } from '@/api/v3/order/order.service';
import { QueryTypes, Sequelize } from 'sequelize';
import { AssetExtra, SeaportOrder, SeaportOrderAsset } from '@/model/entities';
import { InjectModel } from '@nestjs/sequelize';
import { InjectConnection } from '@nestjs/sequelize';
import { logRunDuration } from '@/common/decorator/log-run-duration.decorator';
import { UpdateAssetOrderCategory } from '@/core/dao/asset-extra-dao';
import { OrderQueueService } from '@/core/bull-queue/queue/order-queue.service';
import { CacheService } from '@/common/cache/cache.service';
import { runExclusive } from '@/common/utils/run-exclusive';
import { OFFERABLE_SO_SQL } from '@/core/dao/offerable-order';
import { byteaTextSql } from '@/core/dao/castable';
import { OrderStateService } from '@/core/order-state/order-state.service';

/** Orders that started since the previous run, read per run at most. */
export const STARTED_ORDERS_BATCH = 500;
/**
 * Where a cursor without a stored position starts (seconds before now). The
 * production cursor is seeded by its migration (202612080070, from the
 * beginning); this only applies to a cursor name nobody stored yet.
 */
export const STARTED_ORDERS_FIRST_WINDOW = 3600;
/** Name of the started-orders position in `order_sync_cursor`. */
export const STARTED_ORDERS_CURSOR = 'started-orders';
/** the collection-offer token of a started order (bytea read without raising; WG, review 6) */
const STARTED_TOKEN_SQL = byteaTextSql('soa.token');
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const MAX_UUID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

export type StartedCursor = { startTime: number; orderId: string };

@Injectable()
export class OrderTasksService {
  private readonly logger = new Logger(OrderTasksService.name);

  constructor(
    @InjectModel(AssetExtra)
    private assetExtraRepository: typeof AssetExtra,

    @InjectModel(SeaportOrder)
    private seaportOrderRepository: typeof SeaportOrder,

    @InjectModel(SeaportOrderAsset)
    private seaportOrderAssetRepository: typeof SeaportOrderAsset,

    @InjectConnection()
    private sequelize: Sequelize,

    private readonly orderService: OrderService,
    private readonly orderQueueService: OrderQueueService,
    private readonly cacheService: CacheService,
    private readonly orderStateService: OrderStateService,
  ) { }

  /**
   * Row of `order_sync_cursor` this task keeps its position in (review 5,
   * V19; a test uses its own name).
   */
  startedCursorName = STARTED_ORDERS_CURSOR;

  /** Every 30 s; never on top of a run still in progress, here or in another replica. */
  @Cron('*/30 * * * * *')
  async handleCron() {
    await runExclusive(
      this.cacheService,
      'order-sync:expired-and-best',
      300,
      async (run) => {
        this.logger.debug(
          `syncExpiredOrders fired at ${new Date().getTime() / 1000}`,
        );
        await this.orderService.syncExpiredOrders();
        run.check(); // job lock lost: another replica runs the job (T9)
        await this._checkExtraOrder();
      },
      this.logger,
    );
  }

  /**
   * Safety net for `asset_extra.best_*`: every asset whose stored best
   * listing or offer is not buyable any more (not active, or past its end
   * time - which no event announces - or marked shape-failing, T17) gets
   * recomputed.
   */
  @logRunDuration(new Logger(OrderTasksService.name))
  async _checkExtraOrder() {
    // U4: "not buyable" is exactly NOT offerable (core/dao/offerable-order.ts)
    const deadSql = `(NOT ${OFFERABLE_SO_SQL})`;
    const extras = (await this.sequelize.query(
      `SELECT ae.asset_id AS "assetId"
         FROM asset_extra ae
         JOIN seaport_order so ON so.id = ae.best_listing_order_id
        WHERE ${deadSql}
        UNION
       SELECT ae.asset_id
         FROM asset_extra ae
         JOIN seaport_order so ON so.id = ae.best_offer_order_id
        WHERE ${deadSql}
        LIMIT 500`,
      { type: QueryTypes.SELECT },
    )) as { assetId: string }[];
    this.logger.debug(`_checkExtraOrder found ${extras.length} assets to update`);

    for (const extra of extras) {
      await this.orderQueueService.updateAssetBestOrder(
        extra.assetId,
        null,
        UpdateAssetOrderCategory.ListingAndOffer,
      );
    }

    await this.recomputeStartedOrders();
  }

  /**
   * W7 H5 (review 4): an order counts as offerable only once its start time
   * has come (core/dao/offerable-order.ts; orchestrator default, NOT yet
   * confirmed by the product owner), and nothing announces that moment. The
   * stored best values (asset best listing / offer, a collection's best
   * collection offer) computed before it left the order out; every run
   * recomputes those of the offerable orders whose start time has come,
   * after the stored position.
   *
   * Review 5, V19: the position is stored in the database
   * (`order_sync_cursor`, the last (start_time, order id) handled), not in
   * process memory, so neither a restart after any downtime, nor another
   * replica taking over, nor a batch boundary (ties of start_time included)
   * skips an order. Bounded: STARTED_ORDERS_BATCH orders per run, in
   * (start_time, id) order; the rest is taken by the next run. Throws on
   * failure; the position is then not advanced and the next run retries.
   *
   * Review 6, X9: only the database clock bounds a run (see below); `asOf`
   * (seconds) can only lower that bound and is for tests.
   */
  async recomputeStartedOrders(asOf?: number) {
    const stored = await this.readStartedCursor();
    // Review 6, X9: the upper bound ("started up to") is the database clock,
    // read in the same statement as the offerable filter (`start_time <=
    // now()`). As found it was Node's Date.now(): with the API host's clock
    // ahead of Postgres, an order starting in between was not offerable yet
    // but the stored position moved past it, so it was never ranked. now()
    // is one value per statement, so the filter and the bound cannot
    // disagree; start_time is whole seconds, so `<= now()` and `<=
    // FLOOR(now())` select the same orders.
    const rows = (await this.sequelize.query(
      `WITH bound AS (
              SELECT LEAST(FLOOR(EXTRACT(EPOCH FROM now()))::bigint,
                           COALESCE(CAST(:asOf AS bigint), FLOOR(EXTRACT(EPOCH FROM now()))::bigint)) AS t
            ),
            since AS (
              SELECT COALESCE(CAST(:sinceTime AS bigint), (SELECT t FROM bound) - CAST(:firstWindow AS bigint)) AS t,
                     CAST(:sinceId AS uuid) AS id
            ),
            started AS (
              SELECT so.id, so.start_time, so.offer_type, so.chain_id
                FROM seaport_order so, since, bound
               WHERE ${OFFERABLE_SO_SQL}
                 AND (so.start_time, so.id) > (since.t, since.id)
                 AND so.start_time <= bound.t
               ORDER BY so.start_time ASC, so.id ASC
               LIMIT :batch
            )
       SELECT bound.t AS "bound",
              since.t AS "sinceTime",
              so.start_time AS "startTime",
              so.id AS "orderId",
              soa.asset_id AS "assetId",
              (so.offer_type = 'Collection' AND soa.item_type IN (4, 5)) AS "collectionOffer",
              ${STARTED_TOKEN_SQL} AS token,
              so.chain_id AS "chainId"
         FROM bound
        CROSS JOIN since
         LEFT JOIN started so ON true
         LEFT JOIN seaport_order_asset soa
           ON soa.seaport_order_id = so.id AND soa.item_type >= 2
        ORDER BY so.start_time ASC NULLS FIRST, so.id ASC`,
      {
        replacements: {
          asOf: asOf ?? null,
          sinceTime: stored?.startTime ?? null,
          sinceId: stored?.orderId ?? ZERO_UUID,
          firstWindow: STARTED_ORDERS_FIRST_WINDOW,
          batch: STARTED_ORDERS_BATCH,
        },
        type: QueryTypes.SELECT,
      },
    )) as {
      bound: string | number;
      sinceTime: string | number;
      startTime: string | number | null;
      orderId: string | null;
      assetId: string | null;
      collectionOffer: boolean | null;
      token: string | null;
      chainId: number | null;
    }[];
    if (rows.length === 0) {
      // not possible with Postgres (bound CROSS JOIN since is one row); the
      // position is not moved without a bound
      return { assets: [], collections: [], since: undefined, next: undefined, bound: undefined };
    }
    const bound = Number(rows[0].bound);
    const since: StartedCursor = {
      startTime: Number(rows[0].sinceTime),
      orderId: stored?.orderId ?? ZERO_UUID,
    };

    const orders = new Set<string>();
    const assets = new Set<string>();
    const collections = new Map<string, { token: string; chainId: number }>();
    const started = rows.filter((row) => row.orderId);
    for (const row of started) {
      orders.add(row.orderId);
      if (row.collectionOffer && row.token) {
        const token = `${row.token}`.toLowerCase();
        collections.set(`${row.chainId}:${token}`, { token, chainId: Number(row.chainId) });
      } else if (row.assetId) {
        assets.add(row.assetId);
      }
    }
    for (const assetId of assets) {
      await this.orderQueueService.updateAssetBestOrder(
        assetId,
        null,
        UpdateAssetOrderCategory.ListingAndOffer,
      );
    }
    for (const { token, chainId } of collections.values()) {
      await this.orderStateService.refreshBestCollectionOffer(token, chainId);
    }

    // a full batch: continue strictly after its last order; otherwise every
    // offerable order started up to the database's bound is handled
    const last = started[started.length - 1];
    const next: StartedCursor =
      orders.size >= STARTED_ORDERS_BATCH && last
        ? { startTime: Number(last.startTime), orderId: last.orderId }
        : { startTime: bound, orderId: MAX_UUID };
    if (next.startTime > since.startTime || (next.startTime === since.startTime && next.orderId > since.orderId)) {
      await this.writeStartedCursor(next);
    }
    if (started.length > 0) {
      this.logger.debug(
        `recomputeStartedOrders: ${assets.size} asset(s), ${collections.size} collection(s) for ${orders.size} order(s) started after (${since.startTime}, ${since.orderId}) up to (${next.startTime}, ${next.orderId})`,
      );
    }
    return { assets: [...assets], collections: [...collections.values()], since, next, bound };
  }

  /**
   * The stored position, or undefined: the query then starts
   * STARTED_ORDERS_FIRST_WINDOW before the database's now.
   */
  private async readStartedCursor(): Promise<StartedCursor | undefined> {
    const [row] = (await this.sequelize.query(
      `SELECT start_time AS "startTime", order_id AS "orderId"
         FROM order_sync_cursor WHERE name = :name`,
      { replacements: { name: this.startedCursorName }, type: QueryTypes.SELECT },
    )) as { startTime: string | number; orderId: string }[];
    return row ? { startTime: Number(row.startTime), orderId: row.orderId } : undefined;
  }

  /** Never moves the stored position back (two runs racing keep the later one). */
  private async writeStartedCursor(next: StartedCursor) {
    await this.sequelize.query(
      `INSERT INTO order_sync_cursor (name, start_time, order_id, updated_at)
       VALUES (:name, :startTime, CAST(:orderId AS uuid), now())
       ON CONFLICT (name) DO UPDATE
          SET start_time = EXCLUDED.start_time, order_id = EXCLUDED.order_id, updated_at = now()
        WHERE (order_sync_cursor.start_time, order_sync_cursor.order_id)
            < (EXCLUDED.start_time, EXCLUDED.order_id)`,
      { replacements: { name: this.startedCursorName, ...next } },
    );
  }
}
