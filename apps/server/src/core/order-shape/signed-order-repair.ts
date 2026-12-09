import { QueryTypes, Sequelize, Transaction } from 'sequelize';
import { hasSignedPositions, signedItems } from './signed-items';
import {
  HashItem,
  HashOrder,
  findSignedItemOrder,
  sameHash,
  seaportOrderHash,
} from './signed-order-hash';

/**
 * Review 6, X7 — class "signed order parameters are immutable".
 * Invariant (verification/invariants.md "Signed order hash"): for every order
 * row not in a closed state, the order parameters reconstructed from storage
 * hash (EIP-712, Seaport 1.6) to the stored order hash.
 *
 * Two start-up steps, run by OrderShapeSweepService BEFORE the shape sweep
 * (and by scripts/upgrade-test.sh through the compiled module):
 *
 *  1. `repair()` — every order with an item without `item_index` (stored
 *     before 202612070004): find the order of its items under which the
 *     stored parameters hash to the stored order hash and write it as
 *     `item_index` (signed-order-hash.ts `findSignedItemOrder`). One row per
 *     order in `order_signed_item_repair` (migration 202612080080), which is
 *     also the sweep's marker "stored before the shape check". An order for
 *     which no item order matches, or whose values can not be hashed, is
 *     reported; when open it is invalidated (an order whose signed
 *     parameters are not in storage can not be filled through this
 *     marketplace) — unless more than `maxShare` of the open orders would
 *     be, then nothing is invalidated and the error is logged (a defect of
 *     the reconstruction is likelier than that many bad rows). Runs in every
 *     ORDER_SHAPE_SWEEP mode: writing the provable item order changes nothing
 *     a maker signed.
 *     Review 7 (model: specs/SignedOrderRepair.tla):
 *       - Y2: the orders to invalidate are read from the log on every start
 *         (outcome <> 'matched' AND still open), not kept in memory: a
 *         start that stopped after the log rows and before the
 *         invalidation is finished by the next one. Until then (and for
 *         good after a share-abort) such an order is not offered
 *         (core/dao/offerable-order.ts: every item has item_index) and not
 *         served for filling (signed-items.ts `fulfilmentItems`); the same
 *         holds for every legacy order while the first-boot repair runs.
 *       - Y5: log rows are written ON CONFLICT DO NOTHING (two replicas, or
 *         a run whose job lock expired, never abort each other) and the
 *         step runs under runExclusive (OrderShapeSweepService).
 *       - Y7: the search yields to the event loop and is time-boxed per
 *         order ("deferred": no log row). Review 8 Z5: a deferral is recorded
 *         (`order_signed_item_deferral`, attempt count) and retried by the
 *         start-up job until decided; an error (STARTUP_JOB_ALERT) after
 *         DEFERRAL_ALERT_ATTEMPTS.
 *       - Review 8 Z9: every repaired order's derived best-order pointers
 *         are recomputed (`refreshDerived`, through OrderStateService),
 *         driven by the log column `derived_refreshed` (restart-safe).
 *  2. `check()` — every open order: the reconstructed hash must equal the
 *     stored one. Bounded (batches of `batch` orders, one pass, `limit`
 *     orders at most). Dry-run (ORDER_SHAPE_SWEEP default): reports count
 *     and a sample. Enforce: also invalidates the failing orders, under the
 *     same share limit.
 */

export type HashCheckMode = 'dry-run' | 'enforce';

export interface SignedOrderProblem {
  id: string;
  hash: string;
  status: string;
  outcome: 'no-match' | 'unhashable' | 'unindexed' | 'mismatch';
  detail: string;
}

export interface RepairReport {
  /** orders with an item without item_index looked at */
  looked: number;
  /** item_index written */
  matched: number;
  /** of those, the signed order was not the order the rows were read in */
  reordered: number;
  problems: SignedOrderProblem[];
  /**
   * review 7 Y7: orders whose search hit its time box: no log row (not
   * offerable meanwhile: no item_index). Review 8 Z5: each is recorded in
   * `order_signed_item_deferral` with its attempt count and retried by the
   * start-up job (core/startup-jobs) - not only at the next start
   */
  deferred: number;
  /**
   * review 8 Z5: of the deferred orders, those that reached
   * `deferralAlertAttempts` in this run (logged once at error level,
   * STARTUP_JOB_ALERT; not retried again by this process)
   */
  alerted: number;
  /** review 8 Z5: deferred orders the job must retry (deferred, not alerted) */
  retryLater: number;
  /**
   * review 8 Z9: repaired orders whose derived best-order pointers were
   * recomputed (OrderStateService.refreshDerived) in this run
   */
  refreshed: number;
  /**
   * review 7 Y2: the open orders the log says are unrecoverable, this run's
   * and every earlier one's (a start that stopped before invalidating)
   */
  candidates: number;
  invalidated: string[];
  aborted?: string;
  /** review 7 Y5: another replica held the step's job lock; nothing done */
  skipped?: boolean;
}

export interface HashCheckReport {
  mode: HashCheckMode;
  open: number;
  failing: SignedOrderProblem[];
  invalidated: string[];
  aborted?: string;
}

export interface SignedOrderRepairDeps {
  sequelize: Sequelize;
  /** moves open orders to `invalidated` through core/order-state; returns the ids changed */
  invalidate: (ids: string[]) => Promise<string[]>;
  /**
   * Review 8 Z9: recomputes the derived best-order pointers of the given
   * orders (OrderStateService.refreshDerived). Without it (scripts with no
   * server: order-hashes.cjs, e2e legacy-seed) the log's
   * `derived_refreshed` stays false and the server's next run does it.
   */
  refreshDerived?: (ids: string[]) => Promise<void>;
  log?: (level: 'log' | 'warn' | 'error', message: string) => void;
}

type OrderRow = {
  id: string;
  hash: string;
  status: string;
  offerer: string;
  zone: string;
  order_type: number;
  start_time: number;
  end_time: number;
  zone_hash: string;
  salt: string;
  conduit_key: string;
  counter: string;
};

type AssetRow = {
  id: string;
  seaport_order_id: string;
  side: number;
  item_type: number;
  token: string;
  identifier_or_criteria: string;
  start_amount: string;
  end_amount: string;
  recipient: string | null;
  item_index: number | null;
};

const OPEN = ['active', 'unfunded'];

/**
 * Review 8 Z5: a deferred order is retried by the start-up job; after this
 * many deferrals it is reported at error level (marker STARTUP_JOB_ALERT)
 * and this process stops retrying it (each later start tries it once more).
 */
export const DEFERRAL_ALERT_ATTEMPTS = 5;
/** the stable marker of the alert line (README "Start-up jobs") */
export const STARTUP_JOB_ALERT_MARKER = 'STARTUP_JOB_ALERT';

/** review 7 Y7: lets the API serve requests between two orders of a start-up step */
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const SAMPLE = 20;

// bytea columns hold the text of the value; lootex_bytea_text (202612080040)
// never raises (a NUL byte or invalid UTF-8 comes back escaped and fails the
// address / number patterns)
const ORDER_COLUMNS_SQL = `o.id, lootex_bytea_text(o.hash) AS hash, o.status::text AS status,
  lootex_bytea_text(o.offerer) AS offerer, lootex_bytea_text(o.zone) AS zone, o.order_type,
  o.start_time, o.end_time, lootex_bytea_text(o.zone_hash) AS zone_hash, lootex_bytea_text(o.salt) AS salt,
  lootex_bytea_text(o.conduit_key) AS conduit_key, o.counter`;

const hashOrder = (o: OrderRow): HashOrder => ({
  offerer: o.offerer,
  zone: o.zone,
  orderType: o.order_type,
  startTime: o.start_time,
  endTime: o.end_time,
  zoneHash: o.zone_hash,
  salt: o.salt,
  conduitKey: o.conduit_key,
  counter: o.counter,
});

const hashItem = (a: AssetRow): HashItem => ({
  itemType: a.item_type,
  token: a.token,
  identifierOrCriteria: a.identifier_or_criteria,
  startAmount: a.start_amount,
  endAmount: a.end_amount,
  recipient: a.recipient,
});

export class SignedOrderRepair {
  batch = 500;

  constructor(private readonly deps: SignedOrderRepairDeps) {}

  private log(level: 'log' | 'warn' | 'error', message: string) {
    this.deps.log?.(level, message);
  }

  private async select<T>(sql: string, replacements: Record<string, unknown>, transaction?: Transaction) {
    return (await this.deps.sequelize.query(sql, {
      replacements,
      type: QueryTypes.SELECT,
      transaction,
    })) as T[];
  }

  private async assetsOf(orderIds: string[]): Promise<Map<string, AssetRow[]>> {
    const rows = await this.select<AssetRow>(
      `SELECT a.id, a.seaport_order_id, a.side, a.item_type, lootex_bytea_text(a.token) AS token,
              lootex_bytea_text(a.identifier_or_criteria) AS identifier_or_criteria,
              lootex_bytea_text(a.start_amount) AS start_amount, lootex_bytea_text(a.end_amount) AS end_amount,
              lootex_bytea_text(a.recipient) AS recipient, a.item_index
         FROM seaport_order_asset a
        WHERE a.seaport_order_id IN (:orderIds)
        ORDER BY a.seaport_order_id, a.created_at, a.id`,
      { orderIds },
    );
    const byOrder = new Map<string, AssetRow[]>();
    for (const row of rows) {
      byOrder.set(row.seaport_order_id, [...(byOrder.get(row.seaport_order_id) ?? []), row]);
    }
    return byOrder;
  }

  private async openOrderCount(): Promise<number> {
    const [row] = await this.select<{ n: string }>(
      `SELECT count(*) AS n FROM seaport_order WHERE status::text IN (:open)`,
      { open: OPEN },
    );
    return Number(row?.n ?? 0);
  }

  /**
   * Invalidates the open orders among `problems` unless they are more than
   * `maxShare` of the open orders (then nothing; the reason is returned).
   * Only orders still open are passed to `invalidate` (core/order-state
   * moves only open ones anyway): idempotent.
   */
  private async invalidateOpen(
    what: string,
    problems: Pick<SignedOrderProblem, 'id' | 'hash' | 'status' | 'outcome' | 'detail'>[],
    maxShare: number,
  ): Promise<{ invalidated: string[]; aborted?: string }> {
    const open = problems.filter((p) => OPEN.includes(p.status)).map((p) => p.id);
    if (open.length === 0) return { invalidated: [] };
    const total = await this.openOrderCount();
    const share = total === 0 ? 1 : open.length / total;
    if (share > maxShare) {
      const aborted = `${what}: ${open.length} of ${total} open order(s) (${(share * 100).toFixed(2)} %) exceed ORDER_SHAPE_SWEEP_MAX_SHARE ${maxShare}: nothing invalidated (they are not offered: an item has no item_index)`;
      this.log('error', `${aborted}; sample: ${problems.slice(0, SAMPLE).map((p) => `${p.hash} [${p.outcome}] ${p.detail}`).join('; ')}`);
      return { invalidated: [], aborted };
    }
    const invalidated: string[] = [];
    for (let i = 0; i < open.length; i += this.batch) {
      invalidated.push(...(await this.deps.invalidate(open.slice(i, i + this.batch))));
    }
    return { invalidated };
  }

  /**
   * Review 7 Y2: the open orders the repair log marks unrecoverable - from
   * this start and from every earlier one. As found the candidates were the
   * in-memory problems of this run only, while the next start skipped every
   * order with a log row: a start that stopped between the log rows and the
   * invalidation (deploy, crash, another replica's abort) left them open for
   * good. Model: specs/SignedOrderRepair.tla "logDriven".
   */
  private async unrecoverableOpen(orderIds?: string[]): Promise<SignedOrderProblem[]> {
    const rows = await this.select<{ id: string; hash: string; status: string; outcome: string; detail: string | null }>(
      `SELECT o.id, lootex_bytea_text(o.hash) AS hash, o.status::text AS status, r.outcome, r.detail
         FROM order_signed_item_repair r
         JOIN seaport_order o ON o.id = r.order_id
        WHERE r.outcome <> 'matched'
          AND o.status::text IN (:open)
          ${orderIds ? 'AND o.id IN (:orderIds)' : ''}
        ORDER BY o.id`,
      { open: OPEN, orderIds: orderIds ?? null },
    );
    return rows.map((r) => ({
      id: r.id,
      hash: r.hash,
      status: r.status,
      outcome: r.outcome as SignedOrderProblem['outcome'],
      detail: r.detail ?? '',
    }));
  }

  /** step 1: recover and persist the signed item order of every order stored without item_index */
  async repair(options: {
    maxShare: number;
    orderIds?: string[];
    /**
     * false: only write what is provable (item_index, the log); leave every
     * status alone (e2e/helpers/legacy-seed.ts, which emulates an upgrade on
     * a running stack whose order states the pollers drive). Default true.
     */
    invalidateUnrecoverable?: boolean;
    /** throws when the step's job lock was lost (runExclusive run.check) */
    check?: () => void;
    /**
     * review 8 Z5: leave out deferred orders already alerted (the job's
     * retries within one process; the first run of a start tries them)
     */
    skipAlerted?: boolean;
    /** review 8 Z5: deferrals of one order before the alert (default DEFERRAL_ALERT_ATTEMPTS) */
    deferralAlertAttempts?: number;
  }): Promise<RepairReport> {
    const report: RepairReport = {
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
    };
    const alertAt = options.deferralAlertAttempts ?? DEFERRAL_ALERT_ATTEMPTS;
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const orders = await this.select<OrderRow>(
        `SELECT ${ORDER_COLUMNS_SQL}
           FROM seaport_order o
          WHERE o.id > :after
            ${options.orderIds ? 'AND o.id IN (:orderIds)' : ''}
            AND EXISTS (SELECT 1 FROM seaport_order_asset a
                         WHERE a.seaport_order_id = o.id AND a.item_index IS NULL)
            AND NOT EXISTS (SELECT 1 FROM order_signed_item_repair r WHERE r.order_id = o.id)
            ${options.skipAlerted ? 'AND NOT EXISTS (SELECT 1 FROM order_signed_item_deferral d WHERE d.order_id = o.id AND d.alerted_at IS NOT NULL)' : ''}
          ORDER BY o.id
          LIMIT :batch`,
        { after, batch: this.batch, orderIds: options.orderIds ?? null },
      );
      if (orders.length === 0) break;
      after = orders[orders.length - 1].id;
      const assets = await this.assetsOf(orders.map((o) => o.id));
      for (const order of orders) {
        report.looked += 1;
        const items = assets.get(order.id) ?? [];
        const offer = items.filter((a) => Number(a.side) === 0);
        const consideration = items.filter((a) => Number(a.side) === 1);
        options.check?.();
        // review 7 Y7: hashing is CPU work on the API's event loop
        await yieldToEventLoop();
        const found = await findSignedItemOrder(
          hashOrder(order),
          offer.map(hashItem),
          consideration.map(hashItem),
          order.hash,
        );
        if (found.outcome === 'deferred') {
          // not decided: no log row; not offered meanwhile (offerable-order.ts:
          // an item has no item_index). Review 8 Z5: recorded with its attempt
          // count; the start-up job retries it, and alerts after `alertAt`
          report.deferred += 1;
          const [deferral] = await this.select<{ attempts: number; alerted: boolean }>(
            `INSERT INTO order_signed_item_deferral AS d (order_id, attempts, last_reason)
             VALUES (:id, 1, :reason)
             ON CONFLICT (order_id) DO UPDATE
               SET attempts = d.attempts + 1, last_deferred_at = now(), last_reason = EXCLUDED.last_reason
             RETURNING d.attempts, d.alerted_at IS NOT NULL AS alerted`,
            { id: order.id, reason: found.reason },
          );
          const attempts = Number(deferral?.attempts ?? 1);
          if (attempts >= alertAt) {
            report.alerted += 1;
            if (!deferral?.alerted) {
              await this.deps.sequelize.query(
                `UPDATE order_signed_item_deferral SET alerted_at = now() WHERE order_id = :id AND alerted_at IS NULL`,
                { replacements: { id: order.id } },
              );
              this.log(
                'error',
                `${STARTUP_JOB_ALERT_MARKER} signed-item-order-repair order=${order.hash} id=${order.id} status=${order.status} deferred attempts=${attempts}: ` +
                  `its signed item order could not be searched within the time box ${attempts} times; it stays not offered and not served; ` +
                  `retried once at each start (SELECT * FROM order_signed_item_deferral WHERE alerted_at IS NOT NULL)`,
              );
            }
          } else {
            report.retryLater += 1;
          }
          this.log('warn', `signed item order repair: ${order.hash} (${order.status}) deferred (attempt ${attempts} of ${alertAt}): ${found.reason}`);
          continue;
        }
        await this.deps.sequelize.transaction(async (transaction) => {
          // review 8 Z5: decided - no longer deferred
          await this.deps.sequelize.query(`DELETE FROM order_signed_item_deferral WHERE order_id = :id`, {
            replacements: { id: order.id },
            transaction,
          });
          if (found.outcome === 'matched') {
            const positions = [
              ...found.offer.map((pos, index) => ({ id: offer[pos].id, index })),
              ...found.consideration.map((pos, index) => ({ id: consideration[pos].id, index })),
            ];
            const reordered =
              found.offer.some((pos, index) => pos !== index) ||
              found.consideration.some((pos, index) => pos !== index);
            // NULL first: the unique (order, side, item_index) index must not
            // see a half-written order
            await this.deps.sequelize.query(
              `UPDATE seaport_order_asset SET item_index = NULL WHERE seaport_order_id = :id`,
              { replacements: { id: order.id }, transaction },
            );
            for (const p of positions) {
              await this.deps.sequelize.query(
                `UPDATE seaport_order_asset SET item_index = :index WHERE id = :id`,
                { replacements: p, transaction },
              );
            }
            await this.deps.sequelize.query(
              `INSERT INTO order_signed_item_repair (order_id, outcome, reordered, tried, status, detail)
               VALUES (:id, 'matched', :reordered, :tried, :status, NULL)
               ON CONFLICT (order_id) DO NOTHING`,
              { replacements: { id: order.id, reordered, tried: found.tried, status: order.status }, transaction },
            );
            report.matched += 1;
            if (reordered) report.reordered += 1;
          } else {
            const detail =
              found.outcome === 'no-match'
                ? `no order of its ${offer.length} offer / ${consideration.length} consideration item(s) hashes to the stored hash (${found.tried} tried)`
                : found.reason;
            await this.deps.sequelize.query(
              `INSERT INTO order_signed_item_repair (order_id, outcome, reordered, tried, status, detail)
               VALUES (:id, :outcome, false, :tried, :status, :detail)
               ON CONFLICT (order_id) DO NOTHING`,
              {
                replacements: {
                  id: order.id,
                  outcome: found.outcome,
                  tried: found.outcome === 'no-match' ? found.tried : 0,
                  status: order.status,
                  detail,
                },
                transaction,
              },
            );
            report.problems.push({ id: order.id, hash: order.hash, status: order.status, outcome: found.outcome, detail });
          }
        });
      }
      if (orders.length < this.batch) break;
    }
    // review 8 Z9: the derived best-order pointers of every repaired order
    // (the cron cleared them while the order was not offerable), from the
    // log, so a crash between the repair and this is finished next run
    if (this.deps.refreshDerived) {
      report.refreshed = await this.refreshRepaired(options.orderIds, options.check);
    }
    // review 7 Y2: the candidates come from the log (restart-safe), not
    // from this run's memory
    const candidates = await this.unrecoverableOpen(options.orderIds);
    report.candidates = candidates.length;
    if (options.invalidateUnrecoverable !== false) {
      options.check?.();
      const acted = await this.invalidateOpen('signed item order repair', candidates, options.maxShare);
      report.invalidated = acted.invalidated;
      report.aborted = acted.aborted;
    }
    const openProblems = report.problems.filter((p) => OPEN.includes(p.status));
    this.log(
      report.problems.length > 0 || report.candidates > 0 || report.deferred > 0 ? 'warn' : 'log',
      `signed item order repair: ${report.looked} order(s) without item_index looked at, ${report.matched} recovered from the order hash ` +
        `(${report.reordered} not in the order read), ${report.problems.length} not recoverable (${openProblems.length} open), ` +
        `${report.deferred} deferred (${report.retryLater} retried by the start-up job, ${report.alerted} at the alert limit); ` +
        `${report.refreshed} repaired order(s) had their best-order pointers recomputed; ${report.candidates} open unrecoverable order(s) in the log, ` +
        `${report.invalidated.length} invalidated${report.aborted ? ' - ABORTED (share limit): they stay open but are not offered' : ''}; ` +
        `SELECT * FROM order_signed_item_repair WHERE outcome <> 'matched'` +
        (report.problems.length > 0
          ? `; sample: ${report.problems.slice(0, SAMPLE).map((p) => `${p.hash} (${p.status}) [${p.outcome}] ${p.detail}`).join('; ')}`
          : ''),
    );
    return report;
  }

  /**
   * Review 8 Z9: for every order the log says was repaired (`matched`) and
   * whose derived values were not recomputed since, `refreshDerived` (best
   * listing / offer of its assets, best collection offer, the collection
   * caches), then the mark. Returns how many orders were refreshed.
   */
  private async refreshRepaired(orderIds: string[] | undefined, check?: () => void): Promise<number> {
    let refreshed = 0;
    for (;;) {
      const rows = await this.select<{ order_id: string }>(
        `SELECT order_id FROM order_signed_item_repair
          WHERE outcome = 'matched' AND NOT derived_refreshed
            ${orderIds ? 'AND order_id IN (:orderIds)' : ''}
          ORDER BY order_id
          LIMIT :batch`,
        { batch: this.batch, orderIds: orderIds ?? null },
      );
      if (rows.length === 0) break;
      const ids = rows.map((r) => r.order_id);
      check?.();
      await this.deps.refreshDerived!(ids);
      await this.deps.sequelize.query(
        `UPDATE order_signed_item_repair SET derived_refreshed = true WHERE order_id IN (:ids)`,
        { replacements: { ids } },
      );
      refreshed += ids.length;
      await yieldToEventLoop();
    }
    return refreshed;
  }

  /** step 2: every open order's reconstructed hash equals its stored hash */
  async check(options: {
    mode: HashCheckMode;
    maxShare: number;
    orderIds?: string[];
    limit?: number;
  }): Promise<HashCheckReport> {
    const report: HashCheckReport = { mode: options.mode, open: 0, failing: [], invalidated: [] };
    const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
    let after = '00000000-0000-0000-0000-000000000000';
    while (report.open < limit) {
      const orders = await this.select<OrderRow>(
        `SELECT ${ORDER_COLUMNS_SQL}
           FROM seaport_order o
          WHERE o.id > :after AND o.status::text IN (:open)
            ${options.orderIds ? 'AND o.id IN (:orderIds)' : ''}
          ORDER BY o.id
          LIMIT :batch`,
        { after, open: OPEN, batch: Math.min(this.batch, limit - report.open), orderIds: options.orderIds ?? null },
      );
      if (orders.length === 0) break;
      after = orders[orders.length - 1].id;
      const assets = await this.assetsOf(orders.map((o) => o.id));
      for (const order of orders) {
        report.open += 1;
        if (report.open % 50 === 0) await yieldToEventLoop();
        const problem = reconstructionProblem(order, assets.get(order.id) ?? []);
        if (problem) report.failing.push(problem);
      }
      if (orders.length < this.batch) break;
    }
    const summary =
      `${report.failing.length} of ${report.open} open order(s) do not reconstruct to their stored hash` +
      (report.failing.length > 0
        ? `; sample: ${report.failing.slice(0, SAMPLE).map((p) => `${p.hash} [${p.outcome}] ${p.detail}`).join('; ')}`
        : '');
    if (options.mode === 'dry-run' || report.failing.length === 0) {
      this.log(
        report.failing.length > 0 ? 'warn' : 'log',
        `signed order hash check (${options.mode}${report.failing.length > 0 ? ': reported, nothing changed; ORDER_SHAPE_SWEEP=enforce invalidates them' : ''}): ${summary}`,
      );
      return report;
    }
    const acted = await this.invalidateOpen('signed order hash check', report.failing, options.maxShare);
    report.invalidated = acted.invalidated;
    report.aborted = acted.aborted;
    this.log('warn', `signed order hash check (enforce): ${summary}; ${report.invalidated.length} invalidated${report.aborted ? ' (ABORTED)' : ''}`);
    return report;
  }
}

/** why the stored order does not reconstruct to its stored hash, or null */
export const reconstructionProblem = (order: OrderRow, assets: AssetRow[]): SignedOrderProblem | null => {
  const base = { id: order.id, hash: order.hash, status: order.status };
  if (!hasSignedPositions(assets.map((a) => ({ itemIndex: a.item_index })))) {
    return { ...base, outcome: 'unindexed', detail: 'an item has no signed position (item_index): the repair found no item order matching the stored hash' };
  }
  const stored = assets.map((a) => ({
    side: Number(a.side),
    itemType: a.item_type,
    token: a.token,
    identifierOrCriteria: a.identifier_or_criteria,
    startAmount: a.start_amount,
    endAmount: a.end_amount,
    recipient: a.recipient ?? undefined,
    itemIndex: a.item_index,
  }));
  let reconstructed: string;
  try {
    reconstructed = seaportOrderHash(hashOrder(order), signedItems(stored, 0), signedItems(stored, 1));
  } catch (error) {
    return { ...base, outcome: 'unhashable', detail: `${(error as Error).message}` };
  }
  return sameHash(reconstructed, order.hash)
    ? null
    : { ...base, outcome: 'mismatch', detail: `reconstructed ${reconstructed}` };
};
