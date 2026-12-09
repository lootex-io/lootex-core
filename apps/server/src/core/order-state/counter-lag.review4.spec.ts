import { ChainFacts, OrderState, decideOpenState } from './order-state';
import { OrderStateService } from './order-state.service';
import { isTransientError } from '@/common/utils/poller-retry';

declare const describe: any, it: any, expect: any, jest: any;

/**
 * Review 4 (decideOpenState review, specs/OrderLifecycle.tla guard
 * "counterLag", S8b / S9): an order is stored only with the counter Seaport
 * has at that moment and counters only grow, so a chain counter LOWER than
 * the order's comes from a node that is behind. As found any mismatch
 * cancelled the order for good; now only a HIGHER counter voids it, a lower
 * one is a transient error (the read is retried, nothing is written).
 */
const facts = (counter: string): ChainFacts => ({
  status: { isValidated: false, isCancelled: false, totalFilled: '0', totalSize: '0' },
  counter,
  now: 1000,
  offerItems: [{ itemType: 2, startAmount: '1', ownsToken: true, approved: true }],
});

describe('counter read from a node that is behind (review 4)', () => {
  const order = { endTime: 2000, counter: '1' };

  it('decideOpenState: a higher chain counter cancels, a lower one decides nothing', () => {
    expect(decideOpenState(order, facts('2'))).toBe(OrderState.CANCELLED);
    expect(decideOpenState(order, facts('1'))).toBe(OrderState.ACTIVE);
    expect(decideOpenState(order, facts('0'))).not.toBe(OrderState.CANCELLED);
  });

  it('revalidate: a lagging counter is a transient error and nothing is written', async () => {
    const transition = jest.fn().mockResolvedValue([]);
    const query = jest.fn().mockResolvedValue([[{ id: 'o' }]]);
    const service: any = Object.assign(Object.create(OrderStateService.prototype), {
      logger: { warn: jest.fn(), error: jest.fn() },
      seaportOrderRepository: {
        findOne: async () => ({
          id: 'o', status: 'active', version: 3, endTime: 2000, counter: '1',
          createdAt: new Date().toISOString(),
          SeaportOrderAssets: [],
        }),
      },
      // review 7 Y4: one read session per derivation; its block is not
      // COUNTER_SETTLE_SECONDS past the order's creation, so the lower
      // counter is still "a node behind" (decision 37): transient, nothing
      // written
      openReadSession: async () => ({ block: 1, blockTimestamp: async () => Date.now() / 1000 }),
      readChainIn: async () => facts('0'),
      readsOf: async () => ({ chainReadBlock: null, counterReadBlockTime: null }),
      observedBlock: async () => 0,
      sequelize: { transaction: async (fn: (t: unknown) => unknown) => fn({}), query },
      transition,
      writeRemaining: jest.fn(),
      afterTransition: jest.fn(),
    });
    let error: unknown;
    try {
      await service.revalidate('o', { observed: true, reason: 'test' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeDefined();
    expect(isTransientError(error)).toBe(true);
    expect(transition).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});
