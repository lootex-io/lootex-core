import BigNumber from 'bignumber.js';
import { isCanonicalUint256Decimal } from './canonical-uint';

/**
 * The lifecycle of an order (`seaport_order.status`), as a pure function.
 * verification/statechart-order.md is the picture of this file; the database
 * trigger `seaport_order_status_guard` enforces the same table.
 *
 *   open    ACTIVE <-> UNFUNDED     buyable / valid on chain but the maker
 *                                   lacks the units, the funds or an approval
 *   closed  EXPIRED, DISABLED,      never open again; a chain fact (fill,
 *           INVALIDATED             cancel) may still be recorded on top
 *   final   FILLED, CANCELLED       never changed again
 */
export enum OrderState {
  ACTIVE = 'active',
  UNFUNDED = 'unfunded',
  EXPIRED = 'expired',
  DISABLED = 'disabled',
  INVALIDATED = 'invalidated',
  FILLED = 'filled',
  CANCELLED = 'cancelled',
}

const TIER: Record<OrderState, 0 | 1 | 2> = {
  [OrderState.ACTIVE]: 0,
  [OrderState.UNFUNDED]: 0,
  [OrderState.EXPIRED]: 1,
  [OrderState.DISABLED]: 1,
  [OrderState.INVALIDATED]: 1,
  [OrderState.FILLED]: 2,
  [OrderState.CANCELLED]: 2,
};

export const ALL_ORDER_STATES = Object.values(OrderState);

/** Active or unfunded: the order can still become (or is) buyable. */
export const isOpen = (state: OrderState | string) =>
  TIER[state as OrderState] === 0;

/** A real change of state that the statechart allows. */
export const canTransition = (from: OrderState, to: OrderState): boolean => {
  if (from === to) {
    return false;
  }
  return TIER[to] > TIER[from] || (TIER[from] === 0 && TIER[to] === 0);
};

/** Every state from which `to` can be entered. */
export const sourcesOf = (to: OrderState): OrderState[] =>
  ALL_ORDER_STATES.filter((from) => canTransition(from, to));

/** The three legacy flag columns, derived. */
export const flagsOf = (state: OrderState) => ({
  isFillable: state === OrderState.ACTIVE,
  isCancelled: state === OrderState.CANCELLED,
  isExpired: state === OrderState.EXPIRED,
});

export interface ChainOrderStatus {
  isValidated: boolean;
  isCancelled: boolean;
  totalFilled: string;
  totalSize: string;
}

export const isFullyFilled = (status: ChainOrderStatus): boolean => {
  const filled = new BigNumber(status.totalFilled);
  return filled.gt(0) && filled.eq(status.totalSize);
};

/**
 * What is left of an item of `startAmount` units after Seaport filled
 * totalFilled / totalSize of the order. Absolute, never a delta, so a replayed
 * event cannot over-count; between 0 and startAmount by construction.
 */
export const remainingAmount = (
  startAmount: string,
  status: ChainOrderStatus,
): string => {
  const start = new BigNumber(startAmount);
  const size = new BigNumber(status.totalSize);
  if (size.isZero()) {
    return start.toFixed(0);
  }
  const filled = BigNumber.min(new BigNumber(status.totalFilled), size);
  const taken = start
    .multipliedBy(filled)
    .dividedToIntegerBy(size);
  return BigNumber.max(start.minus(taken), 0).toFixed(0);
};

/** What the chain says about an open order (see OrderStateService.readChain). */
export interface ChainFacts {
  status: ChainOrderStatus;
  /** Seaport's current counter of the offerer */
  counter: string;
  /**
   * Review 5 V1: `counter` was read at a block whose timestamp is at least
   * COUNTER_SETTLE_SECONDS after the order was stored (see
   * `counterReadIsSettled`). Then a counter LOWER than the order's is not a
   * node that is behind but an order Seaport refuses: it is invalidated.
   * Absent / false: an unpinned read (a lower counter decides nothing).
   */
  counterSettled?: boolean;
  /**
   * Review 6 X2: every read of these facts was made at a node's head at or
   * past this block (the required block of the read; read-at.ts).
   */
  readBlock?: number;
  /** now, in seconds */
  now: number;
  /** one entry per offer item of the order */
  offerItems: {
    itemType: number;
    startAmount: string;
    /** ERC-721: does the offerer own the token */
    ownsToken?: boolean;
    /** ERC-1155 / ERC-20: the offerer's balance */
    balance?: string;
    /** may Seaport move the item (ERC-20: the allowance covers what is left) */
    approved: boolean;
  }[];
}

/**
 * The state an open order should be in, given a fresh chain read.
 *
 * - cancelled / counter bumped (chain counter HIGHER than the order's) /
 *   fully filled / past its end time: as it says;
 * - a chain counter LOWER than the order's: read at a settled block
 *   (`counterSettled`, review 5 V1) the order carries a counter Seaport
 *   never had - invalidated; otherwise a node that is behind - null, no
 *   decision (review 4, decision 37; the caller reads again at a settled
 *   block or retries);
 * - a stored counter that is not a canonical uint256 (legacy, quarantined
 *   by migration 202612080042): invalidated (review 5 V1);
 * - an order whose start time has not come yet is decided like any other
 *   (it is open; reads leave it out until then: core/dao/offerable-order.ts);
 * - an ERC-721 listing whose maker no longer owns the token is invalidated for
 *   good (decision 2: the maker relists);
 * - too few ERC-1155 units, too little of the offered currency, or a missing
 *   approval: unfunded, and active again once that is repaired (decision 9).
 */
/**
 * Review 4: is the chain counter of this read LOWER than the counter the
 * order was signed with? An order is stored only with the counter Seaport has
 * at that moment and counters only grow, so such a read comes from a node
 * that is behind: nothing may be decided from it (OrderStateService
 * .revalidate reads the counter again at a settled block; review 5 V1: if
 * it is still lower there, the order is invalidated). As found any
 * mismatch cancelled the order for good (specs/OrderLifecycle.tla
 * "counterLag", S8b / S9).
 */
export const counterReadIsBehind = (
  order: { counter: string },
  facts: Pick<ChainFacts, 'counter'>,
): boolean => new BigNumber(facts.counter).lt(order.counter);

/**
 * Review 5 V1 (orchestrator default, NOT yet confirmed by the product
 * owner). How long after an order was stored a block must be before a
 * counter read at that block is "settled": T1 stores an order only with the
 * counter Seaport has at that moment (read at the head of a node, whose
 * block is no later than the moment of storing), so the counter of any
 * block at least this much later is not lower - unless the order was stored
 * with a counter Seaport never had (legacy rows: the old code did not check
 * it). The margin covers the skew between the server clock (created_at) and
 * block timestamps.
 */
export const COUNTER_SETTLE_SECONDS = 120;

/**
 * Is a read at a block of `blockTimestamp` (s) settled for this order?
 *
 * Review 6 X17 (product default: 120 s kept, measured in chain time): the
 * margin is counted from the timestamp of the block at which the order's
 * counter was read and found current when it was stored
 * (`seaport_order.counter_read_block_time`, written by POST orders), never
 * from `created_at` (the API host's clock: a host clock slow by more than
 * the margin made the head of a lagging node look settled, and a valid
 * order was invalidated). Both sides are block timestamps.
 *
 * A row stored before that column existed (NULL) has only `created_at`:
 * for such rows only, the old comparison is kept (documented limitation;
 * they predate the upgrade, so their creation is long past any lagging
 * node's head by the time this runs). Model: OrderLifecycle
 * "chainTimeSettle".
 */
export const counterReadIsSettled = (
  order: {
    counterReadBlockTime?: number | string | null;
    createdAt?: string | Date | null;
  },
  blockTimestamp: number,
): boolean => {
  if (!Number.isFinite(blockTimestamp)) return false;
  const readAt =
    order.counterReadBlockTime === null || order.counterReadBlockTime === undefined
      ? NaN
      : Number(order.counterReadBlockTime);
  if (Number.isFinite(readAt)) {
    return blockTimestamp >= readAt + COUNTER_SETTLE_SECONDS;
  }
  const created = order.createdAt ? new Date(order.createdAt).getTime() / 1000 : NaN;
  // a legacy row without a creation time is older than anything this rule
  // protects
  if (!Number.isFinite(created)) return true;
  return blockTimestamp >= created + COUNTER_SETTLE_SECONDS;
};

export const decideOpenState = (
  order: { endTime: number; counter: string },
  facts: ChainFacts,
): OrderState | null => {
  if (isFullyFilled(facts.status)) {
    return OrderState.FILLED;
  }
  if (facts.status.isCancelled) {
    return OrderState.CANCELLED;
  }
  if (!isCanonicalUint256Decimal(order.counter)) {
    // review 5 V1: a counter no Seaport order can carry ("1.5", "-1", a
    // legacy row quarantined by migration 202612080042): Seaport can never
    // execute it, whatever the chain says - invalidated
    return OrderState.INVALIDATED;
  }
  if (new BigNumber(facts.counter).gt(order.counter)) {
    // only a HIGHER counter voids the order (CounterIncremented)
    return OrderState.CANCELLED;
  }
  if (counterReadIsBehind(order, facts)) {
    // review 5 V1: read at a settled block, a lower counter is final (the
    // order was stored with a counter Seaport never had: refused by Seaport
    // until the maker increments to exactly it) - invalidated; otherwise a
    // node that is behind (decision 37): no decision, retried
    return facts.counterSettled ? OrderState.INVALIDATED : null;
  }
  if (!new BigNumber(facts.counter).eq(order.counter)) {
    // a chain counter that does not parse: no decision
    return null;
  }
  if (order.endTime <= facts.now) {
    return OrderState.EXPIRED;
  }
  if (
    facts.offerItems.some((item) => item.itemType === 2 && !item.ownsToken)
  ) {
    return OrderState.INVALIDATED;
  }
  const short = facts.offerItems.some(
    (item) =>
      !item.approved ||
      (item.itemType !== 2 &&
        new BigNumber(item.balance ?? 0).lt(
          remainingAmount(item.startAmount, facts.status),
        )),
  );
  return short ? OrderState.UNFUNDED : OrderState.ACTIVE;
};
