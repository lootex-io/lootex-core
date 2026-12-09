/**
 * Review 7, Y1: a job lock that can not be taken because the state store
 * failed (Redis down, out of memory under noeviction, a timeout).
 *
 * As found the error escaped runExclusive: the Seaport poller logged
 * "poll failed" and tried again on its next tick (every few seconds, no
 * backoff), @Cron jobs left it as an unhandled rejection, and nothing said
 * that the round did not run. Now: logged at ERROR level every attempt
 * ("this round did NOT run", the failure count and the next attempt), the
 * round skipped (runExclusive returns false, never throws), the next
 * attempt only after a backoff (1 s, doubling, at most 60 s), and the first
 * lock taken again resets it.
 */
import {
  JobLocks,
  LOCK_FAILURE_MAX_BACKOFF_MS,
  resetLockFailureBackoff,
  runExclusive,
} from './run-exclusive';

declare const describe: any, it: any, expect: any, jest: any, beforeEach: any, afterEach: any;

const OOM = Object.assign(new Error("OOM command not allowed when used memory > 'maxmemory'."), {
  name: 'ReplyError',
});

const locks = (failing: { now: boolean }): JobLocks & { acquire: any } => ({
  acquire: jest.fn(async () => {
    if (failing.now) throw OOM;
    return true;
  }),
  renew: async () => true,
  release: async () => true,
});

describe('Y1: a job lock the state store can not give', () => {
  let now = 1_000_000;
  beforeEach(() => {
    resetLockFailureBackoff();
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  it('skips the round (no throw, body not run), logs at error level, backs off, recovers', async () => {
    const failing = { now: true };
    const l = locks(failing);
    const logger: any = { error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    const body = jest.fn(async () => undefined);

    expect(await runExclusive(l, 'job-y1', 30, body, logger)).toBe(false);
    expect(body).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][0]).toMatch(/did NOT run.*failure 1 in a row, next attempt in 1000 ms/);

    // within the backoff: not even attempted
    now += 500;
    expect(await runExclusive(l, 'job-y1', 30, body, logger)).toBe(false);
    expect(l.acquire).toHaveBeenCalledTimes(1);

    // after it: attempted, fails again, backoff doubles
    now += 600;
    expect(await runExclusive(l, 'job-y1', 30, body, logger)).toBe(false);
    expect(l.acquire).toHaveBeenCalledTimes(2);
    expect(logger.error.mock.calls[1][0]).toMatch(/failure 2 in a row, next attempt in 2000 ms/);

    // Redis is back: the next attempt after the backoff runs the body
    failing.now = false;
    now += 2_100;
    expect(await runExclusive(l, 'job-y1', 30, body, logger)).toBe(true);
    expect(body).toHaveBeenCalledTimes(1);
    // and the backoff is gone
    now += 1;
    expect(await runExclusive(l, 'job-y1', 30, body, logger)).toBe(true);
  });

  it('the backoff is capped at LOCK_FAILURE_MAX_BACKOFF_MS', async () => {
    const l = locks({ now: true });
    const logger: any = { error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    for (let i = 0; i < 12; i++) {
      await runExclusive(l, 'job-y1-cap', 30, async () => undefined, logger);
      now += LOCK_FAILURE_MAX_BACKOFF_MS + 1;
    }
    const last = logger.error.mock.calls[logger.error.mock.calls.length - 1][0];
    expect(last).toMatch(new RegExp(`next attempt in ${LOCK_FAILURE_MAX_BACKOFF_MS} ms`));
  });

  it('without a logger the failure still goes to the log (never silent)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Logger } = require('@nestjs/common');
    const spy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await runExclusive(locks({ now: true }), 'job-y1-nolog', 30, async () => undefined);
    expect(spy).toHaveBeenCalledWith(expect.stringMatching(/job-y1-nolog: job lock could not be taken/));
  });

  it('a backoff of one job does not hold another', async () => {
    const failing = { now: true };
    const logger: any = { error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    await runExclusive(locks(failing), 'job-a', 30, async () => undefined, logger);
    expect(await runExclusive(locks({ now: false }), 'job-b', 30, async () => undefined, logger)).toBe(true);
  });
});
