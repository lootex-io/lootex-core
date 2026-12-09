import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { Op, QueryTypes } from 'sequelize';
import {
  Blockchain,
  Currency,
  SeaportOrder,
  SeaportOrderAsset,
} from '@/model/entities';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { OrderStateService } from '@/core/order-state/order-state.service';
import { OrderState } from '@/core/order-state/order-state';
import { StartupJob, StartupJobRunner } from '@/core/startup-jobs/startup-job-runner';
import { CacheService } from '@/common/cache/cache.service';
import { runExclusive } from '@/common/utils/run-exclusive';
import { env } from '@/configuration/env';
import { isImportableNftContract } from '@/common/utils/nft-whitelist';
import { redactUrls } from '@/common/utils/poller-retry';
import { ShapeContext, ShapeOrder, ShapeRule, checkOrderShape } from './order-shape';
import { hasSignedPositions, signedItems } from './signed-items';
import { HashCheckReport, RepairReport, SignedOrderRepair } from './signed-order-repair';

type StoredOrder = Pick<
  SeaportOrder,
  | 'offerer'
  | 'zone'
  | 'zoneHash'
  | 'conduitKey'
  | 'orderType'
  | 'startTime'
  | 'endTime'
  | 'totalOriginalConsiderationItems'
  | 'category'
  | 'counter'
  | 'salt'
> & {
  SeaportOrderAssets: Pick<
    SeaportOrderAsset,
    | 'side'
    | 'itemType'
    | 'token'
    | 'identifierOrCriteria'
    | 'startAmount'
    | 'endAmount'
    | 'recipient'
    | 'itemIndex'
  >[];
};

/**
 * A stored order as the validator reads it, its items in the order the maker
 * signed them (`signedItems`: by `item_index`).
 */
export const shapeOrderFromRow = (order: StoredOrder): ShapeOrder => ({
  offerer: order.offerer,
  zone: order.zone,
  zoneHash: order.zoneHash,
  conduitKey: order.conduitKey,
  orderType: order.orderType,
  startTime: String(order.startTime),
  endTime: String(order.endTime),
  offer: signedItems(order.SeaportOrderAssets ?? [], 0),
  consideration: signedItems(order.SeaportOrderAssets ?? [], 1),
  totalOriginalConsiderationItems: order.totalOriginalConsiderationItems,
  // T8 (review 3, W5-H3): a stored counter / salt is checked like a new one's
  counter: order.counter,
  salt: order.salt,
});

/**
 * Stored before the shape check existed: an item of the order had no signed
 * position (`item_index`, written by `OrderService.createOrder` since the
 * validator went live with migration 202612070004). Review 6 (X7): the
 * start-up repair (signed-order-repair.ts) writes the signed position of
 * those rows from the order hash and logs the order in
 * `order_signed_item_repair` — that log is the marker afterwards
 * (`repairedLegacy`, read by the sweep). Mechanical, per row, and
 * independent of clocks and configuration.
 */
export const isLegacyRow = (order: StoredOrder, repairedLegacy = false): boolean =>
  repairedLegacy || !hasSignedPositions(order.SeaportOrderAssets ?? []);

export type StoredOrderProblem = { rule: ShapeRule | 'category' | 'signed-order'; reason: string };

/**
 * Why a stored order is not acceptable any more, or null when it is. A legacy
 * row is checked only by the rules that protect the fulfiller
 * (`checkOrderShape(.., { legacy: true })`: not LEGACY_EXEMPT_RULES, e.g. how
 * amounts were rounded or items ordered).
 */
export const storedOrderProblem = (
  order: StoredOrder,
  ctx: ShapeContext,
  repairedLegacy = false,
): StoredOrderProblem | null => {
  const result = checkOrderShape(shapeOrderFromRow(order), ctx, {
    legacy: isLegacyRow(order, repairedLegacy),
  });
  if (result.ok === false) {
    const failed = result as { reason: string; rule: ShapeRule };
    return { rule: failed.rule, reason: failed.reason };
  }
  // X7 (review 6): items without a signed position are items the start-up
  // repair could not put in the signed order (no order of them hashes to the
  // stored hash): the order can not be filled as stored
  if (!hasSignedPositions(order.SeaportOrderAssets ?? [])) {
    return {
      rule: 'signed-order',
      reason: 'an item has no signed position (item_index): no item order hashes to the stored order hash',
    };
  }
  const kind = (result as { shape: { kind: string } }).shape.kind;
  const category = kind === 'listing' ? 'listing' : 'offer';
  if (`${order.category}` !== category) {
    return { rule: 'category', reason: `shape ${kind} stored as ${order.category}` };
  }
  return null;
};

export type SweepMode = 'dry-run' | 'enforce';

export interface SweepFailure {
  id: string;
  hash: string;
  rule: StoredOrderProblem['rule'];
  reason: string;
  legacy: boolean;
}

export interface SweepReport {
  mode: SweepMode;
  /** open orders looked at */
  open: number;
  /** those that fail the check */
  failing: SweepFailure[];
  /** moved to `invalidated` (enforce only, and not aborted) */
  invalidated: string[];
  /** orders whose shape_failing mark this run changed (T17, every mode; not set when aborted) */
  marked?: string[];
  /** why nothing at all was changed (no mark, no state), in any mode */
  aborted?: string;
}

/** Orders listed in the log, at most. */
const SAMPLE = 20;

/**
 * The start-up check of stored open orders against the shape validator
 * (statechart T13; decisions.md "Orders stored before the shape check").
 * SAFE BY DEFAULT (review 2, S7):
 *   - ORDER_SHAPE_SWEEP=dry-run (default): counts and logs what it would
 *     invalidate (count, share, a sample of order hashes and the failing
 *     rule); changes no order's state.
 *   - compute, decide, act (review 4, U3 / B9). An abort condition — in
 *     EVERY mode — changes nothing at all (no shape_failing mark, no state)
 *     and logs an error:
 *       * the supported-currency list of the chain is empty (every order
 *         would fail "one-currency": a configuration problem, not bad orders);
 *       * more than ORDER_SHAPE_SWEEP_MAX_SHARE (default 0.05) of the open
 *         orders fail the check.
 *   - otherwise, in every mode (T17, review 3), the failing open orders are
 *     marked `shape_failing` and so left out of every ranking and "fillable"
 *     read (core/dao/offerable-order.ts); orders that pass are unmarked.
 *   - ORDER_SHAPE_SWEEP=enforce: also invalidates them through
 *     OrderStateService.
 * Rows stored before the validator (`isLegacyRow`: recovered by the start-up
 * repair, order_signed_item_repair) are checked only by the
 * fulfiller-protecting rules; an order whose items still have no signed
 * position fails (rule `signed-order`, review 6 X7). Fee amounts / recipients are never re-checked on
 * stored orders (the fee configuration may have changed since). Idempotent.
 */
/** review 7 Y5: the repair's job lock (renewed every third while it runs) */
const REPAIR_LOCK_TTL_SECONDS = 60;
/** a repair still running after this long is told to stop (resumed at the next start) */
const REPAIR_MAX_RUN_MS = 60 * 60 * 1000;

/** the start-up jobs of this service (names in `startup_job`) */
export const STARTUP_JOBS = {
  repair: 'signed-item-order-repair',
  hashCheck: 'signed-order-hash-check',
  shapeSweep: 'shape-sweep',
  collectionOfferTargets: 'collection-offer-targets',
  quarantinedOrders: 'quarantined-orders',
  counterCheck: 'counter-check',
} as const;

@Injectable()
export class OrderShapeSweepService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OrderShapeSweepService.name);
  batch = 500;
  private runner?: StartupJobRunner;

  constructor(
    @InjectModel(SeaportOrder)
    private readonly seaportOrderRepository: typeof SeaportOrder,
    @InjectModel(Currency)
    private readonly currencyRepository: typeof Currency,
    private readonly orderStateService: OrderStateService,
    // review 7 Y5: the job lock of the repair step across replicas (none in
    // unit / DB tests: this process's locks)
    @Optional() private readonly cacheService?: CacheService,
  ) {}

  /**
   * Review 8, Z5 (class rule A4; model specs/SignedOrderRepair.tla
   * "retryOnTimer" / "retryDeferred"): the start-up steps are jobs
   * (core/startup-jobs/startup-job-runner.ts). Each retries every 30 s until
   * a run of it that started after this process's start has completed, here
   * or on another replica - a held lock (a replica that crashed mid-step
   * leaves it for its TTL), a Redis error on taking it, a failure or a
   * deferred order no longer wait for the next start. The hash check and the
   * shape sweep run after the repair (rows it has not reached have no
   * item_index); the other steps do not wait for it. Status: the log marker
   * STARTUP_JOB and table startup_job (GET api/v3/operator/startup-jobs).
   */
  startupJobs(): StartupJob[] {
    return [
      {
        name: STARTUP_JOBS.repair,
        lockName: 'signed-item-order-repair',
        lockTtlSeconds: REPAIR_LOCK_TTL_SECONDS,
        maxRunMs: REPAIR_MAX_RUN_MS,
        run: async ({ run, firstRunHere }) => {
          const report = await this.runRepair({ check: run.check, skipAlerted: !firstRunHere });
          return {
            // review 8 Z5: a deferred order is retried by this job
            complete: report.retryLater === 0,
            progress: {
              looked: report.looked,
              matched: report.matched,
              unrecoverable: report.problems.length,
              deferred: report.deferred,
              retryLater: report.retryLater,
              alerted: report.alerted,
              refreshed: report.refreshed,
              invalidated: report.invalidated.length,
              ...(report.aborted ? { aborted: 'share limit' } : {}),
            },
          };
        },
      },
      {
        name: STARTUP_JOBS.hashCheck,
        after: [STARTUP_JOBS.repair],
        run: async () => {
          const report = await this.checkSignedOrderHashes();
          return {
            progress: {
              open: report.open,
              failing: report.failing.length,
              invalidated: report.invalidated.length,
              ...(report.aborted ? { aborted: 'share limit' } : {}),
            },
          };
        },
      },
      {
        name: STARTUP_JOBS.shapeSweep,
        after: [STARTUP_JOBS.repair, STARTUP_JOBS.hashCheck],
        run: async () => {
          const report = await this.sweep();
          return {
            progress: {
              open: report.open,
              failing: report.failing.length,
              invalidated: report.invalidated.length,
              ...(report.aborted ? { aborted: report.aborted.slice(0, 120) } : {}),
            },
          };
        },
      },
      {
        name: STARTUP_JOBS.collectionOfferTargets,
        run: async () => {
          const report = await this.invalidateCollectionOffersWithoutNftTarget();
          // a target the chain could not be asked about: asked again by the job
          return {
            complete: report.unknown.length === 0,
            progress: { checked: report.checked, invalidated: report.invalidated.length, undecided: report.unknown.length },
          };
        },
      },
      {
        // review 5 (orchestrator default, NOT yet confirmed by the product
        // owner): quarantined impossible counter / salt -> invalidated
        name: STARTUP_JOBS.quarantinedOrders,
        run: async () => {
          await this.orderStateService.invalidateQuarantinedOrders();
        },
      },
      {
        // review 5 V1: open orders whose counter is above their maker's
        name: STARTUP_JOBS.counterCheck,
        run: async () => {
          await this.orderStateService.invalidateCounterAhead(ActiveChainConfig.id);
        },
      },
    ];
  }

  onApplicationBootstrap() {
    this.runner = new StartupJobRunner({
      sequelize: this.seaportOrderRepository.sequelize,
      locks: this.cacheService,
      logger: this.logger,
      jobs: this.startupJobs(),
    });
    this.runner.start();
  }

  onModuleDestroy() {
    this.runner?.stop();
  }

  /**
   * Decision (5), product owner 2026-12-08: collection offers stored before
   * S18 (second review) whose target is not an NFT collection this
   * marketplace can import are invalidated, once, through OrderStateService
   * (statechart transition to `invalidated`, the one the enforce sweep uses;
   * the history label follows the state change). A target is kept when it is
   * importable (NFT whitelist, when one is configured) and either a known
   * collection or a contract that declares the offer's standard through
   * ERC-165 on the configured chain — the check POST orders makes
   * (OrderService.assertCollectionOfferTarget). A contract the chain can not
   * be asked about right now is kept and checked at the next start.
   * Idempotent: only open offers are looked at, and new ones can not be
   * stored with such a target. Runs at every start, independent of
   * ORDER_SHAPE_SWEEP.
   */
  async invalidateCollectionOffersWithoutNftTarget(
    options: { orderIds?: string[] } = {},
  ): Promise<{ checked: number; invalidated: string[]; unknown: string[] }> {
    const offers = await this.seaportOrderRepository.findAll({
      attributes: ['id', 'hash'],
      where: {
        status: [OrderState.ACTIVE, OrderState.UNFUNDED],
        chainId: ActiveChainConfig.id,
        category: 'offer',
        ...(options.orderIds ? { id: { [Op.in]: options.orderIds } } : {}),
      },
      include: [
        {
          model: SeaportOrderAsset,
          as: 'SeaportOrderAssets',
          attributes: ['itemType', 'token'],
          where: { itemType: [4, 5] },
        },
      ],
    });
    const verdicts = new Map<string, 'ok' | 'bad' | 'unknown'>();
    const verdictOf = async (token: string, itemType: number) => {
      const key = `${token.toLowerCase()}:${itemType}`;
      if (!verdicts.has(key)) {
        verdicts.set(key, await this.collectionOfferTarget(token.toLowerCase(), itemType));
      }
      return verdicts.get(key);
    };
    const bad: { id: string; hash: string; token: string }[] = [];
    const unknown: string[] = [];
    for (const offer of offers) {
      for (const item of offer.SeaportOrderAssets ?? []) {
        const verdict = await verdictOf(`${item.token}`, Number(item.itemType));
        if (verdict === 'bad') {
          bad.push({ id: offer.id, hash: offer.hash, token: `${item.token}`.toLowerCase() });
          break;
        }
        if (verdict === 'unknown') unknown.push(offer.id);
      }
    }
    const invalidated: string[] = [];
    for (let i = 0; i < bad.length; i += this.batch) {
      const changed = await this.orderStateService.transition(
        bad.slice(i, i + this.batch).map((b) => b.id),
        OrderState.INVALIDATED,
      );
      invalidated.push(...changed.map((c) => c.id));
    }
    for (const b of bad.filter((b) => invalidated.includes(b.id))) {
      this.logger.warn(
        `collection offer ${b.hash} invalidated: ${b.token} is not an NFT collection this marketplace imports (decision 5, 2026-12-08)`,
      );
    }
    this.logger.log(
      `collection offer targets: ${offers.length} open collection offer(s) checked, ${invalidated.length} invalidated, ${unknown.length} not decidable now (chain not answering)`,
    );
    return { checked: offers.length, invalidated, unknown };
  }

  /** the S18 rule for a stored collection offer's target */
  private async collectionOfferTarget(
    token: string,
    itemType: number,
  ): Promise<'ok' | 'bad' | 'unknown'> {
    if (!isImportableNftContract(token)) return 'bad';
    const [known] = (await this.seaportOrderRepository.sequelize.query(
      `SELECT 1 AS known FROM collections
        WHERE contract_address = :token AND chain_id = :chainId LIMIT 1`,
      {
        replacements: { token, chainId: ActiveChainConfig.id },
        type: QueryTypes.SELECT,
      },
    )) as { known: number }[];
    if (known) return 'ok';
    try {
      const standard = await this.orderStateService.getNftStandardOnChain(
        ActiveChainConfig.id,
        token,
      );
      return standard === (itemType === 4 ? 'ERC721' : 'ERC1155') ? 'ok' : 'bad';
    } catch (error) {
      this.logger.warn(
        `collection offer target ${token}: chain not asked (${redactUrls(`${(error as Error)?.message ?? error}`)}); kept until the next start`,
      );
      return 'unknown';
    }
  }

  private signedOrderRepair() {
    return new SignedOrderRepair({
      sequelize: this.seaportOrderRepository.sequelize,
      invalidate: async (ids) =>
        (await this.orderStateService.transitionEach(ids, OrderState.INVALIDATED)).changed.map((c) => c.id),
      // review 8 Z9: the best-order pointers of every repaired order
      refreshDerived: (ids) => this.orderStateService.refreshDerived(ids),
      log: (level, message) => this.logger[level](message),
    });
  }

  /**
   * Review 6, X7 (signed-order-repair.ts step 1): recovers the signed item
   * order of every order stored without `item_index` from its order hash and
   * writes it; an order for which no item order matches is reported and,
   * when open, invalidated (share limit ORDER_SHAPE_SWEEP_MAX_SHARE). Runs in
   * every mode. Idempotent: an order is looked at once
   * (`order_signed_item_repair`).
   */
  async repairSignedItemOrder(
    options: { maxShare?: number; orderIds?: string[]; invalidateUnrecoverable?: boolean } = {},
  ): Promise<RepairReport> {
    // review 7 Y5: one replica at a time (the log's ON CONFLICT DO NOTHING
    // keeps two overlapping runs harmless when the lock expires anyway);
    // the other replica skips the step - the log drives the next start
    // (at start-up the job runner takes this lock: startupJobs())
    let report: RepairReport | undefined;
    const ran = await runExclusive(
      this.cacheService,
      'signed-item-order-repair',
      REPAIR_LOCK_TTL_SECONDS,
      async (run) => {
        report = await this.runRepair({ ...options, check: run.check });
      },
      this.logger,
      { maxRunMs: REPAIR_MAX_RUN_MS },
    );
    if (!ran || !report) {
      this.logger.log('signed item order repair: job lock held or not taken (see the job lock line); not run here');
      return {
        looked: 0,
        matched: 0,
        reordered: 0,
        problems: [],
        deferred: 0,
        alerted: 0,
        retryLater: 0,
        refreshed: 0,
        candidates: 0,
        invalidated: [],
        skipped: true,
      };
    }
    return report;
  }

  /** the repair itself, under a lock the caller holds */
  private runRepair(options: {
    maxShare?: number;
    orderIds?: string[];
    invalidateUnrecoverable?: boolean;
    check?: () => void;
    skipAlerted?: boolean;
  }): Promise<RepairReport> {
    return this.signedOrderRepair().repair({
      maxShare: options.maxShare ?? env.orderShapeSweepMaxShare(),
      orderIds: options.orderIds,
      invalidateUnrecoverable: options.invalidateUnrecoverable,
      check: options.check,
      skipAlerted: options.skipAlerted,
    });
  }

  /**
   * Review 6, X7 (signed-order-repair.ts step 2): every open order's
   * parameters, as stored, must hash to its stored order hash. Dry-run
   * (ORDER_SHAPE_SWEEP default) reports; enforce also invalidates (share
   * limit ORDER_SHAPE_SWEEP_MAX_SHARE).
   */
  async checkSignedOrderHashes(
    options: { mode?: SweepMode; maxShare?: number; orderIds?: string[]; limit?: number } = {},
  ): Promise<HashCheckReport> {
    return this.signedOrderRepair().check({
      mode: options.mode ?? env.orderShapeSweepMode(),
      maxShare: options.maxShare ?? env.orderShapeSweepMaxShare(),
      orderIds: options.orderIds,
      limit: options.limit,
    });
  }

  /** the orders among `ids` the repair recovered (stored before the shape check) */
  private async repairedLegacy(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = (await this.seaportOrderRepository.sequelize.query(
      `SELECT order_id FROM order_signed_item_repair WHERE order_id IN (:ids)`,
      { replacements: { ids }, type: QueryTypes.SELECT },
    )) as { order_id: string }[];
    return new Set(rows.map((r) => r.order_id));
  }

  async context(): Promise<ShapeContext> {
    const currencies = await this.currencyRepository.findAll({
      attributes: ['address'],
      include: {
        model: Blockchain,
        attributes: [],
        where: { chain_id: ActiveChainConfig.id },
      },
    });
    return {
      now: Date.now() / 1000,
      currencies: currencies.map((c) => c.address.toLowerCase()),
      // the expiry sweep labels expired orders; a start time in the future
      // can not occur in a stored order created through the API, and a
      // stored one is checked like the rest
      allowExpired: true,
    };
  }

  /**
   * `options` default to the configuration (ORDER_SHAPE_SWEEP,
   * ORDER_SHAPE_SWEEP_MAX_SHARE); `orderIds` limits the check to those
   * orders (tests, an operator re-checking a few orders).
   */
  async sweep(
    options: { mode?: SweepMode; maxShare?: number; orderIds?: string[] } = {},
  ): Promise<SweepReport> {
    const mode = options.mode ?? env.orderShapeSweepMode();
    const maxShare = options.maxShare ?? env.orderShapeSweepMaxShare();
    const report: SweepReport = { mode, open: 0, failing: [], invalidated: [] };

    const ctx = await this.context();
    if (!ctx.currencies || ctx.currencies.length === 0) {
      report.aborted = `no supported currency is configured for chain ${ActiveChainConfig.id}: every order would fail; nothing checked or changed`;
      this.logger.error(`order shape sweep ABORTED: ${report.aborted}`);
      return report;
    }

    const checked: string[] = [];
    let after = '';
    for (;;) {
      const orders = await this.seaportOrderRepository.findAll({
        where: {
          status: [OrderState.ACTIVE, OrderState.UNFUNDED],
          chainId: ActiveChainConfig.id,
          ...(options.orderIds ? { id: { [Op.in]: options.orderIds } } : {}),
          ...(after ? { [Op.and]: [{ id: { [Op.gt]: after } }] } : {}),
        },
        include: [{ model: SeaportOrderAsset, as: 'SeaportOrderAssets' }],
        order: [['id', 'ASC']],
        limit: this.batch,
      });
      if (orders.length === 0) break;
      after = orders[orders.length - 1].id;
      report.open += orders.length;
      const repaired = await this.repairedLegacy(orders.map((o) => o.id));
      for (const order of orders) {
        checked.push(order.id);
        const problem = storedOrderProblem(order, ctx, repaired.has(order.id));
        if (problem) {
          report.failing.push({
            id: order.id,
            hash: order.hash,
            rule: problem.rule,
            reason: problem.reason,
            legacy: isLegacyRow(order, repaired.has(order.id)),
          });
        }
      }
      if (orders.length < this.batch) break;
    }

    const share = report.open === 0 ? 0 : report.failing.length / report.open;
    const byRule = report.failing.reduce<Record<string, number>>((acc, f) => {
      acc[f.rule] = (acc[f.rule] ?? 0) + 1;
      return acc;
    }, {});
    const summary =
      `${report.failing.length} of ${report.open} open order(s) fail the shape check ` +
      `(${(share * 100).toFixed(2)} %; by rule ${JSON.stringify(byRule)}; ` +
      `legacy rows ${report.failing.filter((f) => f.legacy).length})`;
    const sample = report.failing
      .slice(0, SAMPLE)
      .map((f) => `${f.hash} [${f.rule}${f.legacy ? ', legacy' : ''}] ${f.reason}`);

    // ---- decide (review 4, U3 / B9): nothing has been written so far ------
    // A share above the threshold is a configuration problem until shown
    // otherwise (e.g. a currency removed): neither the shape_failing mark
    // (which hides orders from the book) nor an invalidation, in any mode.
    if (share > maxShare) {
      report.aborted =
        `${summary} exceeds ORDER_SHAPE_SWEEP_MAX_SHARE ${maxShare}: share too high, ` +
        `nothing marked shape_failing, nothing invalidated (${mode})`;
      this.logger.error(
        `order shape sweep ABORTED: ${report.aborted}; sample:\n  ${sample.join('\n  ')}`,
      );
      return report;
    }

    // ---- act ---------------------------------------------------------------
    // T17 (review 3): under the threshold, in every mode, a failing order is
    // marked and left out of every ranking and "fillable" read
    // (core/dao/offerable-order.ts); one that passes now is unmarked. Not a
    // change of state: whether such an order is invalidated is the mode's
    // decision below.
    report.marked = await this.orderStateService.markShapeFailing(
      checked,
      report.failing.map((f) => f.id),
    );
    const marks = `${report.marked.length} shape_failing mark(s) changed`;

    if (report.failing.length === 0) {
      this.logger.log(`order shape sweep (${mode}): ${summary}; ${marks}`);
      return report;
    }
    if (mode === 'dry-run') {
      this.logger.warn(
        `order shape sweep DRY-RUN: ${summary}; failing orders are marked shape_failing (hidden from the book, state unchanged; ${marks}); none invalidated (ORDER_SHAPE_SWEEP=enforce invalidates them); sample:\n  ${sample.join('\n  ')}`,
      );
      return report;
    }
    for (const f of report.failing.slice(0, SAMPLE)) {
      this.logger.warn(`order ${f.hash} fails the shape check (${f.rule}: ${f.reason}): invalidating it`);
    }
    const ids = report.failing.map((f) => f.id);
    for (let i = 0; i < ids.length; i += this.batch) {
      const changed = await this.orderStateService.transition(
        ids.slice(i, i + this.batch),
        OrderState.INVALIDATED,
      );
      report.invalidated.push(...changed.map((c) => c.id));
    }
    this.logger.log(
      `order shape sweep (enforce): ${summary}; ${marks}; ${report.invalidated.length} order(s) invalidated`,
    );
    return report;
  }
}
