/**
 * Review 8, class A (rules A1 / A2): `@RpcCall` wraps every RpcService chain
 * read. As found it tried 6 times with a 10 s timeout each (a node that does
 * not answer: 60 s for one call, `GET orders/event-poller/status` and `PUT
 * orders/sync` hung past 45 s in the fault-injection suite) and then
 * returned `undefined` - an infrastructure failure read by every caller as
 * "the chain has nothing" (e.g. no owner, no metadata).
 *
 * Now: at most RPC_CALL_ATTEMPTS tries within RPC_CALL_BUDGET_MS in all, then
 * a TransientError (503 at the HTTP boundary, a poller retries); a node that
 * ANSWERED with nothing keeps that answer.
 */
import { TransientError } from '@/common/utils/poller-retry';
import { RPC_CALL_ATTEMPTS, RPC_CALL_BUDGET_MS, RpcCall } from './rpc-handler.service';

declare const describe: any, it: any, expect: any, jest: any;

const handler = () => ({
  incrCounter: jest.fn(),
  resetRpcIndex: jest.fn(),
  switchRpcIndex: jest.fn(),
});

class Reader {
  rpcHandlerService = handler();
  constructor(private readonly answer: () => Promise<unknown>) {}
  @RpcCall({ chainIdFn: () => 1868 })
  async read(): Promise<unknown> {
    return this.answer();
  }
}

describe('review 8: @RpcCall is bounded and never turns a failure into "no answer"', () => {
  it(`a node that never answers: TransientError within the budget (${RPC_CALL_BUDGET_MS} ms), not undefined after 60 s`, async () => {
    jest.useFakeTimers();
    try {
      const reader = new Reader(() => new Promise(() => undefined));
      const result = reader.read().then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await jest.advanceTimersByTimeAsync(RPC_CALL_BUDGET_MS + 10);
      const outcome: any = await Promise.race([result, Promise.resolve('pending')]);
      expect(outcome).not.toBe('pending');
      expect(outcome.error).toBeInstanceOf(TransientError);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a node that fails every try: TransientError after RPC_CALL_ATTEMPTS tries, the endpoint switched', async () => {
    const answer = jest.fn(async () => {
      throw new Error('header not found');
    });
    const reader = new Reader(answer);
    await expect(reader.read()).rejects.toBeInstanceOf(TransientError);
    expect(answer).toHaveBeenCalledTimes(RPC_CALL_ATTEMPTS);
    expect(reader.rpcHandlerService.switchRpcIndex).toHaveBeenCalled();
  });

  it('a contract revert is the contract\'s answer: "nothing" at once, no retry (e2e 15: a tokenURI that reverts is parked, not retried as an outage)', async () => {
    const answer = jest.fn(async () => {
      throw Object.assign(new Error('execution reverted'), { code: 3, data: '0xdeadbeef' });
    });
    expect(await new Reader(answer).read()).toBeUndefined();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it('a node that answers with nothing keeps that answer; a later success is returned', async () => {
    expect(await new Reader(async () => undefined).read()).toBeUndefined();
    let n = 0;
    expect(
      await new Reader(async () => {
        n += 1;
        if (n === 1) throw new Error('timeout');
        return 42;
      }).read(),
    ).toBe(42);
  });
});
