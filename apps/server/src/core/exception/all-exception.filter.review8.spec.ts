/**
 * Review 8, class A rule 2 (W2 handoff H2): an infrastructure error that
 * reaches the exception filter from a path without its own mapping - an RPC
 * node / network failure (`TransientError`), Postgres unreachable (Sequelize
 * `ConnectionRefusedError`) - is "try again shortly" (503 + Retry-After), not
 * a 500. As found only Redis failures were mapped.
 */
import { Logger } from '@nestjs/common';
import { ConnectionRefusedError } from 'sequelize';
import { AllExceptionFilter } from './all-exception.filter';
import { TransientError } from '@/common/utils/poller-retry';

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
  const request = { method: 'GET', path: '/api/v3/orders/sync', url: '/api/v3/orders/sync' };
  new AllExceptionFilter().catch(exception, {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as any);
  return captured;
};

describe('review 8 A2: infrastructure errors at the HTTP boundary', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  it('an RPC node failure (TransientError): 503 with Retry-After, no node text', () => {
    const out = run(new TransientError('header not found at http://rpc.example/key123'));
    expect(out.status).toBe(503);
    expect(Number(out.headers['retry-after'])).toBeGreaterThan(0);
    expect(JSON.stringify(out.body)).not.toContain('key123');
  });

  it('Postgres unreachable (ConnectionRefusedError): 503 with Retry-After', () => {
    const out = run(new ConnectionRefusedError(new Error('connect ECONNREFUSED 10.0.0.5:5432')));
    expect(out.status).toBe(503);
    expect(Number(out.headers['retry-after'])).toBeGreaterThan(0);
    expect(JSON.stringify(out.body)).not.toContain('10.0.0.5');
  });

  it('a programming error stays a 500', () => {
    expect(run(new TypeError("Cannot read properties of null (reading 'x')")).status).toBe(500);
  });
});
