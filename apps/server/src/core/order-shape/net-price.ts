import { uintOfByteaSql } from '@/core/dao/castable';

/**
 * THE ranking key of an offer: what one unit of it nets the seller — the
 * offered amount minus the fee items the order itself carries, per unit
 * (review 2, S4). Ranking by the gross `per_price` let a bait offer whose
 * "fee" eats the whole price (pre-exact-fee rows) rank first.
 *
 *   net per unit = per_price * (1 - fee items / offered amount)
 *
 * Both sums are read from the order's own `seaport_order_asset` rows (in base
 * units of the one offered currency, so the ratio is unit-free); `per_price`
 * is the gross price per unit in currency units. For an order shape-checked
 * under the exact-fee rule (order-shape.ts) the ratio is the same for every
 * offer on one collection, so this orders exactly like `per_price` there.
 *
 * The statement it is put into must alias `seaport_order` as `so`. Amounts are
 * read with castable.ts `uintOfByteaSql` (never raises on a stored value that
 * is not a number: such an item counts as NULL; review 6, WG H4).
 */
const feeAmountSql = uintOfByteaSql('fee.start_amount');
const paidAmountSql = uintOfByteaSql('paid.start_amount');

export const OFFER_NET_PER_UNIT_SQL = `(so.per_price::numeric * (1 - COALESCE((
      SELECT SUM(${feeAmountSql})
        FROM seaport_order_asset fee
       WHERE fee.seaport_order_id = so.id AND fee.side = 1 AND fee.item_type IN (0, 1)
    ), 0) / NULLIF((
      SELECT SUM(${paidAmountSql})
        FROM seaport_order_asset paid
       WHERE paid.seaport_order_id = so.id AND paid.side = 0 AND paid.item_type IN (0, 1)
    ), 0)))`;
