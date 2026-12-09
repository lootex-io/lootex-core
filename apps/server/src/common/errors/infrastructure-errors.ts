/**
 * Review 8, class rule A2: an INFRASTRUCTURE error is an error of a service
 * the server depends on - the state store (Redis), the RPC endpoint,
 * Postgres - that could not do what it was asked. It says nothing about an
 * order, a collection, a signature or a user, so it is never converted into
 * a domain verdict: a `catch` on a decision / derived-data path that sees one
 * rethrows it (the request answers 503 + Retry-After, a poller retries).
 * It never writes state, nulls a derived pointer, caches a negative / "none"
 * or returns a success value.
 *
 * The types (reused, not redefined):
 *   - StateStoreUnavailableError (common/cache/redis-errors.ts) and any raw
 *     Redis client failure (`isRedisUnavailable`);
 *   - TransientError / TransientRpcError (common/utils/poller-retry.ts): a
 *     failure of the RPC node or network, raised only at the RPC boundary
 *     (`rpcRequest` / `fromRpc`), or "the node is behind the required block";
 *   - a Postgres connection / timeout / resource failure (Sequelize
 *     ConnectionError family, TimeoutError, the SQLSTATEs below).
 *
 * `isInfrastructureError(e)` looks at the error and everything it wraps
 * (`cause`, ethers' `error`, Sequelize's `parent` / `original`), by TYPE and
 * code - never by message text.
 *
 * The static guard `infrastructure-catch.a2.spec.ts` (this folder) rejects a
 * catch on a decision path that does not let these errors through.
 * Model: specs/OrderLifecycle.tla S10_InfraErrorChangesNothing
 * ("infraNoVerdict"); verification/invariants.md S10.
 */
import { ServiceUnavailableException } from '@nestjs/common';
import {
  BaseError,
  ConnectionError,
  DatabaseError,
  TimeoutError as SequelizeTimeoutError,
} from 'sequelize';
import { ethers } from 'ethers';
import {
  STATE_STORE_RETRY_AFTER_SECONDS,
  StateStoreUnavailableError,
  isRedisUnavailable,
} from '@/common/cache/redis-errors';
import { TransientError, TransientRpcError } from '@/common/utils/poller-retry';

export { StateStoreUnavailableError, TransientError, TransientRpcError };

/** seconds a client is told to wait after a 503 for an infrastructure failure */
export const INFRASTRUCTURE_RETRY_AFTER_SECONDS = STATE_STORE_RETRY_AFTER_SECONDS;

/**
 * SQLSTATEs of a Postgres that could not do the statement for a reason of
 * its own (not the statement's): connection exceptions (08), insufficient
 * resources (53), operator intervention (57: query cancelled by
 * statement_timeout, admin shutdown, crash), serialization failure /
 * deadlock (40001, 40P01), lock not available (55P03).
 */
const POSTGRES_UNAVAILABLE_SQLSTATE = /^(08|53|57)|^(40001|40P01|55P03)$/;

const sqlState = (e: any): string =>
  `${e?.parent?.code ?? e?.original?.code ?? e?.code ?? ''}`;

/**
 * Review 9 R2: node-postgres' own client-side timeout (pg `query_timeout`,
 * set by core/clients/postgres-client.ts to the statement timeout plus a
 * margin) rejects with a plain `Error('Query read timeout')` - no SQLSTATE,
 * no type of its own. It is recognised only as the exact message of the
 * error Sequelize wrapped (`parent`), never by a substring of any text.
 */
const isPgClientQueryTimeout = (e: unknown): boolean =>
  !!e && typeof e === 'object' && (e as Error).message === 'Query read timeout' && !(e as { code?: unknown }).code;

/** Is this Postgres (Sequelize / node-postgres) error the database's, not the statement's? */
export const isPostgresUnavailable = (e: unknown): boolean => {
  if (!e || typeof e !== 'object') return false;
  if (e instanceof ConnectionError) return true;
  if (e instanceof SequelizeTimeoutError) return true;
  if (e instanceof DatabaseError || e instanceof BaseError) {
    return POSTGRES_UNAVAILABLE_SQLSTATE.test(sqlState(e)) || isPgClientQueryTimeout((e as any).parent ?? (e as any).original);
  }
  // a node-postgres error that did not pass through Sequelize: it has a
  // five-character SQLSTATE `code` and a `severity`
  const raw = e as { code?: unknown; severity?: unknown };
  return (
    typeof raw.severity === 'string' &&
    typeof raw.code === 'string' &&
    /^[0-9A-Z]{5}$/.test(raw.code) &&
    POSTGRES_UNAVAILABLE_SQLSTATE.test(raw.code)
  );
};

/** Every error an error wraps (`cause`, ethers' `error`, Sequelize's `parent`). */
export const errorChain = (error: unknown): any[] => {
  const seen: any[] = [];
  const queue: any[] = [error];
  while (queue.length > 0 && seen.length < 12) {
    const e = queue.shift();
    if (!e || typeof e !== 'object' || seen.includes(e)) continue;
    seen.push(e);
    queue.push(e.cause, e.error, e.parent, e.original, e.info?.error);
  }
  return seen;
};

/**
 * Is this (or anything it wraps) an infrastructure error: the state store,
 * the RPC endpoint or Postgres could not do what it was asked? By type and
 * code only.
 */
export const isInfrastructureError = (error: unknown): boolean =>
  errorChain(error).some(
    (e) =>
      e instanceof StateStoreUnavailableError ||
      e instanceof TransientError ||
      e instanceof InfrastructureUnavailableError ||
      isRedisUnavailable(e) ||
      isPostgresUnavailable(e),
  );

// ethers v5 / v6 codes of a failed request and node / undici socket codes
const UNREACHABLE_CODES = new Set([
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

/**
 * For a raw RPC client error (ethers or viem, not passed through
 * `rpcRequest`): could the endpoint not be reached / did it fail as a
 * service (network, timeout, HTTP 429 / 5xx)? Narrower than
 * `isNodeFailure` (common/utils/poller-retry.ts): a call that the node
 * answered - a revert, an empty answer from an address without code - is
 * NOT unreachable. An infrastructure error for A2.
 */
export const isRpcUnreachable = (error: unknown): boolean =>
  errorChain(error).some((e) => {
    if (e instanceof TransientError) return true;
    if (UNREACHABLE_CODES.has(`${e.code}`)) return true;
    const status = Number(e.status ?? e.statusCode);
    if (status === 429 || (status >= 500 && status < 600)) return true;
    // viem: a request that timed out / an HTTP request that failed
    return e.name === 'TimeoutError' || (e.name === 'HttpRequestError' && !Number.isFinite(status));
  });

/**
 * Rethrows an infrastructure error; returns for anything else. The first
 * statement of a catch on a decision path that goes on to decide something
 * from the failure (the A2 guard recognises this call).
 */
export function rethrowInfrastructure(error: unknown): void {
  if (isInfrastructureError(error)) throw error;
}

/**
 * The HTTP answer to an infrastructure failure on a request path: 503 with
 * Retry-After (the exception filter sends `retryAfterSeconds` as the header,
 * like StateStoreUnavailableError). The detail is for the log only.
 */
export class InfrastructureUnavailableError extends ServiceUnavailableException {
  readonly infrastructureUnavailable = true;
  readonly retryAfterSeconds = INFRASTRUCTURE_RETRY_AFTER_SECONDS;

  constructor(operation: string, cause?: unknown) {
    super('Temporarily unavailable; try again shortly', {
      cause: new Error(
        `${operation}: ${`${(cause as Error)?.name ?? 'Error'}: ${(cause as Error)?.message ?? cause}`.slice(0, 300)}`,
      ),
    });
  }
}

/**
 * For a request path: an infrastructure error becomes a 503 with
 * Retry-After (a StateStoreUnavailableError already is one); anything else is
 * returned unchanged. `throw asUnavailable('what', e)`.
 */
export const asUnavailable = (operation: string, error: unknown): unknown => {
  if (!isInfrastructureError(error)) return error;
  if (
    error instanceof StateStoreUnavailableError ||
    error instanceof InfrastructureUnavailableError
  ) {
    return error;
  }
  return new InfrastructureUnavailableError(operation, error);
};

/**
 * Review 8 Z15: did the CONTRACT refuse an eth_call (a revert: the
 * contract's answer), as opposed to the node / a gateway failing? Only:
 *   - a JSON-RPC error with code 3 (the standard "execution reverted" code,
 *     which carries the revert data), anywhere in the error chain, also when
 *     it is only in the HTTP body ethers keeps;
 *   - an ethers CALL_EXCEPTION with revert data (more than "0x");
 *   - a node message that STARTS with "execution reverted" (geth / anvil /
 *     erigon for a revert without data), in the error chain or in the
 *     JSON-RPC error of the body.
 * A text that merely contains "revert" somewhere (a gateway's "502: upstream
 * reverted to backup", a proxy's error page) is NOT a revert: it is the
 * node's failure (transient). As found any text containing "revert" was the
 * contract's answer, and a revert is final at once (Y9): a gateway error read
 * a burned owner and invalidated a listing for good.
 */
export const isContractRevert = (error: unknown): boolean => {
  const chain = errorChain(error);
  const saidRevert = (message: unknown) =>
    typeof message === 'string' && /^\s*execution reverted\b/i.test(message);
  for (const e of chain) {
    if (e instanceof TransientError) return false;
    if (e.code === 3) return true;
    if (
      e.code === ethers.utils.Logger.errors.CALL_EXCEPTION &&
      typeof e.data === 'string' &&
      /^0x[0-9a-f]{2,}$/i.test(e.data) &&
      e.data.length > 2
    ) {
      return true;
    }
  }
  for (const e of chain) {
    // the JSON-RPC error answer, as ethers keeps the HTTP body
    if (typeof e.body === 'string') {
      const rpcError = parseRpcError(e.body);
      if (rpcError && (rpcError.code === 3 || saidRevert(rpcError.message))) return true;
    }
    // what the node said, not ethers' own summary of it (ethers' message of
    // a CALL_EXCEPTION always mentions "revert")
    if (e.code !== ethers.utils.Logger.errors.CALL_EXCEPTION && saidRevert(e.message)) {
      return true;
    }
  }
  // ethers' CALL_EXCEPTION with the node's reason kept in `reason`
  return chain.some(
    (e) =>
      e.code === ethers.utils.Logger.errors.CALL_EXCEPTION &&
      saidRevert(e.error?.message ?? e.error?.error?.message),
  );
};

const parseRpcError = (body: string): { code?: unknown; message?: unknown } | null => {
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object'
      ? parsed.error
      : null;
  } catch {
    return null;
  }
};
