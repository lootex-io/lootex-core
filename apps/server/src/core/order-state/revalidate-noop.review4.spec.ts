import { ChainFacts } from './order-state';
import { OrderStateService } from './order-state.service';

declare const describe: any, it: any, expect: any, jest: any;

/**
 * Review 4, W8 H2.3 (orchestrator default, NOT yet confirmed by the product
 * owner): a revalidate whose chain read changes nothing - same state, no
 * remaining quantity to lower - writes nothing: no version bump, no
 * transaction (a self-loop of the statechart, T9).
 */
const facts = (totalFilled = '0'): ChainFacts => ({
  status: { isValidated: false, isCancelled: false, totalFilled, totalSize: totalFilled === '0' ? '0' : '2' },
  counter: '0',
  now: 1000,
  offerItems: [{ itemType: 3, startAmount: '2', balance: '5', approved: true }],
});

const serviceFor = (availableAmount: string | null, chain: ChainFacts) => {
  const transaction = jest.fn(async (fn: (t: unknown) => unknown) => fn({}));
  const query = jest.fn().mockResolvedValue([[{ id: 'o' }]]);
  const service: any = Object.assign(Object.create(OrderStateService.prototype), {
    logger: { warn: jest.fn(), error: jest.fn() },
    seaportOrderRepository: {
      findOne: async () => ({
        id: 'o', status: 'active', version: 3, endTime: 2000, counter: '0',
        SeaportOrderAssets: [{ side: 0, itemType: 3, startAmount: '2', availableAmount }],
      }),
    },
    // review 7 Y4: one read session per derivation (its block and timestamp)
    openReadSession: async () => ({ block: 10, blockTimestamp: async () => 1_000 }),
    readChainIn: async () => chain,
    // review 6 X2: the blocks recorded on the row, the observed block (a row
    // whose creation-time counter read is recorded: review 7 backfills it
    // once for a row without one, see order-state.review7.spec.ts)
    readsOf: async () => ({ chainReadBlock: null, counterReadBlockTime: 900 }),
    observedBlock: async () => 0,
    sequelize: { transaction, query },
    transition: jest.fn().mockResolvedValue([]),
    writeRemaining: jest.fn(),
    afterTransition: jest.fn(),
  });
  return { service, transaction, query };
};

describe('revalidate writes nothing when nothing changed (W8 H2.3)', () => {
  it('same state and nothing to lower: no transaction, no version bump', async () => {
    const { service, transaction, query } = serviceFor('2', facts());
    expect(await service.revalidate('o', { observed: true, reason: 'test' })).toBe('active');
    expect(transaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('a remaining quantity to lower is still written (with the version check)', async () => {
    const { service, transaction, query } = serviceFor('2', facts('1'));
    expect(await service.revalidate('o', { observed: true, reason: 'test' })).toBe('active');
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalled(); // the version claim
    expect(service.writeRemaining).toHaveBeenCalled();
  });

  it('an unknown stored remaining quantity is written', async () => {
    const { service, transaction } = serviceFor(null, facts());
    await service.revalidate('o', { observed: true, reason: 'test' });
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
