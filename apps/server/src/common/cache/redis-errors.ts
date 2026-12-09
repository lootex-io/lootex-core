import { ServiceUnavailableException } from '@nestjs/common';

/**
 * Review 7, Y1: the two Redis roles fail differently, and each failure has a
 * defined answer (README "Redis: two roles"; verification/public-endpoints.md).
 *
 *  - The STATE store (service `redis`, `noeviction`): job locks, sign-in
 *    challenges, throttling locks, Bull queues, poller bookkeeping. Nothing
 *    may be evicted from it, so a write past its memory limit fails, and so
 *    does every command while it is down. A request that needs it answers
 *    503 with `Retry-After` (this error, or any Redis failure reaching the
 *    exception filter: `isRedisUnavailable`); a job / poller round that can
 *    not take its lock is skipped, logged at error level and retried with
 *    backoff (common/utils/run-exclusive.ts). Never a 500, never a silent skip.
 *  - The CACHE store (service `redis-cache`, `allkeys-lru`): cached answers
 *    only. Full = it evicts; down or slow = every read is a miss and every
 *    write is dropped (common/cache/response-cache.service.ts).
 */
export const STATE_STORE_RETRY_AFTER_SECONDS = 5;

export class StateStoreUnavailableError extends ServiceUnavailableException {
  readonly stateStoreUnavailable = true;
  readonly retryAfterSeconds = STATE_STORE_RETRY_AFTER_SECONDS;

  constructor(operation: string, cause?: unknown) {
    super('Temporarily unavailable; try again shortly', {
      // the detail is for the log only (the exception filter never sends it)
      cause: new Error(`state store (Redis) ${operation}: ${describe(cause)}`),
    });
  }
}

const describe = (error: unknown): string =>
  `${(error as Error)?.name ?? 'Error'}: ${(error as Error)?.message ?? error}`.slice(0, 300);

/**
 * Is this an error of a Redis client that could not do the command (server
 * down, connection lost, command timed out, out of memory, read-only
 * replica, loading)? A Redis failure that reaches the exception filter
 * from any path (a Bull `add`, a lock) is a 503 with Retry-After, not a 500.
 */
export const isRedisUnavailable = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  if ((error as StateStoreUnavailableError).stateStoreUnavailable === true) return true;
  const e = error as { name?: unknown; message?: unknown; code?: unknown };
  const name = typeof e.name === 'string' ? e.name : '';
  const message = typeof e.message === 'string' ? e.message : '';
  if (name === 'MaxRetriesPerRequestError') return true;
  if (name === 'ReplyError') {
    // review 8, Z17: MISCONF (persistence failed, writes refused),
    // TRYAGAIN / CLUSTERDOWN (cluster moving or down) are "try again later"
    return /^(OOM|READONLY|LOADING|MASTERDOWN|BUSY|NOAUTH|WRONGPASS|MISCONF|TRYAGAIN|CLUSTERDOWN)\b/.test(
      message,
    );
  }
  return (
    /^(Connection is closed|Stream isn't writeable|Command timed out|Reached the max retries per request limit)/.test(
      message,
    ) || (name === 'AbortError' && /redis|command/i.test(message))
  );
};

/** Wraps a Redis failure of a state-store operation; anything else is rethrown as is. */
export const asStateStoreError = (operation: string, error: unknown): unknown =>
  error instanceof StateStoreUnavailableError
    ? error
    : new StateStoreUnavailableError(operation, error);
