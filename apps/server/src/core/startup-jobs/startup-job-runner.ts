import { hostname } from 'os';
import { QueryTypes, Sequelize } from 'sequelize';
import type { CacheService } from '@/common/cache/cache.service';
import {
  ExclusiveRun,
  JobLocks,
  jobLocksOf,
  runExclusive,
} from '@/common/utils/run-exclusive';
import { redactUrls } from '@/common/utils/poller-retry';

/**
 * Review 8, Z5 - class rule A4: start-up steps are restartable jobs.
 * Model: specs/SignedOrderRepair.tla (WithLock; guards "retryOnTimer",
 * "retryDeferred"; R5_StepNeverSkipped, L3_StepEventuallyCompletes).
 *
 * As found every start-up step ran once per process start. A step behind a
 * job lock that found the lock held - by another replica, or by a process
 * that crashed mid-step and left the lock for its TTL - logged "running on
 * another replica" at info level and was skipped until the NEXT start; a
 * Redis error on taking the lock looked the same; a failed step waited for
 * the next start too. A restart during the first-boot repair therefore left
 * legacy orders unrepaired (not offered) until somebody restarted again.
 *
 * Now each step is a job:
 *   - it is DONE for this process when a run of it that started at or after
 *     this process's start (database clock) completed - here or on another
 *     replica (table `startup_job`, migration 202612080130);
 *   - until then it is retried every `retryMs` (default 30 s), whatever
 *     stopped it: the lock held (info), the lock not taken because the state
 *     store failed (ERROR), the step failing (error), a step that reports
 *     itself incomplete (a deferred order);
 *   - a job runs only after the jobs it is `after` are done for this start
 *     (the hash check and the shape sweep after the repair: the rows the
 *     repair has not reached yet have no item_index);
 *   - every change is logged with the stable marker
 *       STARTUP_JOB <name> state=<pending|running|done|failed> attempt=<n> progress=<json> [reason=...]
 *     and kept in `startup_job` (GET api/v3/operator/startup-jobs).
 */
export const STARTUP_JOB_MARKER = 'STARTUP_JOB';

export type StartupJobState = 'pending' | 'running' | 'done' | 'failed';

export interface StartupJobResult {
  /** false: the job is retried (e.g. an order deferred); default true */
  complete?: boolean;
  /** counts shown in the log line and in `startup_job.progress` */
  progress?: Record<string, unknown>;
}

export interface StartupJobContext {
  run: ExclusiveRun;
  /** the first run of this job in this process (since its start) */
  firstRunHere: boolean;
  /** the progress the previous run of this job (any process) left */
  previous: Record<string, unknown>;
}

export interface StartupJob {
  name: string;
  /** jobs that must be done for this start before this one runs */
  after?: string[];
  /** the job lock (default `startup-job:<name>`) */
  lockName?: string;
  lockTtlSeconds?: number;
  maxRunMs?: number;
  run(ctx: StartupJobContext): Promise<StartupJobResult | void>;
}

type QueryRunner = {
  query(sql: string, options?: Record<string, unknown>): Promise<unknown>;
};

type Log = {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
};

/** why an attempt did not run its job */
export type LockOutcome = 'ran' | 'held' | 'state-store-error';

export const STARTUP_JOB_RETRY_MS = 30_000;
export const STARTUP_JOB_LOCK_TTL_SECONDS = 60;
/** a run still going after this long is told to stop (and retried) */
export const STARTUP_JOB_MAX_RUN_MS = 60 * 60 * 1000;

const errorText = (error: unknown) =>
  redactUrls(`${(error as Error)?.message ?? error}`).slice(0, 500);

export class StartupJobRunner {
  retryMs = STARTUP_JOB_RETRY_MS;
  /** this process's start, database clock (set by the first tick) */
  private bootAt?: string;
  private readonly satisfied = new Set<string>();
  private readonly runsHere = new Map<string, number>();
  private readonly lastLine = new Map<string, string>();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private ticking?: Promise<boolean>;
  private readonly runner = `${hostname()}:${process.pid}`;
  private finished?: () => void;
  /** resolves once every job is done for this start */
  readonly allDone: Promise<void>;

  constructor(
    private readonly deps: {
      sequelize: QueryRunner;
      /** the job locks: a CacheService (its Redis) or explicit JobLocks */
      locks: JobLocks | CacheService | undefined;
      logger: Log;
      jobs: StartupJob[];
    },
  ) {
    this.allDone = new Promise((resolve) => (this.finished = resolve));
  }

  /** every job done for this process's start */
  get done(): boolean {
    return this.deps.jobs.every((job) => this.satisfied.has(job.name));
  }

  /** Runs the jobs now and then every `retryMs` until all are done. Never rejects. */
  start(): void {
    const loop = (): void => {
      if (this.stopped) return;
      // tick() never rejects; the handler is belt and braces
      this.tick().then(
        (done) => {
          if (!done && !this.stopped) {
            this.timer = setTimeout(loop, this.retryMs);
            (this.timer as { unref?: () => void }).unref?.();
          }
        },
        () => undefined,
      );
    };
    loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  /** One pass over the jobs not done yet; true when all are done. Never rejects. */
  tick(): Promise<boolean> {
    if (!this.ticking) {
      this.ticking = this.pass().finally(() => (this.ticking = undefined));
    }
    return this.ticking;
  }

  private async pass(): Promise<boolean> {
    try {
      if (!this.bootAt) {
        const [row] = (await this.deps.sequelize.query(`SELECT now()::text AS now`, {
          type: QueryTypes.SELECT,
        })) as { now: string }[];
        this.bootAt = row.now;
      }
    } catch (error) {
      this.deps.logger.error(
        `${STARTUP_JOB_MARKER} * state=pending reason=database-error: the start of this process could not be read (${errorText(error)}); every start-up job retried in ${this.retryMs} ms`,
      );
      return false;
    }
    for (const job of this.deps.jobs) {
      if (this.stopped) break;
      if (this.satisfied.has(job.name)) continue;
      const waiting = (job.after ?? []).filter((name) => !this.satisfied.has(name));
      if (waiting.length > 0) {
        this.report(job.name, 'log', 'pending', undefined, {}, `waiting-for=${waiting.join(',')}`);
        continue;
      }
      try {
        await this.attempt(job);
      } catch (error) {
        // the job's own bookkeeping failed (the database): retried next tick
        this.report(job.name, 'error', 'failed', undefined, {}, `error=${errorText(error)}; retried in ${this.retryMs} ms`);
      }
    }
    if (this.done) this.finished?.();
    return this.done;
  }

  /** the job completed, since this process started, by any process */
  private async completedSinceBoot(name: string): Promise<{ attempts: number; progress: unknown; runner: string } | undefined> {
    const [row] = (await this.deps.sequelize.query(
      `SELECT attempts, progress, runner FROM startup_job
        WHERE name = :name AND state = 'done' AND run_started_at >= :bootAt::timestamptz`,
      { replacements: { name, bootAt: this.bootAt }, type: QueryTypes.SELECT },
    )) as { attempts: number; progress: unknown; runner: string }[];
    return row;
  }

  private async attempt(job: StartupJob): Promise<LockOutcome> {
    const other = await this.completedSinceBoot(job.name);
    if (other) {
      this.satisfied.add(job.name);
      this.report(job.name, 'log', 'done', other.attempts, other.progress, `by=${other.runner}`);
      return 'ran';
    }
    // which of runExclusive's "did not run" it was: a held lock (info) or a
    // state store that failed (error) - as found both read "running on
    // another replica"
    const inner = jobLocksOf(this.deps.locks);
    let acquireCalled = false;
    let lockError: unknown;
    const locks: JobLocks = {
      acquire: async (key, token, ttl) => {
        acquireCalled = true;
        try {
          return await inner.acquire(key, token, ttl);
        } catch (error) {
          lockError = error;
          throw error;
        }
      },
      renew: (key, token, ttl) => inner.renew(key, token, ttl),
      release: (key, token) => inner.release(key, token),
    };
    let ranBody = false;
    const ran = await runExclusive(
      locks,
      job.lockName ?? `startup-job:${job.name}`,
      job.lockTtlSeconds ?? STARTUP_JOB_LOCK_TTL_SECONDS,
      async (run) => {
        ranBody = true;
        // another replica may have finished it while this one waited
        const meanwhile = await this.completedSinceBoot(job.name);
        if (meanwhile) {
          this.satisfied.add(job.name);
          this.report(job.name, 'log', 'done', meanwhile.attempts, meanwhile.progress, `by=${meanwhile.runner}`);
          return;
        }
        const { attempt, previous } = await this.markRunning(job.name);
        const firstRunHere = !this.runsHere.has(job.name);
        this.runsHere.set(job.name, (this.runsHere.get(job.name) ?? 0) + 1);
        this.report(job.name, 'log', 'running', attempt, {});
        let result: StartupJobResult;
        try {
          result = ((await job.run({ run, firstRunHere, previous })) as StartupJobResult | undefined) ?? {};
        } catch (error) {
          await this.markEnd(job.name, 'failed', {}, errorText(error));
          this.report(job.name, 'error', 'failed', attempt, {}, `error=${errorText(error)}; retried in ${this.retryMs} ms`);
          return;
        }
        const progress = result.progress ?? {};
        if (result.complete === false) {
          await this.markEnd(job.name, 'pending', progress, null);
          this.report(job.name, 'warn', 'pending', attempt, progress, `reason=incomplete; retried in ${this.retryMs} ms`);
          return;
        }
        await this.markEnd(job.name, 'done', progress, null);
        this.satisfied.add(job.name);
        this.report(job.name, 'log', 'done', attempt, progress);
      },
      undefined,
      { maxRunMs: job.maxRunMs ?? STARTUP_JOB_MAX_RUN_MS },
    );
    if (ran && ranBody) return 'ran';
    if (lockError !== undefined || (!acquireCalled && !ran)) {
      // Redis failed now, or runExclusive's backoff after an earlier failure
      // (it did not even try); a run of this process still going is not
      // possible here (one pass at a time)
      this.report(
        job.name,
        'error',
        'pending',
        undefined,
        {},
        `reason=state-store-error: the job lock could not be taken (${lockError !== undefined ? errorText(lockError) : 'backoff after an earlier failure'}); NOT run, retried in ${this.retryMs} ms`,
      );
      return 'state-store-error';
    }
    this.report(
      job.name,
      'log',
      'pending',
      undefined,
      {},
      `reason=lock-held: running on another replica, or a stopped process's lock not expired yet; retried in ${this.retryMs} ms`,
    );
    return 'held';
  }

  private async markRunning(name: string): Promise<{ attempt: number; previous: Record<string, unknown> }> {
    const [row] = (await this.deps.sequelize.query(
      `INSERT INTO startup_job AS j (name, state, attempts, run_started_at, finished_at, runner, last_error, updated_at)
       VALUES (:name, 'running', 1, now(), NULL, :runner, NULL, now())
       ON CONFLICT (name) DO UPDATE
         SET state = 'running', attempts = j.attempts + 1, run_started_at = now(), finished_at = NULL,
             runner = EXCLUDED.runner, last_error = NULL, updated_at = now()
       RETURNING j.attempts, j.progress`,
      { replacements: { name, runner: this.runner }, type: QueryTypes.SELECT },
    )) as { attempts: number; progress: Record<string, unknown> | null }[];
    return { attempt: Number(row?.attempts ?? 0), previous: row?.progress ?? {} };
  }

  private async markEnd(
    name: string,
    state: Exclude<StartupJobState, 'running'>,
    progress: Record<string, unknown>,
    lastError: string | null,
  ) {
    await this.deps.sequelize.query(
      `UPDATE startup_job
          SET state = :state, progress = :progress::jsonb, last_error = :lastError,
              finished_at = now(), updated_at = now()
        WHERE name = :name AND runner = :runner`,
      {
        replacements: {
          name,
          state,
          progress: JSON.stringify(progress),
          lastError,
          runner: this.runner,
        },
      },
    );
  }

  /** the marker line; a pending line that did not change is not repeated at info level */
  private report(
    name: string,
    level: 'log' | 'warn' | 'error',
    state: StartupJobState,
    attempt: number | undefined,
    progress: unknown,
    extra = '',
  ) {
    const line =
      `${STARTUP_JOB_MARKER} ${name} state=${state}` +
      (attempt !== undefined ? ` attempt=${attempt}` : '') +
      ` progress=${JSON.stringify(progress ?? {})}` +
      (extra ? ` ${extra}` : '');
    if (level === 'log' && state === 'pending' && this.lastLine.get(name) === line) return;
    this.lastLine.set(name, line);
    this.deps.logger[level](line);
  }
}

/** The operator view: one row per start-up job (GET api/v3/operator/startup-jobs). */
export interface StartupJobStatus {
  name: string;
  state: StartupJobState;
  attempts: number;
  progress: Record<string, unknown>;
  lastError: string | null;
  runStartedAt: string | null;
  finishedAt: string | null;
  runner: string | null;
}

export const readStartupJobStatus = async (
  sequelize: Pick<Sequelize, 'query'>,
): Promise<{ jobs: StartupJobStatus[]; deferredOrders: { retrying: number; alerted: number; maxAttempts: number } }> => {
  const jobs = (await sequelize.query(
    `SELECT name, state, attempts, progress, last_error AS "lastError",
            run_started_at::text AS "runStartedAt", finished_at::text AS "finishedAt", runner
       FROM startup_job ORDER BY name`,
    { type: QueryTypes.SELECT },
  )) as StartupJobStatus[];
  const [deferred] = (await sequelize.query(
    `SELECT count(*) FILTER (WHERE alerted_at IS NULL) AS retrying,
            count(*) FILTER (WHERE alerted_at IS NOT NULL) AS alerted,
            coalesce(max(attempts), 0) AS "maxAttempts"
       FROM order_signed_item_deferral`,
    { type: QueryTypes.SELECT },
  )) as { retrying: string | number; alerted: string | number; maxAttempts: string | number }[];
  return {
    jobs: jobs.map((job) => ({
      ...job,
      // URLs out of an error (an RPC URL may carry a key)
      lastError: job.lastError ? redactUrls(job.lastError).slice(0, 500) : null,
    })),
    // count(*) comes back as text (bigint); converted here, not cast in SQL
    deferredOrders: {
      retrying: Number(deferred?.retrying ?? 0),
      alerted: Number(deferred?.alerted ?? 0),
      maxAttempts: Number(deferred?.maxAttempts ?? 0),
    },
  };
};
