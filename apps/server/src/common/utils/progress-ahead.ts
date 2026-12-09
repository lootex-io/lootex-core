/**
 * Review 7 Y6: a poller whose saved progress is above the chain head
 * (re-forked dev chain, a future EVENT_POLLER_START_BLOCK, a stale progress
 * row) has nothing to poll and never advances; every decision read that
 * needs the observed block stays "behind" until OrderStateService clamps it
 * (OBSERVED_AHEAD_CLAMP_MS). As found nothing said so: the poller answered
 * "caught up" on every round. Now the first such round (at boot, the first
 * round) and then one round every PROGRESS_AHEAD_REPEAT_MS log it at error
 * level, naming both blocks; the progress is never moved here (an operator
 * decides: reset the progress row, or fix EVENT_POLLER_START_BLOCK).
 */
export const PROGRESS_AHEAD_REPEAT_MS = 5 * 60_000;

const lastReported = new Map<string, number>();

/** true when it logged (exposed for tests) */
export const reportProgressAhead = (
  logger: { error(message: string): void },
  poller: string,
  chainId: number,
  progress: number,
  head: number,
  now: number = Date.now(),
): boolean => {
  const key = `${poller}:${chainId}`;
  if (!(progress > head)) {
    lastReported.delete(key);
    return false;
  }
  const last = lastReported.get(key);
  if (last !== undefined && now - last < PROGRESS_AHEAD_REPEAT_MS) return false;
  lastReported.set(key, now);
  logger.error(
    `${poller} chain ${chainId}: the saved progress (block ${progress}) is ABOVE the chain head (block ${head}): nothing is polled until the head passes it. Re-forked chain, a future EVENT_POLLER_START_BLOCK or a stale poller_progress row? Decision reads clamp the observed block after a while (OBSERVED_AHEAD_CLAMP_MS); fix the progress row or the start block.`,
  );
  return true;
};
