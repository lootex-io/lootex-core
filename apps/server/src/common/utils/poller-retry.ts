/**
 * Bounded retry for the pollers (Seaport events, NFT transfers).
 *
 * A poller hands every event of its block range to `applyRound`. An event that
 * fails is retried on later rounds with exponential backoff, and the poller's
 * progress stays in front of its block meanwhile (nothing is skipped). After
 * `maxAttempts` failures the event is parked in `poller_dead_letter`: logged
 * once, skipped from then on, and the poller moves past it. An operator can
 * re-queue a parked event; the poller then applies it again from its stored
 * payload (`requeued` + `applyOne`).
 *
 * Two classes of failure, told apart by the error's TYPE and ORIGIN, never
 * by its text (findings R13, S17):
 *  - transient: a `TransientError` — raised where an RPC request is made
 *    (`rpcRequest` / `fromRpc` wrap a failure of the node or the network as a
 *    `TransientRpcError`; a revert stays what it was) or by a handler for "the
 *    node is behind the block being handled" — or a database connection
 *    failure / deadlock (Sequelize class, SQLSTATE). Retried with capped
 *    backoff for as long as it takes; never an attempt, so an outage never
 *    parks an event. After `stallAfter` transient failures of one event
 *    (EVENT_POLLER_STALL_ALERT_AFTER) it is reported as STALLED at error level
 *    on every further failure and flagged `stalled` in the operator view of
 *    poller_dead_letter; it is still not parked (S7c) and the progress stays
 *    in front of it.
 *  - deterministic: anything else, whatever its message says (the handler
 *    itself could not apply the event). Counts; parked after `maxAttempts`.
 *
 * Model: specs/PollerProgress.tla (S7_ProgressOnlyPastAppliedOrParked,
 * S7c_OnlyDeterministicFailuresPark, S7d_TransientStallIsReported,
 * L_TransientOnlyIsApplied, L_EveryEventAppliedOrParked). Invariant S7 in
 * verification/invariants.md.
 */

import { mapUrls, redactText } from '@/core/log/redact';
import { JobLockLostError, assertRunActive } from './run-exclusive';

/**
 * Thrown for a condition that goes away by itself: the node asked is behind
 * the block being handled, the chain does not show yet what the log says.
 * Always transient.
 */
export class TransientError extends Error {
  readonly transient = true;
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'TransientError';
  }
}

/**
 * A failure of the RPC node or the network, raised only at the RPC boundary
 * (`fromRpc`, `rpcRequest`). Never thrown for a contract revert.
 */
export class TransientRpcError extends TransientError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'TransientRpcError';
  }
}

// ethers v5 / v6 codes of a failed request, and node / undici socket codes:
// only looked at for an error that came out of an RPC request
const NODE_FAILURE_CODES = new Set([
  'NETWORK_ERROR',
  'SERVER_ERROR',
  'TIMEOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
]);
// how a node words a revert (the one place the node's own text is read: it
// can only make an RPC error deterministic, never a handler error transient)
// review 8 Z15: only a message that STARTS with "execution reverted" (a
// gateway text that merely mentions "revert" is the node's failure)
const REVERT_TEXT = /^\s*execution reverted\b/i;

/** Every error an error wraps (`cause`, ethers' `error`, Sequelize's `parent`). */
const chainOf = (error: any): any[] => {
  const seen: any[] = [];
  const queue = [error];
  while (queue.length > 0 && seen.length < 12) {
    const e = queue.shift();
    if (!e || typeof e !== 'object' || seen.includes(e)) continue;
    seen.push(e);
    queue.push(e.cause, e.error, e.parent, e.original, e.info?.error);
  }
  return seen;
};

/**
 * For an error that an RPC request raised: did the node / network fail
 * (true), or did the node answer and the answer is a revert or a bad request
 * (false)? By ethers / socket codes, HTTP status and JSON-RPC error codes. A
 * failed eth_call that is not a revert (ethers v5 reports every failed call
 * as CALL_EXCEPTION) is the node's.
 */
export const isNodeFailure = (error: unknown): boolean => {
  const all = chainOf(error);
  for (const e of all) {
    if (e instanceof TransientError) return true;
    if (NODE_FAILURE_CODES.has(`${e.code}`)) return true;
    const status = Number(e.status ?? e.statusCode);
    if (status === 429 || (status >= 500 && status < 600)) return true;
  }
  // a JSON-RPC error answer of the node itself ("server error" range,
  // internal error, limit exceeded), unless it says the contract reverted
  const jsonRpcError = all.find(
    (e) =>
      typeof e.code === 'number' &&
      ((e.code <= -32000 && e.code >= -32099) || e.code === -32603),
  );
  if (jsonRpcError && !REVERT_TEXT.test(`${jsonRpcError.message}`)) {
    return true;
  }
  const callException = all.find((e) => e.code === 'CALL_EXCEPTION');
  if (callException) {
    const revertData =
      typeof callException.data === 'string' && callException.data.length > 2;
    // review 8 Z15: the same rule as every order-state decision
    // (common/errors: JSON-RPC code 3, revert data, or a node message that
    // STARTS with "execution reverted"); loaded lazily: that module imports
    // TransientError from here
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isContractRevert } = require('../errors/infrastructure-errors') as typeof import('../errors/infrastructure-errors');
    return !revertData && !isContractRevert(callException);
  }
  return false;
};

/**
 * The RPC boundary: an error an RPC request (`what`) raised. A failure of
 * the node / network becomes a `TransientRpcError` (cause: the original);
 * anything else (a revert, a bad request) is returned unchanged.
 */
export const fromRpc = (error: unknown, what: string): Error => {
  if (error instanceof TransientError) return error;
  if (isNodeFailure(error)) {
    const message = (error as Error)?.message ?? `${error}`;
    return new TransientRpcError(`${what}: ${message}`, error);
  }
  return error instanceof Error ? error : new Error(`${what}: ${error}`);
};

/**
 * Runs one RPC request with a deadline; whatever it throws passes the RPC
 * boundary (`fromRpc`). A deadline that passes is a node failure.
 */
export const rpcRequest = async <T>(
  what: string,
  request: () => Promise<T>,
  timeoutMs = 15_000,
): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      request(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new TransientRpcError(`${what}: no answer within ${timeoutMs} ms`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    throw fromRpc(error, what);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Is this failure transient (retry for as long as it takes) rather than the
 * handler's (counts toward the attempt limit)? Review 9 R2: ONE classifier
 * with the HTTP side - exactly `isInfrastructureError`
 * (common/errors/infrastructure-errors.ts): a `TransientError` (the RPC
 * boundary, "node behind"), the state store, or a Postgres that could not
 * do the statement (connection, statement timeout 57014, pg's client-side
 * query timeout, resources, deadlock, lock not available), anywhere in the
 * error's cause chain. As found the pollers had their own, narrower list
 * (no 57014): a slow database parked healthy events. Loaded lazily: that
 * module imports TransientError from here.
 */
export const isTransientError = (error: unknown): boolean => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { isInfrastructureError } = require('../errors/infrastructure-errors') as typeof import('../errors/infrastructure-errors');
  return isInfrastructureError(error);
};

/**
 * An error text without URLs. ethers puts the request URL into its error
 * messages, and CHAIN_RPC_URL_* may carry an API key: such a text must not
 * reach poller_dead_letter (served to operators over HTTP), logs or an HTTP
 * answer as it is. Review 4 U21 (W1 H2): first the one redactor
 * (`core/log/redact`: configured secret values, key parameters), then every
 * URL becomes `<url>`.
 */
export const redactUrls = (text: string): string =>
  // review 5 V2 (WB-handoff H2): the linear URL scanner of core/log/redact,
  // not a regular expression (the former one was quadratic on long input)
  mapUrls(redactText(text), () => '<url>');

export type DeadLetterStatus = 'retrying' | 'parked' | 'resolved';

export interface PollerEvent<T> {
  /** unique per event and poller, e.g. `<tx hash>:<log index>` */
  key: string;
  blockNumber: number;
  txHash?: string;
  logIndex?: number;
  /** what is needed to apply the event again later (JSON) */
  payload: unknown;
  item: T;
}

export interface DeadLetterState {
  status: DeadLetterStatus;
  attempts: number;
  nextAttemptAt: Date;
}

/** The persistence a round needs; `PollerDeadLetterDao` bound to one poller. */
export interface DeadLetterStore {
  find(keys: string[]): Promise<Map<string, DeadLetterState>>;
  /**
   * One more failure. A transient one (`options.transient`) is retried after
   * a backoff but is not an attempt: it never parks the event.
   */
  recordFailure(
    event: PollerEvent<unknown>,
    error: string,
    options?: { transient?: boolean },
  ): Promise<{
    attempts: number;
    status: DeadLetterStatus;
    id: string;
    /** transient failures so far (including this one) */
    transientFailures?: number;
  }>;
  /**
   * The events were applied; each row is resolved only while its block is
   * at most the event's (review 10 T2: compare-and-set, a newer deferral of
   * the same key survives).
   */
  resolve(applied: { key: string; block: number }[]): Promise<void>;
}

export interface RoundLogger {
  error(message: string): void;
  warn(message: string): void;
}

export type Disposition = 'apply' | 'wait' | 'skip';

/** What a round does with an event, given its dead-letter row (if any). */
export const dispositionOf = (
  state: DeadLetterState | undefined,
  now: Date,
): Disposition => {
  if (!state || state.status === 'resolved') return 'apply';
  if (state.status === 'parked') return 'skip';
  return state.nextAttemptAt.getTime() <= now.getTime() ? 'apply' : 'wait';
};

/** Delay before attempt `attempts + 1`: 1 s, 2 s, 4 s, … capped. */
export const retryBackoffMs = (attempts: number, maxBackoffMs: number) =>
  Math.min(maxBackoffMs, 1000 * 2 ** Math.max(0, attempts - 1));

/** The last block a poller may record as done after a round. */
export const progressAfterRound = (toBlock: number, blocked: number[]) =>
  blocked.length > 0 ? Math.min(...blocked) - 1 : toBlock;

export interface RoundResult<T> {
  /** blocks of events that are neither applied nor parked */
  blocked: number[];
  applied: PollerEvent<T>[];
  /** parked in this round */
  parked: PollerEvent<T>[];
  /**
   * failed transiently in this round for the `stallAfter`-th time or more:
   * not parked, reported at error level (S7d)
   */
  stalled: PollerEvent<T>[];
}

/** EVENT_POLLER_STALL_ALERT_AFTER when a caller passes none. */
export const DEFAULT_STALL_ALERT_AFTER = 30;

/**
 * Applies the events of one block range. Never throws for an event's error:
 * the event is recorded as failed (or parked) and its block reported as
 * blocked. A failure of the dead-letter store itself is thrown (the poller
 * then does not move at all, which is the safe direction).
 */
export const applyRound = async <T>(
  events: PollerEvent<T>[],
  apply: (event: PollerEvent<T>) => Promise<void>,
  store: DeadLetterStore,
  options: {
    concurrency: number;
    logger: RoundLogger;
    label: string;
    now?: () => Date;
    /** transient failures of one event after which it is reported as stalled */
    stallAfter?: number;
  },
): Promise<RoundResult<T>> => {
  const now = options.now ?? (() => new Date());
  const stallAfter = options.stallAfter ?? DEFAULT_STALL_ALERT_AFTER;
  const states = await store.find(events.map((e) => e.key));
  const result: RoundResult<T> = { blocked: [], applied: [], parked: [], stalled: [] };
  const toApply: PollerEvent<T>[] = [];
  for (const event of events) {
    const disposition = dispositionOf(states.get(event.key), now());
    if (disposition === 'apply') toApply.push(event);
    else if (disposition === 'wait') result.blocked.push(event.blockNumber);
  }

  const failures: { event: PollerEvent<T>; error: string; transient: boolean }[] = [];
  for (let i = 0; i < toApply.length; i += options.concurrency) {
    // V9 (review 5): a run told to stop (lock lost, watchdog) applies no
    // further event and records nothing: the run that replaced it does
    assertRunActive(`${options.label}: applying events`);
    let lockLost: unknown;
    await Promise.all(
      toApply.slice(i, i + options.concurrency).map(async (event) => {
        try {
          await apply(event);
          result.applied.push(event);
        } catch (err) {
          if (err instanceof JobLockLostError) {
            lockLost = err;
            return;
          }
          failures.push({
            event,
            error: redactUrls(`${err?.message ?? err}`),
            transient: isTransientError(err),
          });
        }
      }),
    );
    if (lockLost) throw lockLost;
  }
  assertRunActive(`${options.label}: recording failures`);

  for (const { event, error, transient } of failures) {
    const recorded = await store.recordFailure(event, error, { transient });
    if (transient && (recorded.transientFailures ?? 0) >= stallAfter) {
      result.blocked.push(event.blockNumber);
      result.stalled.push(event);
      options.logger.error(
        `${options.label}: STALLED event ${event.key} (block ${event.blockNumber}): ${recorded.transientFailures} ` +
          `transient failures (RPC endpoint / network / database) in a row; it is not parked and the poller ` +
          `does not move past block ${event.blockNumber - 1} until it is applied. Check the RPC endpoint. ` +
          `poller_dead_letter id ${recorded.id} shows stalled = true. Last error: ${error}`,
      );
    } else if (transient) {
      result.blocked.push(event.blockNumber);
      options.logger.warn(
        `${options.label}: event ${event.key} (block ${event.blockNumber}) failed on the RPC endpoint / network, ` +
          `retried until it recovers (not counted): ${error}`,
      );
    } else if (recorded.status === 'parked') {
      result.parked.push(event);
      options.logger.error(
        `${options.label}: PARKED event ${event.key} (block ${event.blockNumber}) after ${recorded.attempts} failed attempts; ` +
          `the poller moves on without it. Last error: ${error}. ` +
          `See poller_dead_letter id ${recorded.id} (GET api/v3/orders/event-poller/dead-letters); re-queue it with ` +
          `UPDATE poller_dead_letter SET status = 'retrying', attempts = 0, next_attempt_at = now() WHERE id = ${recorded.id};`,
      );
    } else {
      result.blocked.push(event.blockNumber);
      options.logger.warn(
        `${options.label}: event ${event.key} (block ${event.blockNumber}) failed, attempt ${recorded.attempts}: ${error}`,
      );
    }
  }

  const resolvedBefore = result.applied
    .filter((e) => states.has(e.key))
    .map((e) => ({ key: e.key, block: e.blockNumber }));
  if (resolvedBefore.length > 0) {
    await store.resolve(resolvedBefore);
  }
  return result;
};
