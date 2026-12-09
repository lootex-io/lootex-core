import { createRequire } from 'module';
import { Sequelize } from 'sequelize';
import { classifySql } from './sql-statement';
import { classifyRedis } from './redis-command';
import {
  checkModelWrite,
  checkRedisWrite,
  checkSqlWrite,
  countSqlRows,
  currentScope,
} from './read-only-context';

const INSTALLED = Symbol.for('lootex.readOnlyGuard');

/** Rows a Sequelize query result reports (1 when it does not say). */
export const rowsOf = (result: unknown): number => {
  if (typeof result === 'number') return result;
  if (Array.isArray(result)) {
    const [first, second] = result as unknown[];
    if (typeof second === 'number') return second;
    const meta = second as { rowCount?: unknown } | undefined;
    if (meta && typeof meta.rowCount === 'number') return meta.rowCount;
    if (typeof first === 'number') return first;
    if (Array.isArray(first)) return first.length;
    return result.length || 1;
  }
  return 1;
};

const MODEL_HOOKS = [
  'beforeCreate',
  'beforeBulkCreate',
  'beforeUpdate',
  'beforeBulkUpdate',
  'beforeDestroy',
  'beforeBulkDestroy',
  'beforeUpsert',
  'beforeRestore',
  'beforeBulkRestore',
] as const;

const tableOf = (model: any): string | undefined => {
  const name = model?.getTableName?.();
  if (!name) return undefined;
  return typeof name === 'string' ? name : name.tableName;
};

/**
 * Checks every statement this Sequelize instance runs while a read-only
 * policy is active (common/read-only/read-only-context.ts):
 *  1. `beforeQuery` wraps the query's `run`, which sees the final SQL of
 *     every statement (models, query interface, `sequelize.query`, the
 *     temporary function of findOrCreate): a write outside the policy fails
 *     before it reaches Postgres; rows written are counted afterwards;
 *  2. model hooks (create / update / destroy / upsert / bulk* / restore,
 *     and save through create / update) refuse the write before any SQL is
 *     built and name the model.
 * Idempotent.
 */
export const installSequelizeReadOnlyGuard = <S extends Sequelize>(
  sequelize: S,
): S => {
  const marked = sequelize as unknown as Record<symbol, boolean>;
  if (marked[INSTALLED]) return sequelize;
  marked[INSTALLED] = true;

  sequelize.addHook('beforeQuery', (_options: unknown, query: any) => {
    if (!currentScope() || typeof query?.run !== 'function') return;
    const run = query.run;
    query.run = async function (sql: string, parameters: unknown) {
      const effect = classifySql(sql);
      if (!effect.write) return run.call(this, sql, parameters);
      const refused = checkSqlWrite(effect, sql);
      if (refused) throw refused;
      const result = await run.call(this, sql, parameters);
      const over = countSqlRows(rowsOf(result), sql);
      // inside a transaction this rolls the statement back
      if (over) throw over;
      return result;
    };
  });

  for (const hook of MODEL_HOOKS) {
    sequelize.addHook(hook as any, (first: any, second: any) => {
      if (!currentScope()) return;
      // instance hooks: (instance, options); bulk hooks: (options) or (instances, options)
      const options = (second ?? first) as { model?: unknown } | undefined;
      const model =
        options?.model ??
        (Array.isArray(first) ? first[0]?.constructor : first?.constructor);
      const table = tableOf(model);
      if (!table) return;
      const refused = checkModelWrite(table, hook.replace(/^before/, ''));
      if (refused) throw refused;
    });
  }
  return sequelize;
};

type RedisPrototype = {
  sendCommand: (command: any, stream?: unknown) => unknown;
  [INSTALLED]?: boolean;
};

/**
 * Wraps `sendCommand` of an ioredis prototype: every command of every client
 * of that ioredis copy (the cache store's, bull's) passes through it, MULTI
 * and pipelines included. A refused write is rejected the way ioredis
 * rejects a command on a closed connection.
 */
export const installRedisReadOnlyGuard = (proto: RedisPrototype | undefined) => {
  if (!proto || typeof proto.sendCommand !== 'function' || proto[INSTALLED]) {
    return false;
  }
  const send = proto.sendCommand;
  proto.sendCommand = function (command: any, stream?: unknown) {
    if (currentScope() && command?.name) {
      const refused = checkRedisWrite(
        classifyRedis(String(command.name), command.args ?? []),
      );
      if (refused) {
        command.reject(refused);
        return command.promise;
      }
    }
    return send.call(this, command, stream);
  };
  proto[INSTALLED] = true;
  return true;
};

/** The prototype in the chain of `client` that defines sendCommand. */
export const sendCommandOwner = (client: unknown): RedisPrototype | undefined => {
  let proto = client ? Object.getPrototypeOf(client) : undefined;
  while (proto && proto !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(proto, 'sendCommand')) {
      return proto;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
};

/**
 * Every copy of ioredis the server loads: bull's and the cache store's
 * (they are different major versions), and a top-level one if present.
 */
export const ioredisPrototypes = (): RedisPrototype[] => {
  const found: RedisPrototype[] = [];
  const tryFrom = (load: () => any) => {
    try {
      const mod = load();
      const Redis = mod?.default ?? mod;
      if (Redis?.prototype && !found.includes(Redis.prototype)) {
        found.push(Redis.prototype);
      }
    } catch {
      // not installed in this layout
    }
  };
  tryFrom(() => createRequire(require.resolve('bull'))('ioredis'));
  tryFrom(() =>
    createRequire(require.resolve('cache-manager-ioredis'))('ioredis'),
  );
  tryFrom(() => require('ioredis'));
  return found;
};

/** Installs the Redis wrapper on every ioredis copy found; how many. */
export const installRedisGuardEverywhere = (clients: unknown[] = []) => {
  let installed = 0;
  for (const proto of [
    ...ioredisPrototypes(),
    ...clients.map(sendCommandOwner),
  ]) {
    if (installRedisReadOnlyGuard(proto)) installed++;
  }
  return installed;
};
