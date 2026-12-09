/* eslint-disable @typescript-eslint/no-var-requires */
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { caching } from 'cache-manager';
import { CacheService } from '@/common/cache/cache.service';
import { JobLocks, processJobLocks, resetLockFailureBackoff } from '@/common/utils/run-exclusive';
import { connectTestDb } from '@/test-support/db';
import { StartupJob, StartupJobRunner, readStartupJobStatus } from './startup-job-runner';

/**
 * Review 8, Z5 - class rule A4 (model: specs/SignedOrderRepair.tla, configs
 * SignedOrderRepair.restart(.live).cfg, guards "retryOnTimer" /
 * "retryDeferred"): a start-up step is a job that retries until a run of it
 * that started after this process's start completed, whatever stopped it -
 * against the e2e stack's Postgres and Redis (e2e/run.sh db-test).
 *
 * As found (OrderShapeSweepService.onApplicationBootstrap) a step whose job
 * lock was held - here: the lock a process that crashed mid-step left for
 * its TTL - logged "running on another replica" and was skipped until the
 * NEXT process start; a Redis error on the lock read the same.
 */
const redisStore = require('cache-manager-ioredis');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const collectingLogger = () => {
  const lines: { level: string; line: string }[] = [];
  const at = (level: string) => (line: string) => lines.push({ level, line });
  return { lines, logger: { log: at('log'), warn: at('warn'), error: at('error') } };
};

const until = async (what: () => Promise<boolean> | boolean, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await what()) return true;
    await sleep(50);
  }
  return false;
};

describe('start-up jobs: persisted, retried until done (review 8 Z5, class rule A4)', () => {
  let sequelize: Sequelize;
  let cacheManager: any;
  let cache: CacheService;
  let redis: any;
  const names: string[] = [];
  const runners: StartupJobRunner[] = [];
  const jobName = (label: string) => {
    const name = `test-${label}-${randomBytes(4).toString('hex')}`;
    names.push(name);
    return name;
  };
  const runnerOf = (jobs: StartupJob[], locks: JobLocks | CacheService | undefined, logger: any, retryMs = 200) => {
    const runner = new StartupJobRunner({ sequelize, locks, logger, jobs });
    runner.retryMs = retryMs;
    runners.push(runner);
    return runner;
  };
  const row = async (name: string) =>
    (
      (await sequelize.query(
        `SELECT state, attempts, progress, runner, run_started_at FROM startup_job WHERE name = :name`,
        { replacements: { name }, type: QueryTypes.SELECT },
      )) as { state: string; attempts: number; progress: any; runner: string; run_started_at: Date }[]
    )[0];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    // migrations 202612080080 / 202612080130 (idempotent; goose has run them on the e2e stack)
    for (const file of ['202612080080_signed_item_order_repair.sql', '202612080130_startup_job.sql']) {
      await sequelize.query(
        readFileSync(join(__dirname, '../../../../../db/migrations', file), 'utf8')
          .split('-- +goose Down')[0]
          .replace(/-- \+goose Statement(Begin|End)/g, ''),
      );
    }
    cacheManager = caching({
      store: redisStore,
      host: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
      port: Number(process.env.TEST_REDIS_PORT ?? 16379),
      password: process.env.TEST_REDIS_PASSWORD || undefined,
      ttl: 60,
    } as any);
    cache = new CacheService(cacheManager);
    redis = cacheManager.store.getClient();
    expect(await redis.ping()).toBe('PONG');
  });

  afterEach(() => {
    for (const r of runners.splice(0)) r.stop();
    resetLockFailureBackoff();
  });

  afterAll(async () => {
    await sequelize.query(`DELETE FROM startup_job WHERE name IN (:names)`, { replacements: { names } });
    await redis?.quit();
    await sequelize.close();
  });

  it('a process killed mid-step left the job lock (TTL) and a running row; the restarted process finds it held, logs it at info, retries and completes WITHOUT a further restart', async () => {
    const name = jobName('crash');
    // the killed process: its lock (2 s TTL here, 60 s for the repair) and its row
    await redis.set(`job-lock:startup-job:${name}`, 'token-of-the-killed-process', 'EX', 2);
    await sequelize.query(
      `INSERT INTO startup_job (name, state, attempts, run_started_at, runner) VALUES (:name, 'running', 1, now(), 'killed:1')`,
      { replacements: { name } },
    );
    const { lines, logger } = collectingLogger();
    let runs = 0;
    const runner = runnerOf(
      [{ name, run: async () => void (runs += 1) }],
      cache,
      logger,
    );
    // the restarted process, within the lock's TTL
    runner.start();
    expect(await until(() => lines.some((l) => /reason=lock-held/.test(l.line)), 2000)).toBe(true);
    expect(runs).toBe(0);
    expect((await row(name)).state).toBe('running');
    // no restart: the timer retries once the dead lock expired
    await runner.allDone;
    expect(runs).toBe(1);
    const after = await row(name);
    expect(after).toMatchObject({ state: 'done', attempts: 2 });
    expect(after.runner).not.toBe('killed:1');
    // held is not an error; the marker line is stable
    expect(lines.filter((l) => l.level === 'error')).toEqual([]);
    expect(lines.find((l) => /reason=lock-held/.test(l.line))?.level).toBe('log');
    expect(lines.map((l) => l.line)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`^STARTUP_JOB ${name} state=pending progress=\\{\\} reason=lock-held`)),
        expect.stringMatching(new RegExp(`^STARTUP_JOB ${name} state=running attempt=2 `)),
        expect.stringMatching(new RegExp(`^STARTUP_JOB ${name} state=done attempt=2 `)),
      ]),
    );
  }, 20000);

  it('the state store fails when the lock is taken: logged at ERROR (not "running elsewhere"), not run, retried; completes once Redis answers', async () => {
    const name = jobName('redis');
    const inner = processJobLocks();
    let failures = 2;
    const locks: JobLocks = {
      acquire: async (key, token, ttl) => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
        }
        return inner.acquire(key, token, ttl);
      },
      renew: inner.renew,
      release: inner.release,
    };
    const { lines, logger } = collectingLogger();
    let runs = 0;
    const runner = runnerOf([{ name, run: async () => void (runs += 1) }], locks, logger);
    runner.start();
    await runner.allDone;
    expect(runs).toBe(1);
    const errors = lines.filter((l) => l.level === 'error').map((l) => l.line);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0]).toMatch(new RegExp(`^STARTUP_JOB ${name} state=pending progress=\\{\\} reason=state-store-error: .*ECONNREFUSED.*NOT run`));
    expect(lines.some((l) => /lock-held/.test(l.line))).toBe(false);
    expect((await row(name)).state).toBe('done');
  }, 20000);

  it('a step that fails is retried (state failed, error logged), then done; an incomplete one (a deferred order) stays pending until complete', async () => {
    const failing = jobName('fails');
    const incomplete = jobName('incomplete');
    let failRuns = 0;
    let incompleteRuns = 0;
    const { lines, logger } = collectingLogger();
    const runner = runnerOf(
      [
        {
          name: failing,
          run: async () => {
            failRuns += 1;
            if (failRuns === 1) throw new Error('connection terminated https://rpc.example/key-123');
          },
        },
        {
          name: incomplete,
          run: async () => {
            incompleteRuns += 1;
            return { complete: incompleteRuns >= 3, progress: { deferred: 3 - incompleteRuns } };
          },
        },
      ],
      cache,
      logger,
    );
    runner.start();
    expect(await until(async () => (await row(failing))?.state === 'failed', 3000)).toBe(true);
    await runner.allDone;
    expect(failRuns).toBe(2);
    expect(incompleteRuns).toBe(3);
    expect(await row(incomplete)).toMatchObject({ state: 'done', attempts: 3, progress: { deferred: 0 } });
    const failed = lines.find((l) => new RegExp(`^STARTUP_JOB ${failing} state=failed`).test(l.line));
    expect(failed?.level).toBe('error');
    // URLs (an RPC URL may carry a key) are not logged
    expect(failed?.line).not.toMatch(/key-123/);
  }, 20000);

  it('done by another replica after this start: not run here; a run that finished BEFORE this start does not count', async () => {
    const before = jobName('before');
    const otherReplica = jobName('other');
    await sequelize.query(
      `INSERT INTO startup_job (name, state, attempts, run_started_at, finished_at, runner)
       VALUES (:before, 'done', 1, now() - interval '1 hour', now() - interval '1 hour', 'old:1')`,
      { replacements: { before } },
    );
    const { logger } = collectingLogger();
    let runsBefore = 0;
    let runsOther = 0;
    // the other replica holds the lock and is running
    const lockKey = `job-lock:startup-job:${otherReplica}`;
    await redis.set(lockKey, 'other-replica', 'EX', 30);
    const runner = runnerOf(
      [
        { name: before, run: async () => void (runsBefore += 1) },
        { name: otherReplica, run: async () => void (runsOther += 1) },
      ],
      cache,
      logger,
    );
    runner.start();
    expect(await until(async () => (await row(before))?.state === 'done' && runsBefore === 1, 3000)).toBe(true);
    // the other replica finishes its run (started after our start)
    await sequelize.query(
      `INSERT INTO startup_job (name, state, attempts, run_started_at, finished_at, runner)
       VALUES (:name, 'done', 1, now(), now(), 'other:1')`,
      { replacements: { name: otherReplica } },
    );
    await redis.del(lockKey);
    await runner.allDone;
    expect(runsOther).toBe(0);
    expect(runsBefore).toBe(1);
  }, 20000);

  it('a job after another waits for it; the operator view lists every job', async () => {
    const first = jobName('first');
    const second = jobName('second');
    const order: string[] = [];
    let firstRuns = 0;
    const { lines, logger } = collectingLogger();
    const runner = runnerOf(
      [
        {
          name: first,
          run: async () => {
            firstRuns += 1;
            order.push(first);
            return { complete: firstRuns >= 2 };
          },
        },
        { name: second, after: [first], run: async () => void order.push(second) },
      ],
      cache,
      logger,
    );
    runner.start();
    await runner.allDone;
    expect(order).toEqual([first, first, second]);
    expect(lines.some((l) => new RegExp(`^STARTUP_JOB ${second} state=pending progress=\\{\\} waiting-for=${first}`).test(l.line))).toBe(true);
    const status = await readStartupJobStatus(sequelize);
    expect(status.jobs.filter((j) => [first, second].includes(j.name)).map((j) => [j.name, j.state])).toEqual([
      [first, 'done'],
      [second, 'done'],
    ]);
    expect(status.deferredOrders).toEqual(
      expect.objectContaining({ retrying: expect.any(Number), alerted: expect.any(Number) }),
    );
  }, 20000);
});
