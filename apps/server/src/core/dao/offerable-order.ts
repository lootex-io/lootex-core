import { literal, Op, WhereOptions } from 'sequelize';
import { revalidationParkedSql } from './poller-dead-letter-dao';

/**
 * Review 4, U4 / B3: THE definition of an "offerable" order — one that the
 * marketplace may show, rank, count or match as fillable. One place; every
 * read of fillable orders goes through it (offerable-order.spec.ts fails on
 * a query of `seaport_order` that filters on status / is_fillable /
 * shape_failing by hand).
 *
 * An order is offerable when
 *   - its status is `active` (core/order-state: `is_fillable` is derived from
 *     it by a CHECK; an under-funded order is `unfunded`, not `active`),
 *   - its start time has come (`start_time <= now`, review 4; orchestrator
 *     default, NOT yet confirmed by the product owner): Seaport refuses to
 *     fill an order before its start time, so it is not offered before. It
 *     is not a state (the order is `active`, nothing announces the start):
 *     a stored best value that left it out is recomputed by the cron once it
 *     starts (tasks/order-sync, handoff W7 H5),
 *   - it is not past its end time (`end_time`, seconds, compared with the
 *     database clock — the expiry cron (T10) closes it within 30 s, reads
 *     must not show it in between),
 *   - the shape sweep did not mark it (`shape_failing`, review 3 T17),
 *   - a migration did not quarantine it (`legacy_quarantined`, review 5:
 *     defence in depth; such rows are also shape_failing and invalidated at
 *     start, decision 45),
 *   - its side re-derivation is not parked (review 6 X18: an order whose
 *     re-derivation after a transfer / sale failed EVENT_POLLER_MAX_ATTEMPTS
 *     times is not known to match the chain; `revalidationParkedSql`,
 *     poller-dead-letter-dao.ts; shown again once the dead letter is
 *     resolved),
 *   - every item carries its signed position (`item_index`, review 7 Y2):
 *     Seaport's order hash depends on the order of the items; an order
 *     stored before 202612070004 whose item order the start-up repair has
 *     not recovered (not yet: it runs in the background at the first start
 *     after an upgrade; or never: unrecoverable, left open by a crash or
 *     the share-abort) can not be filled as stored, so it is not offered.
 *     Model: specs/SignedOrderRepair.tla "offerNeedsIndex".
 *
 * The state operations of OrderStateService select by
 * `status IN ('active', 'unfunded')` for transitions; they are not reads of
 * fillable orders and do not use this.
 *
 * Why SQL fragments and not a database VIEW: the reads join seaport_order
 * under many aliases (raw SQL `so`, `collection_offer_so`, Sequelize
 * `"SeaportOrder"`, `"SOA->SeaportOrder"` in nested includes); a fragment
 * parametrised by alias fits all of them without a migration or a second
 * model, and the guard can check its use statically.
 */

const quote = (alias: string) => `"${alias.replace(/"/g, '""')}"`;

/**
 * review 7 Y2: an item of the order (quoted alias) has no signed position
 * (partial index seaport_order_asset_unindexed_idx, migration 202612080090)
 */
const unindexedItemSql = (aliasSql: string) =>
  `EXISTS (SELECT 1 FROM seaport_order_asset soa_unindexed WHERE soa_unindexed.seaport_order_id = ${aliasSql}."id" AND soa_unindexed.item_index IS NULL)`;

/** the offerable condition for `seaport_order` under `alias` */
export const offerableSql = (alias: string): string => {
  const a = quote(alias);
  const parkedSql = revalidationParkedSql(alias);
  const unindexedSql = unindexedItemSql(a);
  return `(${a}."status" = 'active' AND ${a}."start_time" <= EXTRACT(EPOCH FROM now()) AND ${a}."end_time" > EXTRACT(EPOCH FROM now()) AND ${a}."shape_failing" = false AND ${a}."legacy_quarantined" = false AND NOT ${parkedSql} AND NOT ${unindexedSql})`;
};

/** `seaport_order` aliased `so` */
export const OFFERABLE_SO_SQL = offerableSql('so');

/** `seaport_order` not aliased */
export const OFFERABLE_TABLE_SQL = offerableSql('seaport_order');

/** a Sequelize query on the SeaportOrder model (its default alias) */
export const OFFERABLE_MODEL_SQL = offerableSql('SeaportOrder');

/**
 * Sequelize `where` for the SeaportOrder model: `extra` AND offerable. An
 * `[Op.and]` already present in `extra` is kept. `alias` is the alias
 * Sequelize gives the model in the query: `SeaportOrder` at the top level,
 * the include path (`SOA->SeaportOrder`) when it is a nested include.
 */
export const offerableWhere = (
  extra: WhereOptions = {},
  alias = 'SeaportOrder',
): WhereOptions => {
  const and = (extra as any)[Op.and];
  return {
    ...(extra as object),
    [Op.and]: [
      ...(Array.isArray(and) ? and : and ? [and] : []),
      literal(offerableSql(alias)),
    ],
  } as WhereOptions;
};
