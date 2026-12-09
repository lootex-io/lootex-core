import { AsyncLocalStorage } from 'async_hooks';

/**
 * Review 5 V1: where a failed SIDE effect of a poller event goes (re-deriving
 * the open listings of a transferred / sold token is a side effect: the event
 * itself is the owner change / the fill).
 *
 * A poller round registers a sink for the code it runs (`withSideFailureSink`;
 * the Seaport and NFT pollers record into poller_dead_letter, retried by the
 * next rounds, parked after the attempt limit). Code that is not inside a
 * poller round (an API request, a GET under @Refreshes) has no sink: a side
 * failure there is only logged by the caller - a read path writes no dead
 * letter, and the next read or poller event re-derives the order again.
 */
export type SideFailureSink = (
  orderId: string,
  error: unknown,
  // review 6 X2: the block the failed re-derivation's reads had to be valid
  // for; the retry reads at or past it (0: the latest observed block only)
  context: { blockNumber: number },
) => Promise<unknown>;

/**
 * Review 9 S1: where the side re-derivations that do not fit the budget of
 * an event / a round go: recorded for the retry path (poller_dead_letter
 * 'order-revalidate', status retrying, no attempt counted). Throws when it
 * can not be recorded (the event is retried: the safe direction).
 */
export type SideDeferSink = (orderIds: string[], context: { blockNumber: number }) => Promise<unknown>;

/**
 * Review 9 S1: the budget of side re-derivations of a poller round: at most
 * `maxPerEvent` orders and `eventBudgetMs` per call of
 * `sideBudgetForEvent`, and `roundBudgetMs` of side work for the whole
 * round (`roundStarted` .. now, counted only while side work runs).
 */
export type SideBudget = { maxPerEvent: number; eventBudgetMs: number; roundBudgetMs: number };

type SideScope = {
  sink: SideFailureSink;
  defer?: SideDeferSink;
  budget?: SideBudget;
  /** ms of side work this round has spent so far */
  spentMs: number;
};

const sinks = new AsyncLocalStorage<SideScope>();

/**
 * Runs `fn` with `sink` receiving the side failures of the code it calls;
 * with `options.defer` and `options.budget` (the pollers) the side
 * re-derivations of the code it calls are bounded (review 9 S1).
 */
export const withSideFailureSink = <T>(
  sink: SideFailureSink,
  fn: () => Promise<T>,
  options: { defer?: SideDeferSink; budget?: SideBudget } = {},
): Promise<T> => sinks.run({ sink, defer: options.defer, budget: options.budget, spentMs: 0 }, fn);

/**
 * Review 9 S1: the budget of ONE event's side re-derivations, or undefined
 * outside a bounded poller round (API requests, read paths, tests without a
 * budget: unbounded, as before). `take()` says whether one more order may be
 * re-derived now (and counts it); `done(ms)` books the time it took against
 * the round; `defer(ids)` hands the rest to the retry path.
 */
export const sideBudgetForEvent = ():
  | { take: () => boolean; done: (ms: number) => void; defer: (ids: string[], context: { blockNumber: number }) => Promise<unknown> }
  | undefined => {
  const scope = sinks.getStore();
  if (!scope?.budget || !scope.defer) return undefined;
  const { budget, defer } = scope;
  const started = Date.now();
  let used = 0;
  return {
    take: () => {
      if (used >= budget.maxPerEvent) return false;
      if (Date.now() - started >= budget.eventBudgetMs) return false;
      if (scope.spentMs >= budget.roundBudgetMs) return false;
      used += 1;
      return true;
    },
    done: (ms: number) => {
      scope.spentMs += Math.max(0, ms);
    },
    defer: (ids, context) => defer(ids, context),
  };
};

/**
 * Hands a side failure to the sink of the poller round the caller runs in.
 * Returns false when there is none (the caller logs it). A sink that fails
 * throws: the event is retried (the safe direction).
 */
export const reportSideFailure = async (
  orderId: string,
  error: unknown,
  context: { blockNumber: number },
): Promise<boolean> => {
  const scope = sinks.getStore();
  if (!scope) return false;
  await scope.sink(orderId, error, context);
  return true;
};
