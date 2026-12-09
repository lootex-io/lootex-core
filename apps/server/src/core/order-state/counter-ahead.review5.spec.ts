import { ChainFacts, COUNTER_SETTLE_SECONDS, OrderState, decideOpenState } from './order-state';
import { OrderStateService } from './order-state.service';
import { TransientError, isTransientError } from '@/common/utils/poller-retry';
import { withSideFailureSink } from '@/common/utils/side-failures';
import { atBlock, atObserved } from './read-at';

declare const describe: any, it: any, expect: any, jest: any;

/**
 * Review 5 V1 (orchestrator default, NOT yet confirmed by the product
 * owner): an open order whose stored counter is ABOVE its maker's on-chain
 * counter. As found (review 4) every such read was "a node that is behind":
 * revalidate threw a transient error for ever, and a poller whose event
 * reached the order (a transfer / sale of its token) never got past it.
 * Now the counter is read again at the head of a node, pinned to that
 * block; if the block is COUNTER_SETTLE_SECONDS past the order's creation
 * the answer is final and the order is invalidated (Seaport refuses it).
 * Model: specs/OrderLifecycle.tla "counterAhead", OrderLifecycle.ahead*.cfg.
 */
const facts = (counter: string, counterSettled?: boolean): ChainFacts => ({
  status: { isValidated: false, isCancelled: false, totalFilled: '0', totalSize: '0' },
  counter,
  counterSettled,
  now: 1000,
  offerItems: [{ itemType: 2, startAmount: '1', ownsToken: true, approved: true }],
});

describe('decideOpenState: a stored counter above the chain counter (review 5 V1)', () => {
  const order = { endTime: 2000, counter: '5' };

  it('a lower counter read at a settled block invalidates the order', () => {
    expect(decideOpenState(order, facts('3', true))).toBe(OrderState.INVALIDATED);
  });

  it('a lower counter not read at a settled block decides nothing (decision 37)', () => {
    expect(decideOpenState(order, facts('3'))).toBeNull();
    expect(decideOpenState(order, facts('3', false))).toBeNull();
  });

  it('a higher counter cancels, an equal one is decided as before', () => {
    expect(decideOpenState(order, facts('6', true))).toBe(OrderState.CANCELLED);
    expect(decideOpenState(order, facts('5', true))).toBe(OrderState.ACTIVE);
  });

  it('a counter no Seaport order can carry (quarantined "1.5", "-1", "abc") is invalidated', () => {
    for (const counter of ['1.5', '-1', 'abc', '']) {
      expect(decideOpenState({ endTime: 2000, counter }, facts('1'))).toBe(OrderState.INVALIDATED);
      expect(decideOpenState({ endTime: 2000, counter }, facts('2'))).toBe(OrderState.INVALIDATED);
    }
  });
});

const createdAt = '2026-12-01T00:00:00.000Z';
const createdS = Date.parse(createdAt) / 1000;

const serviceFor = (counterAtHead: { counter: string; blockTimestamp: number }) => {
  const transition = jest.fn(async (ids: string[], to: OrderState) =>
    ids.map((id) => ({ id, hash: `0x${id}`, chainId: 1, to })),
  );
  const query = jest.fn().mockResolvedValue([[{ id: 'o' }]]);
  const service: any = Object.assign(Object.create(OrderStateService.prototype), {
    logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
    seaportOrderRepository: {
      findOne: async () => ({
        id: 'o',
        status: 'active',
        version: 3,
        endTime: 2000,
        counter: '5',
        chainId: 1,
        offerer: '0x' + 'a'.repeat(40),
        exchangeAddress: '0x' + 'b'.repeat(40),
        createdAt,
        SeaportOrderAssets: [],
      }),
    },
    // review 7 Y4: one read session per derivation - the counter read at
    // the session's block (the head of a node at or past the required
    // block) and that block's timestamp decide together (as found a second
    // counter read at a newer head did; the one block per derivation of
    // specs/ReadSession.tla R2 replaces it: a later derivation reads a newer
    // head)
    openReadSession: jest.fn(async () => ({ block: 1, blockTimestamp: async () => counterAtHead.blockTimestamp })),
    readChainIn: async () => facts(counterAtHead.counter),
    // review 6 X2: the blocks recorded on the row, the observed block
    readsOf: async () => ({ chainReadBlock: null, counterReadBlockTime: null }),
    observedBlock: async () => 0,
    sequelize: { transaction: async (fn: (t: unknown) => unknown) => fn({}), query },
    transition,
    writeRemaining: jest.fn(),
    afterTransition: jest.fn(),
  });
  return { service, transition };
};

describe('revalidate: a counter-ahead order converges (review 5 V1)', () => {
  it('still lower at a settled head: invalidated (no transient error for ever)', async () => {
    const { service, transition } = serviceFor({
      counter: '3',
      blockTimestamp: createdS + COUNTER_SETTLE_SECONDS + 1,
    });
    expect(await service.revalidate('o', atObserved('test'))).toBe(OrderState.INVALIDATED);
    expect(service.openReadSession).toHaveBeenCalledTimes(1);
    expect(transition).toHaveBeenCalledWith(['o'], OrderState.INVALIDATED, expect.anything());
  });

  it('a head younger than the order + margin: still "node behind", transient, nothing written', async () => {
    const { service, transition } = serviceFor({ counter: '3', blockTimestamp: createdS + 10 });
    let error: unknown;
    try {
      await service.revalidate('o', atObserved('test'));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(TransientError);
    expect(isTransientError(error)).toBe(true);
    expect(transition).not.toHaveBeenCalled();
  });

  it('the session read at the head (counter equal): decided as usual, nothing invalidated', async () => {
    const { service, transition } = serviceFor({
      counter: '5',
      blockTimestamp: createdS + COUNTER_SETTLE_SECONDS + 1,
    });
    expect(await service.revalidate('o', atObserved('test'))).toBe(OrderState.ACTIVE);
    expect(transition).not.toHaveBeenCalled();
  });
});

describe('revalidateListingsOfAsset: one order that can not be re-derived does not fail the event (review 5 V1)', () => {
  const serviceWith = (failing: Record<string, Error>) => {
    const revalidated: string[] = [];
    const service: any = Object.assign(Object.create(OrderStateService.prototype), {
      logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
      openListingsOfAsset: async () => ['a', 'b', 'c'],
      revalidate: jest.fn(async (id: string) => {
        if (failing[id]) throw failing[id];
        revalidated.push(id);
        return OrderState.ACTIVE;
      }),
    });
    // the read path's per-order throttle lets every order through here
    service.revalidateThrottled = (id: string) => service.revalidate(id);
    return { service, revalidated };
  };

  it('in a poller round: a failing order (transient for ever, or deterministic) is recorded, the others are re-derived', async () => {
    const { service, revalidated } = serviceWith({
      a: new TransientError('node behind'),
      b: new Error('row can not be written'),
    });
    const sink = jest.fn(async () => undefined);
    const result: any = await withSideFailureSink(sink, () =>
      service.revalidateListingsOfAsset('asset', undefined, undefined, atBlock(77, 'test')),
    );
    expect(revalidated).toEqual(['c']);
    expect(result.failed.map((f: { id: string }) => f.id)).toEqual(['a', 'b']);
    expect(sink).toHaveBeenCalledTimes(2);
    expect((sink.mock.calls[0] as unknown[])[2]).toEqual({ blockNumber: 77 });
  });

  it('outside a poller round (a GET): only logged, nothing recorded, nothing thrown', async () => {
    const { service, revalidated } = serviceWith({ a: new Error('x') });
    const result = await service.revalidateListingsOfAsset('asset', undefined, { max: 50 }, atObserved('test'));
    expect(revalidated).toEqual(['b', 'c']);
    expect(result.failed.map((f: { id: string }) => f.id)).toEqual(['a']);
    expect(service.logger.warn).toHaveBeenCalled();
  });

  it('a failure that can not be recorded fails the event (it is retried: the safe direction)', async () => {
    const { service } = serviceWith({ a: new Error('x') });
    await expect(
      withSideFailureSink(
        async () => {
          throw new Error('dead letter store down');
        },
        () => service.revalidateListingsOfAsset('asset', undefined, undefined, atBlock(1, 'test')),
      ),
    ).rejects.toThrow(/dead letter store down/);
  });
});
