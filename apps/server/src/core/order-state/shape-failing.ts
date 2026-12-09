/**
 * Review 3, T17: an order stored before the shape check whose shape the
 * check now refuses stays `active` while the start-up sweep runs in dry-run
 * mode (ORDER_SHAPE_SWEEP; when to enforce is an open product question). The
 * client refuses to fill such an order, so it must not be ranked or offered
 * either: the sweep marks it (`seaport_order.shape_failing`, migration
 * 202612080021, re-checked on every sweep, written only through
 * OrderStateService.markShapeFailing) and every derived read — best listing /
 * floor, best offer, best collection offer, the listings and offers shown as
 * fillable — leaves marked rows out.
 *
 * Review 4 (U4 / B3): reads no longer use these fragments; they use THE
 * offerable definition, core/dao/offerable-order.ts (status active, not past
 * its end time, not shape-failing), checked by core/dao/offerable-order.spec.ts
 * (which replaced shape-failing.spec.ts). These remain only until the last
 * callers move; do not add a new one.
 *
 * The mark is not an order state: it changes no status, no flag column of
 * the statechart, and an enforce sweep still invalidates the order through
 * OrderStateService.transition.
 */
/** `seaport_order` aliased `so` */
export const NOT_SHAPE_FAILING_SQL = 'so.shape_failing = false';
/** `seaport_order` not aliased */
export const NOT_SHAPE_FAILING_TABLE_SQL = 'seaport_order.shape_failing = false';
/** a Sequelize query on the SeaportOrder model (its default alias) */
export const NOT_SHAPE_FAILING_MODEL_SQL = '"SeaportOrder"."shape_failing" = false';
