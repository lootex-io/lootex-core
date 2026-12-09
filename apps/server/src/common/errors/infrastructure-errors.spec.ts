import { ConnectionError, ConnectionRefusedError, DatabaseError, UniqueConstraintError } from 'sequelize';
import { HttpException } from '@nestjs/common';
import {
  InfrastructureUnavailableError,
  StateStoreUnavailableError,
  asUnavailable,
  isInfrastructureError,
  isPostgresUnavailable,
  isRpcUnreachable,
  rethrowInfrastructure,
} from './infrastructure-errors';
import { TransientError, fromRpc } from '@/common/utils/poller-retry';
import { publicFailure } from '@/api/v3/order/order.controller';

declare const describe: any, it: any, expect: any;

/** Review 8 A2: the infrastructure error types and their classifier (by type and code, never text). */
const pgError = (code: string) => {
  const original = Object.assign(new Error(`pg ${code}`), { code, severity: 'ERROR' });
  return new DatabaseError(original as any);
};

describe('A2: infrastructure errors', () => {
  const infrastructure = [
    new StateStoreUnavailableError('get', new Error('Connection is closed.')),
    new Error('Connection is closed.'), // a raw ioredis failure
    Object.assign(new Error("OOM command not allowed when used memory > 'maxmemory'."), { name: 'ReplyError' }),
    new TransientError('RPC node is behind'),
    fromRpc(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }), 'eth_call'),
    new ConnectionRefusedError(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
    new ConnectionError(new Error('Connection terminated unexpectedly')),
    pgError('57014'), // statement timeout
    pgError('53300'), // too many connections
    pgError('08006'), // connection failure
    pgError('40P01'), // deadlock
    Object.assign(new Error('wrapped'), { cause: new TransientError('x') }),
    new InfrastructureUnavailableError('x', new Error('y')),
  ];
  const domain = [
    new Error('header not found'), // text alone is never enough (S17)
    new Error('Request timed out'),
    new HttpException('Collection not found', 404),
    pgError('23505'), // unique violation
    pgError('22003'), // numeric out of range
    new UniqueConstraintError({}),
    Object.assign(new Error('call revert exception'), { code: 'CALL_EXCEPTION', data: '0xdf2d9b42' }),
    'a string',
    undefined,
  ];

  it('tells infrastructure failures from everything else', () => {
    expect(infrastructure.map(isInfrastructureError)).toEqual(infrastructure.map(() => true));
    expect(domain.map(isInfrastructureError)).toEqual(domain.map(() => false));
    expect(isPostgresUnavailable(pgError('57P01'))).toBe(true);
    expect(isPostgresUnavailable(pgError('23503'))).toBe(false);
  });

  it('rethrowInfrastructure throws only an infrastructure error', () => {
    for (const e of infrastructure) expect(() => rethrowInfrastructure(e)).toThrow();
    for (const e of domain) expect(() => rethrowInfrastructure(e)).not.toThrow();
  });

  it('asUnavailable: a 503 with Retry-After for an infrastructure error, anything else unchanged', () => {
    for (const e of infrastructure) {
      const http = asUnavailable('op', e) as HttpException & { retryAfterSeconds?: number };
      expect(http).toBeInstanceOf(HttpException);
      expect(http.getStatus()).toBe(503);
      expect(typeof http.retryAfterSeconds).toBe('number');
    }
    for (const e of domain) expect(asUnavailable('op', e)).toBe(e);
  });

  it('isRpcUnreachable: the endpoint failed as a service; an answered call is not that', () => {
    const unreachable = [
      Object.assign(new Error('could not detect network'), { code: 'NETWORK_ERROR' }),
      Object.assign(new Error('bad response'), { code: 'SERVER_ERROR', status: 502 }),
      Object.assign(new Error('HTTP request failed.'), { name: 'HttpRequestError', status: 503 }),
      Object.assign(new Error('HTTP request failed.'), {
        name: 'HttpRequestError',
        cause: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
      }),
      Object.assign(new Error('The request took too long to respond.'), { name: 'TimeoutError' }),
    ];
    const answered = [
      // ethers v5: an address without code answers "0x" (not unreachable)
      Object.assign(new Error('call revert exception'), { code: 'CALL_EXCEPTION', data: '0x' }),
      Object.assign(new Error('execution reverted'), { code: 3 }),
      Object.assign(new Error('Execution reverted'), { name: 'CallExecutionError' }),
    ];
    expect(unreachable.map(isRpcUnreachable)).toEqual(unreachable.map(() => true));
    expect(answered.map(isRpcUnreachable)).toEqual(answered.map(() => false));
  });

  it('POST orders: an outage is a 503, not "Order not accepted" (400)', () => {
    expect(publicFailure('POST orders', new ConnectionRefusedError(new Error('x')), 'Order not accepted').getStatus()).toBe(503);
    expect(publicFailure('POST orders', new StateStoreUnavailableError('get'), 'Order not accepted').getStatus()).toBe(503);
    expect(publicFailure('POST orders', new Error('bad input'), 'Order not accepted').getStatus()).toBe(400);
  });
});
