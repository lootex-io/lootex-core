/**
 * Review 8, class A rule A1: the ONE place the Postgres (Sequelize) client
 * of a process is configured (core/clients/clients.a1.spec.ts fails on
 * `new Sequelize(` or `SequelizeModule.forRoot*` anywhere else).
 *
 * Fail-fast settings and the worst case they give a request:
 *   - connect:   POSTGRES_CONNECT_TIMEOUT_MS (pg `connectionTimeoutMillis`)
 *                for a Postgres that does not answer the TCP handshake; a
 *                refused connection fails at once;
 *   - pool:      a request waits at most POSTGRES_POOL_ACQUIRE_MS for a free
 *                connection (as found 60 s);
 *   - statement: POSTGRES_STATEMENT_TIMEOUT_MS server side (`statement_timeout`)
 *                and the same plus a margin client side (pg `query_timeout`,
 *                for a server that stopped answering), so no query holds a
 *                connection of the pool for ever.
 * Long maintenance (migrations, the startup repair / sweep jobs) runs its
 * own statements in batches far below the statement bound.
 */

export const POSTGRES_CONNECT_TIMEOUT_MS = 5_000;
export const POSTGRES_POOL_ACQUIRE_MS = 10_000;
export const POSTGRES_STATEMENT_TIMEOUT_MS = 30_000;

/**
 * POSTGRES_STATEMENT_TIMEOUT_MS (configs/.env.example): a whole number of
 * milliseconds, default 30000; 0 turns both statement bounds off (an
 * operator running a one-off heavy task). Anything else is a boot error.
 */
export const statementTimeoutMs = (raw: unknown): number => {
  const text = `${raw ?? ''}`.trim();
  if (text === '') return POSTGRES_STATEMENT_TIMEOUT_MS;
  if (!/^\d+$/.test(text)) {
    throw new Error(
      `POSTGRES_STATEMENT_TIMEOUT_MS must be a whole number of milliseconds (got "${text}")`,
    );
  }
  return Number(text);
};

export interface PostgresPoolOptions {
  dbPoolMax?: number;
  dbPoolMin?: number;
  dbPoolAcquire?: number;
  dbPoolIdle?: number;
}

/** Sequelize options of the app's connection (SequelizeModule.forRootAsync, core.module.ts). */
export const sequelizeOptions = (
  get: (key: string) => any,
  pool: PostgresPoolOptions = {},
  models: any[] = [],
) => {
  const statementMs = statementTimeoutMs(get('POSTGRES_STATEMENT_TIMEOUT_MS'));
  return {
    dialect: get('POSTGRES_DIALECT'),
    port: get('POSTGRES_PORT'),
    host: get('POSTGRES_HOST'),
    username: get('POSTGRES_USERNAME'),
    password: get('POSTGRES_PASSWORD'),
    database: get('POSTGRES_DATABASE'),
    pool: {
      max: pool.dbPoolMax ?? 16,
      min: pool.dbPoolMin ?? 0,
      acquire: pool.dbPoolAcquire ?? POSTGRES_POOL_ACQUIRE_MS,
      idle: pool.dbPoolIdle ?? 10_000,
    },
    logging: false,
    dialectOptions: {
      // Sequelize renders bound values for standard_conforming_strings=on
      // (the Postgres default); pin it so a role / database setting can not
      // change how a value is quoted (third review T1)
      options: `-c standard_conforming_strings=on -c statement_timeout=${statementMs}`,
      connectionTimeoutMillis: POSTGRES_CONNECT_TIMEOUT_MS,
      // client side: the server bound plus a margin (a server that stopped answering)
      ...(statementMs > 0 ? { query_timeout: statementMs + 5_000 } : {}),
    },
    models,
  };
};
