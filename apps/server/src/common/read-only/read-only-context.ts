import { AsyncLocalStorage } from 'async_hooks';
import { Logger } from '@nestjs/common';
import {
  ReadOnlyGuardMode,
  readOnlyGuardMode,
} from '@/configuration/read-only-guard';
import { HttpSafety } from '@/common/decorators/http-safety.decorator';
import { SqlEffect } from './sql-statement';
import { RedisEffect } from './redis-command';

/**
 * Runtime read-only guard (third review T3). A GET handler declares what it
 * writes (`@ReadOnly()`: nothing; `@Refreshes('why', { tables, redisKeys,
 * maxRows })`: that much). While the handler runs, and in every piece of
 * work it starts (promises, `inBackground(...)`, timers: AsyncLocalStorage
 * follows them), each SQL statement (common/read-only/install.ts, a
 * Sequelize hook) and each Redis command (a wrapper of ioredis'
 * sendCommand, the path of every command of the cache, bull and any other
 * ioredis client) is checked against the declaration. A write outside it is
 * refused (READ_ONLY_GUARD=throw) or logged (log).
 *
 * The one write every GET may do, without declaring it:
 */
export const DEFAULT_ALLOWED_WRITES = [
  {
    what: 'cache population',
    via: 'CacheService.setCache(key, value, ttl)',
    rule: 'one SET with EX/PX or SETEX of exactly the key setCache was called with (it always has a TTL)',
  },
] as const;

export type WritePolicy = {
  /** `Controller.method`, for the messages */
  handler: string;
  kind: HttpSafety['kind'];
  tables: ReadonlySet<string>;
  redisKeys: readonly RegExp[];
  maxRows: number;
};

export type RequestScope = {
  policy: WritePolicy;
  mode: ReadOnlyGuardMode;
  /** rows written so far (allowed writes) */
  rows: number;
  /** one entry per refused / logged write target */
  violations: string[];
  /** the handler has answered; later writes come from background work */
  responded: boolean;
};

type Frame = { scope: RequestScope; cacheFillKey?: string };

const storage = new AsyncLocalStorage<Frame>();
const logger = new Logger('ReadOnlyGuard');

/** Every violation of this process (newest last, at most 500), for tests. */
export const recordedViolations: string[] = [];

export class ReadOnlyViolation extends Error {
  readonly readOnlyViolation = true;
}

export const policyFor = (
  safety: HttpSafety,
  handler: string,
): WritePolicy => ({
  handler,
  kind: safety.kind,
  tables: new Set(
    safety.kind === 'refreshes'
      ? (safety.writes?.tables ?? []).map((t) => t.toLowerCase())
      : [],
  ),
  redisKeys:
    safety.kind === 'refreshes' ? [...(safety.writes?.redisKeys ?? [])] : [],
  maxRows: safety.kind === 'refreshes' ? (safety.writes?.maxRows ?? 0) : 0,
});

/**
 * Runs `fn` (and everything it starts) under the policy. Mode `off` runs it
 * unchanged.
 */
export const runUnderPolicy = <T>(
  policy: WritePolicy,
  fn: (scope: RequestScope | undefined) => T,
  mode: ReadOnlyGuardMode = readOnlyGuardMode(),
): T => {
  if (mode === 'off') return fn(undefined);
  const scope: RequestScope = {
    policy,
    mode,
    rows: 0,
    violations: [],
    responded: false,
  };
  return storage.run({ scope }, () => fn(scope));
};

/** The policy the current code runs under, if any. */
export const currentScope = (): RequestScope | undefined =>
  storage.getStore()?.scope;

/**
 * Marks `fn`'s Redis writes as cache population of `key`
 * (CacheService.setCache only; see DEFAULT_ALLOWED_WRITES).
 */
export const runAsCachePopulation = <T>(key: string, fn: () => T): T => {
  const frame = storage.getStore();
  if (!frame) return fn();
  return storage.run({ scope: frame.scope, cacheFillKey: key }, fn);
};

const violation = (
  scope: RequestScope,
  what: string,
  detail: string,
): ReadOnlyViolation | undefined => {
  const when = scope.responded ? ' (background work after the response)' : '';
  const message = `READ_ONLY_GUARD ${scope.mode}: ${scope.policy.kind} handler ${scope.policy.handler} ${what}${when}: ${detail}`;
  if (!scope.violations.includes(what)) scope.violations.push(what);
  recordedViolations.push(message);
  if (recordedViolations.length > 500) recordedViolations.shift();
  logger.error(message);
  return scope.mode === 'throw' ? new ReadOnlyViolation(message) : undefined;
};

const short = (text: string) =>
  text.replace(/\s+/g, ' ').slice(0, 300);

/** Before a SQL statement runs: the error to fail it with, if any. */
export const checkSqlWrite = (
  effect: SqlEffect,
  sql: string,
): ReadOnlyViolation | undefined => {
  const scope = currentScope();
  if (!scope || !effect.write) return undefined;
  const refused = effect.tables.filter((t) => !scope.policy.tables.has(t));
  if (refused.length) {
    return violation(
      scope,
      `wrote table ${refused.join(', ')} (${effect.verb})`,
      short(sql),
    );
  }
  if (scope.rows >= scope.policy.maxRows) {
    return violation(
      scope,
      `wrote more than maxRows=${scope.policy.maxRows} rows`,
      short(sql),
    );
  }
  return undefined;
};

/** After an allowed SQL write: count its rows against maxRows. */
export const countSqlRows = (
  rows: number,
  sql: string,
): ReadOnlyViolation | undefined => {
  const scope = currentScope();
  if (!scope) return undefined;
  scope.rows += rows;
  if (scope.rows > scope.policy.maxRows) {
    return violation(
      scope,
      `wrote more than maxRows=${scope.policy.maxRows} rows`,
      `${scope.rows} rows after: ${short(sql)}`,
    );
  }
  return undefined;
};

/** Before a model write (second layer, names the model). */
export const checkModelWrite = (
  table: string,
  operation: string,
): ReadOnlyViolation | undefined => {
  const scope = currentScope();
  if (!scope) return undefined;
  if (scope.policy.tables.has(table.toLowerCase())) return undefined;
  return violation(
    scope,
    `wrote table ${table.toLowerCase()} (${operation})`,
    `model ${operation} on ${table}`,
  );
};

/** Before a Redis command runs: the error to fail it with, if any. */
export const checkRedisWrite = (
  effect: RedisEffect,
): ReadOnlyViolation | undefined => {
  const frame = storage.getStore();
  if (!frame || !effect.write) return undefined;
  const { scope, cacheFillKey } = frame;
  const isCacheFill =
    cacheFillKey !== undefined &&
    effect.ttl &&
    (effect.command === 'set' || effect.command === 'setex' || effect.command === 'psetex') &&
    effect.keys.length === 1 &&
    (effect.keys[0] === cacheFillKey || effect.keys[0].endsWith(cacheFillKey));
  if (isCacheFill) return undefined;
  const refused = effect.keys.filter(
    (k) => !scope.policy.redisKeys.some((re) => re.test(k)),
  );
  if (refused.length === 0) return undefined;
  return violation(
    scope,
    `wrote Redis key ${refused.join(', ')} (${effect.command.toUpperCase()})`,
    `${effect.command} ${effect.keys.join(' ')}`,
  );
};
