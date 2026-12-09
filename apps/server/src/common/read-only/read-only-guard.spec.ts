/**
 * Runtime read-only guard (third review T3): a GET handler writes only what
 * its @ReadOnly / @Refreshes declaration allows; the check runs through Nest
 * (global interceptor), a real Sequelize instance (hook; the Postgres
 * connection is a fake that records the SQL) and an ioredis-shaped client.
 * RED: with READ_ONLY_GUARD=off (the baseline: no guard) the refused writes
 * go through and the "refused" cases fail.
 */
import { Controller, Get, INestApplication, Logger } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { listenLocal } from '@/test-support/http';
import { Column, Model, Sequelize, Table } from 'sequelize-typescript';
import {
  ReadOnly,
  Refreshes,
} from '@/common/decorators/http-safety.decorator';
import { CacheService } from '@/common/cache/cache.service';
import { inBackground } from '@/common/utils/background';
import { classifySql } from './sql-statement';
import { classifyRedis } from './redis-command';
import {
  installRedisReadOnlyGuard,
  installSequelizeReadOnlyGuard,
  ioredisPrototypes,
} from './install';
import { recordedViolations } from './read-only-context';
import { ReadOnlyInterceptor } from './read-only.interceptor';
import { readOnlyGuardMode } from '@/configuration/read-only-guard';

@Table({ tableName: 'ro_thing', timestamps: false })
class Thing extends Model {
  @Column
  name: string;
}

@Table({ tableName: 'ro_other', timestamps: false })
class Other extends Model {
  @Column
  name: string;
}

/** The Postgres side: records every statement, answers like Postgres. */
const executed: string[] = [];
let updateRowCount = 1;
const fakeConnection = {
  query(sql: string, params: unknown, cb?: (e: Error | null, r: unknown) => void) {
    const done = (typeof params === 'function' ? params : cb) as (
      e: Error | null,
      r: unknown,
    ) => void;
    executed.push(sql);
    let result: { rows: unknown[]; rowCount: number };
    if (/^\s*SELECT/i.test(sql)) result = { rows: [], rowCount: 0 };
    else if (/INSERT/i.test(sql)) result = { rows: [{ id: 1, name: 'x' }], rowCount: 1 };
    else if (/^\s*UPDATE/i.test(sql)) result = { rows: [], rowCount: updateRowCount };
    else result = { rows: [], rowCount: 0 };
    setImmediate(() => done(null, result));
  },
};

/** The Redis side: an ioredis-shaped client whose prototype the guard wraps. */
type Cmd = { name: string; args: unknown[]; promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: Error) => void };
const redisSent: string[] = [];
class FakeRedis {
  sendCommand(command: Cmd) {
    redisSent.push(`${command.name} ${command.args.join(' ')}`);
    command.resolve(command.name === 'ping' ? 'PONG' : 'OK');
    return command.promise;
  }
  call(name: string, ...args: unknown[]) {
    let resolve: (v: unknown) => void;
    let reject: (e: Error) => void;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return this.sendCommand({ name, args, promise, resolve, reject });
  }
  setex(key: string, ttl: number, value: string) {
    return this.call('setex', key, ttl, value);
  }
  set(...args: unknown[]) {
    return this.call('set', ...args);
  }
  get(key: string) {
    return this.call('get', key);
  }
  ping() {
    return this.call('ping');
  }
}
const redis = new FakeRedis();
const cacheManager = {
  store: { getClient: () => redis },
  get: (key: string) => redis.get(key),
  set: (key: string, value: unknown, opts: { ttl: number }) =>
    redis.setex(key, opts.ttl, JSON.stringify(value)),
  del: (key: string) => redis.call('del', key),
};
const cache = new CacheService(cacheManager as any);
const logger = new Logger('test');

@Controller('t')
class GuardedController {
  @Get('read')
  @ReadOnly()
  async read() {
    await Thing.findAll({ where: { name: 'x' } });
    await cache.getCache('k');
    await cache.setCache('page:k', { a: 1 }, 5); // cache population
    return { ok: true };
  }

  @Get('find-or-create')
  @ReadOnly()
  async findOrCreate() {
    await Thing.findOrCreate({ where: { name: 'new' } });
    return { ok: true };
  }

  @Get('swallowed')
  @ReadOnly()
  async swallowed() {
    try {
      await Thing.create({ name: 'x' });
    } catch {
      // a handler that hides the error still fails the request
    }
    return { ok: true };
  }

  @Get('raw-sql')
  @ReadOnly()
  async rawSql() {
    await Thing.sequelize.query(
      `WITH moved AS (UPDATE ro_other SET name = 'y' RETURNING id) SELECT * FROM moved`,
    );
    return { ok: true };
  }

  @Get('redis-lock')
  @ReadOnly()
  async redisLock() {
    await redis.set('lock:x', '1', 'EX', 30, 'NX');
    return { ok: true };
  }

  @Get('background')
  @ReadOnly()
  background() {
    inBackground(
      logger,
      'test write',
      new Promise((r) => setTimeout(r, 20)).then(() => Other.create({ name: 'later' })),
    );
    return { ok: true };
  }

  @Get('refresh')
  @Refreshes('ro_thing names', { tables: ['ro_thing'], maxRows: 1 })
  async refresh() {
    await Thing.update({ name: 'y' }, { where: { name: 'x' } });
    return { ok: true };
  }

  @Get('refresh-other-table')
  @Refreshes('ro_thing names', { tables: ['ro_thing'], maxRows: 1 })
  async refreshOther() {
    await Other.update({ name: 'y' }, { where: { name: 'x' } });
    return { ok: true };
  }

  @Get('refresh-undeclared')
  @Refreshes('ro_thing names')
  async refreshUndeclared() {
    await Thing.update({ name: 'y' }, { where: { name: 'x' } });
    return { ok: true };
  }

  @Get('refresh-redis')
  @Refreshes('a lock', { tables: [], redisKeys: [/^lock:/], maxRows: 0 })
  async refreshRedis() {
    await redis.set('lock:x', '1', 'EX', 30, 'NX');
    return { ok: true };
  }
}

describe('runtime read-only guard (T3)', () => {
  let app: INestApplication;
  let url: string; // review 11 U2: the app listens on 127.0.0.1
  let sequelize: Sequelize;
  const mode = readOnlyGuardMode();

  beforeAll(async () => {
    sequelize = new Sequelize({
      dialect: 'postgres',
      host: '127.0.0.1',
      port: 1,
      database: 'none',
      username: 'none',
      logging: false,
      models: [Thing, Other],
    });
    const cm = (sequelize as any).connectionManager;
    cm.getConnection = async () => fakeConnection;
    cm.releaseConnection = () => undefined;
    installSequelizeReadOnlyGuard(sequelize);
    installRedisReadOnlyGuard(FakeRedis.prototype as any);
    const moduleRef = await Test.createTestingModule({
      controllers: [GuardedController],
      providers: [{ provide: APP_INTERCEPTOR, useClass: ReadOnlyInterceptor }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    url = await listenLocal(app);
  });

  afterAll(async () => {
    await app?.close();
    await sequelize?.close().catch(() => undefined);
  });

  beforeEach(() => {
    executed.length = 0;
    redisSent.length = 0;
    recordedViolations.length = 0;
    updateRowCount = 1;
  });

  const writes = () => executed.filter((s) => classifySql(s).write);

  it('runs in throw mode under NODE_ENV=test', () => {
    expect(mode).toBe('throw');
  });

  it('reads and cache population pass', async () => {
    await request(url).get('/t/read').expect(200, { ok: true });
    expect(executed.some((s) => /^SELECT/.test(s))).toBe(true);
    expect(redisSent).toContain('setex page:k 5 {"a":1}');
    expect(recordedViolations).toEqual([]);
  });

  it('refuses findOrCreate in a @ReadOnly GET', async () => {
    expect((await request(url).get('/t/find-or-create').expect(500)).body.statusCode).toBe(500);
    expect(writes()).toEqual([]);
    expect(recordedViolations.join('\n')).toMatch(
      /GuardedController\.findOrCreate wrote table ro_thing/,
    );
  });

  it('fails the request even when the handler swallows the refusal', async () => {
    const res = await request(url).get('/t/swallowed').expect(500);
    expect(res.body.message).toMatch(/READ_ONLY_GUARD/);
    expect(writes()).toEqual([]);
  });

  it('sees a write hidden in a WITH ... SELECT', async () => {
    expect((await request(url).get('/t/raw-sql').expect(500)).body.statusCode).toBe(500);
    expect(writes()).toEqual([]);
  });

  it('refuses a Redis write that is not cache population', async () => {
    expect((await request(url).get('/t/redis-lock').expect(500)).body.statusCode).toBe(500);
    expect(redisSent.filter((c) => c.startsWith('set '))).toEqual([]);
  });

  it('catches a write of background work started by the request', async () => {
    await request(url).get('/t/background').expect(200, { ok: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(writes()).toEqual([]);
    expect(recordedViolations.join('\n')).toMatch(
      /GuardedController\.background wrote table ro_other .*background work after the response/,
    );
  });

  it('allows a @Refreshes GET its declared table, up to maxRows', async () => {
    await request(url).get('/t/refresh').expect(200, { ok: true });
    expect(writes()).toHaveLength(1);
    updateRowCount = 2;
    expect((await request(url).get('/t/refresh').expect(500)).body.statusCode).toBe(500);
  });

  it('refuses a @Refreshes GET a table it did not declare', async () => {
    expect((await request(url).get('/t/refresh-other-table').expect(500)).body.statusCode).toBe(500);
    expect(writes()).toEqual([]);
  });

  it('treats a @Refreshes without a declaration as read-only', async () => {
    expect((await request(url).get('/t/refresh-undeclared').expect(500)).body.statusCode).toBe(500);
    expect(writes()).toEqual([]);
  });

  it('allows a @Refreshes GET its declared Redis keys', async () => {
    await request(url).get('/t/refresh-redis').expect(200, { ok: true });
    expect(redisSent).toContain('set lock:x 1 EX 30 NX');
  });

  it('finds the ioredis copies of bull and the cache store', () => {
    expect(ioredisPrototypes().length).toBeGreaterThanOrEqual(2);
  });
});

describe('SQL statement classification', () => {
  it.each([
    'SELECT * FROM asset WHERE id = 1',
    `SELECT 'INSERT INTO x' AS s`,
    'WITH a AS (SELECT 1) SELECT * FROM a',
    'SELECT * FROM seaport_order FOR UPDATE',
    'SELECT * FROM t FOR NO KEY UPDATE',
    'START TRANSACTION;',
    'SET LOCAL statement_timeout = 1000',
    'COMMIT;',
    '-- UPDATE x SET a=1\nSELECT 1',
  ])('reads: %s', (sql) => {
    expect(classifySql(sql)).toEqual({ write: false });
  });

  it.each([
    ['INSERT INTO "collections" ("id") VALUES (1)', ['collections']],
    ['UPDATE "asset_extra" SET "x"=1 WHERE "id"=2', ['asset_extra']],
    ['DELETE FROM seaport_order WHERE id = 1', ['seaport_order']],
    ['INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2', ['t']],
    ['WITH x AS (DELETE FROM s RETURNING *) SELECT * FROM x', ['s']],
    ['REFRESH MATERIALIZED VIEW CONCURRENTLY mv_x', ['mv_x']],
    ['SELECT nextval(\'s\')', ['*']],
    [
      'CREATE OR REPLACE FUNCTION pg_temp.testfunc() RETURNS SETOF x AS $func$ BEGIN INSERT INTO "t" VALUES (1); END $func$ LANGUAGE plpgsql;',
      ['t', '*'],
    ],
    ['TRUNCATE TABLE x', ['x']],
    ['SELECT 1; DELETE FROM y', ['y']],
  ])('writes: %s', (sql, tables) => {
    const effect = classifySql(sql);
    expect(effect.write).toBe(true);
    expect(effect.write && [...effect.tables].sort()).toEqual([...tables].sort());
  });
});

describe('Redis command classification', () => {
  it('reads', () => {
    for (const c of ['get', 'GET', 'mget', 'hgetall', 'ping', 'ttl', 'multi', 'exec', 'script']) {
      expect(classifyRedis(c, ['k'])).toEqual({ write: false });
    }
  });
  it('writes, with keys and TTL', () => {
    expect(classifyRedis('setex', ['k', 5, 'v'])).toEqual({ write: true, command: 'setex', keys: ['k'], ttl: true });
    expect(classifyRedis('set', ['k', 'v'])).toMatchObject({ write: true, ttl: false });
    expect(classifyRedis('del', ['a', 'b'])).toMatchObject({ keys: ['a', 'b'] });
    expect(classifyRedis('evalsha', ['sha', 2, 'q:a', 'q:b', 'arg'])).toMatchObject({ keys: ['q:a', 'q:b'] });
    expect(classifyRedis('publish', ['ch', 'm'])).toMatchObject({ write: true });
    expect(classifyRedis('somethingnew', ['k'])).toMatchObject({ write: true });
  });
});
