import { ConnectionRefusedError, DatabaseError } from 'sequelize';
import * as retry from './poller-retry';
import { PollerEvent, applyRound, isTransientError } from './poller-retry';

declare const describe: any, it: any, expect: any;

// S17 (review 2): what is transient is decided by the error's type and
// origin, never by its text. Only an error raised where an RPC request is
// made (`fromRpc` / `rpcRequest`, wrapping a node or network failure) or a
// database connection failure is retried for as long as it takes; anything
// else counts toward EVENT_POLLER_MAX_ATTEMPTS and is parked in the end.

describe('S17: transient vs deterministic by type and origin', () => {
  it('a handler error whose message merely reads like an RPC failure counts as an attempt', () => {
    const handlerErrors = [
      new Error('price feed answered HTTP 429'),
      new Error('metadata host timed out'),
      new Error('header not found'),
      new Error('rate limit of the collection API reached'),
      new Error('Request timed out'),
      Object.assign(new Error('bad gateway from the image CDN'), { status: 502 }),
      Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) }),
    ];
    expect(handlerErrors.map(isTransientError)).toEqual(handlerErrors.map(() => false));
  });

  it('a node / network failure is transient once it passed the RPC boundary; a revert is not', () => {
    const fromRpc = (retry as any).fromRpc as (error: unknown, what: string) => Error;
    expect(typeof fromRpc).toBe('function');
    const nodeFailures = [
      Object.assign(new Error('timeout'), { code: 'TIMEOUT' }),
      Object.assign(new Error('could not detect network'), { code: 'NETWORK_ERROR' }),
      Object.assign(new Error('bad response'), { code: 'SERVER_ERROR', status: 503 }),
      Object.assign(new Error('header not found'), { code: -32000 }),
      Object.assign(new Error('missing revert data in call exception'), {
        code: 'CALL_EXCEPTION',
        data: '0x',
        error: { body: '{"error":{"code":-32000,"message":"e2e: injected RPC failure"}}' },
      }),
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:8545'), { code: 'ECONNREFUSED' }),
    ];
    for (const error of nodeFailures) {
      const wrapped = fromRpc(error, 'eth_call getOrderStatus');
      expect(wrapped).toBeInstanceOf((retry as any).TransientRpcError);
      expect(isTransientError(wrapped)).toBe(true);
      // the original is kept as the cause
      expect((wrapped as any).cause).toBe(error);
    }
    const reverts = [
      Object.assign(new Error('call revert exception'), { code: 'CALL_EXCEPTION', data: '0xdf2d9b42' }),
      Object.assign(new Error('execution reverted'), { code: -32000 }),
      Object.assign(new Error('invalid params'), { code: -32602 }),
    ];
    for (const error of reverts) {
      const out = fromRpc(error, 'eth_call ownerOf');
      expect(out).toBe(error);
      expect(isTransientError(out)).toBe(false);
    }
  });

  it('a database connection failure or a deadlock is transient (by class / SQLSTATE)', () => {
    expect(isTransientError(new ConnectionRefusedError(new Error('connect ECONNREFUSED')))).toBe(true);
    const deadlock = new DatabaseError(
      Object.assign(new Error('deadlock detected'), { code: '40P01', sql: '' }) as any,
    );
    expect(isTransientError(deadlock)).toBe(true);
    const notNull = new DatabaseError(
      Object.assign(new Error('null value in column "hash"'), { code: '23502', sql: '' }) as any,
    );
    expect(isTransientError(notNull)).toBe(false);
  });

  it('an event that keeps failing transiently is not parked but reported as stalled', async () => {
    const errors: string[] = [];
    const event: PollerEvent<number> = { key: 'tx:0', blockNumber: 7, payload: {}, item: 7 };
    let transientFailures = 0;
    const store = {
      find: async () => new Map(),
      recordFailure: async (_e: unknown, _error: string, options?: { transient?: boolean }) => {
        if (options?.transient) transientFailures += 1;
        return { attempts: 0, status: 'retrying' as const, id: '9', transientFailures };
      },
      resolve: async () => undefined,
    };
    const fail = async () => {
      throw new retry.TransientError('node behind');
    };
    const options = {
      concurrency: 1,
      logger: { error: (m: string) => errors.push(m), warn: () => undefined },
      label: 'test',
      stallAfter: 3,
    };
    for (let round = 1; round <= 2; round++) {
      const r: any = await applyRound([event], fail, store as any, options as any);
      expect(r.parked).toEqual([]);
      expect(r.stalled ?? []).toEqual([]);
    }
    expect(errors).toEqual([]);
    const r: any = await applyRound([event], fail, store as any, options as any);
    expect(r.parked).toEqual([]);
    expect(r.blocked).toEqual([7]);
    expect(r.stalled).toEqual([event]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/STALLED/);
  });

  it('a failure recorded for an event carries no URL (an RPC URL may hold an API key)', async () => {
    const recorded: string[] = [];
    const event: PollerEvent<number> = { key: 'tx:1', blockNumber: 8, payload: {}, item: 8 };
    const store = {
      find: async () => new Map(),
      recordFailure: async (_e: unknown, error: string) => {
        recorded.push(error);
        return { attempts: 1, status: 'retrying' as const, id: '1', transientFailures: 0 };
      },
      resolve: async () => undefined,
    };
    await applyRound(
      [event],
      async () => {
        throw new Error('missing response (url="https://rpc.example.invalid/v2/SECRET-KEY", code=SERVER_ERROR)');
      },
      store as any,
      { concurrency: 1, logger: { error: () => undefined, warn: () => undefined }, label: 't' },
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).not.toContain('SECRET-KEY');
    expect(recorded[0]).toContain('<url>');
  });
});
