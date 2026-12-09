/**
 * Review 7, Y1: a state-store (Redis) failure is "try again shortly" - 503
 * with Retry-After - whatever path it reached the exception filter by
 * (CacheService's StateStoreUnavailableError, or a raw ioredis error from a
 * Bull `add`, a lock script). As found a raw Redis error was a 500, and
 * `CacheService.setCache` swallowed a failed challenge write so that the
 * sign-in failed later as "unknown, used or expired challenge" (a 401).
 */
import { BadRequestException, Logger } from '@nestjs/common';
import { AllExceptionFilter } from './all-exception.filter';
import { StateStoreUnavailableError } from '@/common/cache/redis-errors';

declare const describe: any, it: any, expect: any, jest: any, beforeAll: any;

const run = (exception: unknown) => {
  const captured: { status?: number; body?: any; headers: Record<string, string> } = { headers: {} };
  const response = {
    headersSent: false,
    setHeader: (name: string, value: string) => {
      captured.headers[name.toLowerCase()] = value;
    },
    status: (code: number) => {
      captured.status = code;
      return { json: (body: unknown) => (captured.body = body) };
    },
  };
  const request = { method: 'GET', path: '/api/v3/auth/web3/challenge', url: '/api/v3/auth/web3/challenge' };
  new AllExceptionFilter().catch(exception, {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as any);
  return captured;
};

describe('Y1: Redis failures at the HTTP boundary', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  it('StateStoreUnavailableError: 503 with Retry-After, a generic message (no Redis text)', () => {
    const out = run(new StateStoreUnavailableError('put auth', new Error("OOM command not allowed when used memory > 'maxmemory'.")));
    expect(out.status).toBe(503);
    expect(Number(out.headers['retry-after'])).toBeGreaterThan(0);
    expect(JSON.stringify(out.body)).not.toMatch(/OOM|maxmemory|redis/i);
  });

  it('a raw ioredis error (OOM ReplyError, connection closed, timeout): 503 with Retry-After, not 500', () => {
    for (const error of [
      Object.assign(new Error("OOM command not allowed when used memory > 'maxmemory'."), { name: 'ReplyError' }),
      new Error('Connection is closed.'),
      new Error('Command timed out'),
      Object.assign(new Error('Reached the max retries per request limit (which is 1).'), { name: 'MaxRetriesPerRequestError' }),
    ]) {
      const out = run(error);
      expect(out.status).toBe(503);
      expect(out.headers['retry-after']).toBeDefined();
      expect(JSON.stringify(out.body)).not.toMatch(/OOM|maxmemory|Connection is closed|retries/i);
    }
  });

  it('other errors keep their status and get no Retry-After', () => {
    expect(run(new Error('boom')).status).toBe(500);
    expect(run(new Error('boom')).headers['retry-after']).toBeUndefined();
    expect(run(new BadRequestException('bad')).status).toBe(400);
  });
});
