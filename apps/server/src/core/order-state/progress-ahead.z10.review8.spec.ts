import {
  OBSERVED_AHEAD_CLAMP_MS,
  OBSERVED_AHEAD_CONTINUITY_MS,
  OrderStateService,
  READ_RETRY,
} from './order-state.service';
import { atBlock, atObserved, strictly } from './read-at';
import { OrderService } from '@/api/v3/order/order.service';
import { isTransientError } from '@/common/utils/poller-retry';

declare const describe: any, it: any, expect: any, jest: any, beforeAll: any, afterAll: any;

/**
 * Review 8 Z10 (model: specs/ReadSession.tla "continuousLag" R6,
 * "strictNoClamp" R7). The Y6 clamp lets a read path decide from the highest
 * head when the saved poller progress has been above every head for
 * OBSERVED_AHEAD_CLAMP_MS.
 *  - As found the start of a lag survived idle periods: a brief lag minutes
 *    after an earlier one clamped at once (a decision from a head below a
 *    block the pollers had consumed). Now the lag must be continuous.
 *  - As found the clamp applied to POST orders and GET orders/sync too: an
 *    order could be stored `active` although its token was sold in a block
 *    already consumed. Now those answer 503 ("behind") instead.
 */
const HEAD = 100;
const OBSERVED = HEAD + 5;

const serviceAt = (heads: { value: number }) => {
  const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  const provider = { getBlockNumber: async () => heads.value };
  const service: any = Object.assign(Object.create(OrderStateService.prototype), {
    logger,
    rpcHandlerService: { createStaticJsonRpcProvider: () => provider, switchRpcIndex: jest.fn() },
    observedBlock: async () => OBSERVED,
  });
  return { service, logger };
};

const outcome = (promise: Promise<unknown>) =>
  promise.then(
    (value: any) => ({ block: value?.block as number | undefined, error: undefined as unknown }),
    (error) => ({ block: undefined, error }),
  );

describe('Z10: the progress-ahead clamp', () => {
  const base = READ_RETRY.baseMs;
  let now = 1_800_000_000_000;
  beforeAll(() => {
    READ_RETRY.baseMs = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterAll(() => {
    READ_RETRY.baseMs = base;
    (Date.now as any).mockRestore?.();
  });

  it('a brief lag after an idle period does not clamp: the lag must be continuous', async () => {
    const chain = 8101;
    const heads = { value: HEAD };
    const { service, logger } = serviceAt(heads);
    // a first brief lag
    expect(isTransientError((await outcome(service.openReadSession(chain, atObserved('read path')))).error)).toBe(true);
    // the node recovers, nobody reads for five minutes
    now += 5 * 60_000;
    // a second brief lag: "behind", as at the start of any lag - not clamped
    const again = await outcome(service.openReadSession(chain, atObserved('read path')));
    expect(again.block).toBeUndefined();
    expect(isTransientError(again.error)).toBe(true);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('a continuous lag clamps a read path after OBSERVED_AHEAD_CLAMP_MS', async () => {
    const chain = 8102;
    const { service } = serviceAt({ value: HEAD });
    const start = now;
    while (now - start < OBSERVED_AHEAD_CLAMP_MS) {
      await outcome(service.openReadSession(chain, atObserved('read path')));
      now += OBSERVED_AHEAD_CONTINUITY_MS / 2;
    }
    expect((await outcome(service.openReadSession(chain, atObserved('read path')))).block).toBe(HEAD);
  });

  it('a creation-time or sync decision is never clamped: 503 ("behind") for as long as the lag lasts', async () => {
    const chain = 8103;
    const { service } = serviceAt({ value: HEAD });
    const start = now;
    while (now - start <= OBSERVED_AHEAD_CLAMP_MS + OBSERVED_AHEAD_CONTINUITY_MS) {
      await outcome(service.openReadSession(chain, atObserved('read path')));
      now += OBSERVED_AHEAD_CONTINUITY_MS / 2;
    }
    // a read path is clamped by now ...
    expect((await outcome(service.openReadSession(chain, atObserved('read path')))).block).toBe(HEAD);
    // ... POST orders, GET orders/sync and a strict block read are not
    for (const at of [
      strictly(atObserved('POST orders: creation-time derivation')),
      strictly(atObserved('GET orders/sync')),
      strictly(atBlock(HEAD - 1, 'PUT orders/sync')),
    ]) {
      const read = await outcome(service.openReadSession(chain, at));
      expect(read.block).toBeUndefined();
      expect(isTransientError(read.error)).toBe(true);
    }
  });

  it('POST orders asks for strict reads (both the first and the confirming session)', async () => {
    const openReadSession = jest
      .fn()
      .mockResolvedValueOnce({ block: 100, blockTimestamp: async () => 1 })
      .mockResolvedValueOnce({ block: 101, blockTimestamp: async () => 2 });
    const service: any = Object.assign(Object.create(OrderService.prototype), {
      logger: { warn: jest.fn(), debug: jest.fn(), log: jest.fn() },
      orderStateService: {
        openReadSession,
        // "not funded" at the first block: confirmed at a newer one
        readChainIn: jest.fn(async () => ({
          status: { isValidated: false, isCancelled: false, totalFilled: '0', totalSize: '0' },
          counter: '0',
          now: 1_000,
          offerItems: [{ itemType: 1, startAmount: '100', balance: '0', approved: true }],
        })),
      },
    });
    await service.readChainForCreation({
      hash: `0x${'cd'.repeat(32)}`,
      chainId: 1868,
      offerer: '0x00000000000000000000000000000000000000b1',
      exchangeAddress: '0x0000000000000068f116a894984e2db1123eb395',
      conduitKey: `0x${'0'.repeat(64)}`,
      counter: '0',
      endTime: 4_000_000_000,
      offer: [{ itemType: 1, token: '0x' + 'e'.repeat(40), identifierOrCriteria: '0', startAmount: '100' }],
      consideration: [{ itemType: 2, token: '0x' + 'f'.repeat(40), identifierOrCriteria: '7', startAmount: '1' }],
    });
    expect(openReadSession).toHaveBeenCalledTimes(2);
    for (const call of openReadSession.mock.calls) expect(call[1]).toMatchObject({ strict: true });
  });
});
