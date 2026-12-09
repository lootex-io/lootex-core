import { ConnectionError, ConnectionRefusedError, DatabaseError, TimeoutError, UniqueConstraintError } from 'sequelize';
import { HttpException } from '@nestjs/common';
import {
  InfrastructureUnavailableError,
  StateStoreUnavailableError,
  isInfrastructureError,
} from '@/common/errors/infrastructure-errors';
import { TransientError, applyRound, fromRpc, isTransientError } from './poller-retry';

declare const describe: any, it: any, expect: any;

/**
 * Review 9 R2: the pollers' transient / deterministic classifier
 * (`isTransientError`) and the HTTP side's `isInfrastructureError` are ONE
 * classifier. As found a Postgres statement timeout (SQLSTATE 57014) or
 * pg's client-side "Query read timeout" counted as a HANDLER failure in the
 * pollers (an attempt; parked after EVENT_POLLER_MAX_ATTEMPTS): a slow
 * database parked healthy events.
 */
const pgError = (code: string) =>
  new DatabaseError(Object.assign(new Error(`pg ${code}`), { code, severity: 'ERROR' }) as any);
// node-postgres' own client-side timeout (pg `query_timeout`): a plain Error
// without a SQLSTATE, wrapped by Sequelize into a DatabaseError
const pgQueryReadTimeout = () => new DatabaseError(new Error('Query read timeout') as any);

const infrastructure: [string, unknown][] = [
  ['statement timeout 57014', pgError('57014')],
  ['pg client query_timeout', pgQueryReadTimeout()],
  ['too many connections 53300', pgError('53300')],
  ['connection failure 08006', pgError('08006')],
  ['lock not available 55P03', pgError('55P03')],
  ['deadlock 40P01', pgError('40P01')],
  ['admin shutdown 57P01', pgError('57P01')],
  ['connection refused', new ConnectionRefusedError(new Error('connect ECONNREFUSED 127.0.0.1:5432'))],
  ['connection error', new ConnectionError(new Error('Connection terminated unexpectedly'))],
  ['sequelize timeout', new TimeoutError(new Error('acquire timeout') as any)],
  ['state store', new StateStoreUnavailableError('get', new Error('Connection is closed.'))],
  ['raw redis', new Error('Connection is closed.')],
  ['rpc node', fromRpc(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }), 'eth_call')],
  ['node behind', new TransientError('behind')],
  ['wrapped', Object.assign(new Error('wrapped'), { cause: pgError('57014') })],
  ['503 answer', new InfrastructureUnavailableError('x', new Error('y'))],
];
const deterministic: [string, unknown][] = [
  ['unique violation', pgError('23505')],
  ['numeric out of range', pgError('22003')],
  ['unique constraint', new UniqueConstraintError({})],
  ['a text that mentions timeout', new Error('Request timed out')],
  ['a text that mentions the read timeout', new Error('handler: Query read timeout while decoding')],
  ['domain 404', new HttpException('Collection not found', 404)],
  ['revert', Object.assign(new Error('call revert exception'), { code: 'CALL_EXCEPTION', data: '0xdf2d9b42' })],
];

describe('R2 (review 9): one classifier for pollers and HTTP', () => {
  it('a slow / unavailable database is transient for the pollers and infrastructure for HTTP', () => {
    for (const [name, e] of infrastructure) {
      expect([name, isTransientError(e), isInfrastructureError(e)]).toEqual([name, true, true]);
    }
  });

  it('a handler failure is deterministic for both', () => {
    for (const [name, e] of deterministic) {
      expect([name, isTransientError(e), isInfrastructureError(e)]).toEqual([name, false, false]);
    }
  });

  it('a statement timeout in a handler is recorded as transient (never an attempt, never parked)', async () => {
    const recorded: { key: string; transient: boolean }[] = [];
    const store = {
      find: async () => new Map(),
      recordFailure: async (event: { key: string }, _error: string, options?: { transient?: boolean }) => {
        recorded.push({ key: event.key, transient: !!options?.transient });
        return { attempts: 0, status: 'retrying', id: '1', transientFailures: 1 } as any;
      },
      resolve: async () => undefined,
    };
    const result = await applyRound(
      [{ key: 'e1', blockNumber: 10, payload: null, item: 'x' }],
      async () => {
        throw pgError('57014');
      },
      store as any,
      { concurrency: 1, logger: { error: () => undefined, warn: () => undefined }, label: 'r2' },
    );
    expect(recorded).toEqual([{ key: 'e1', transient: true }]);
    expect(result.blocked).toEqual([10]);
  });
});
