import { CollectionTradingDataService } from './collection-trading-data.service';

jest.mock('@/api/v3/collection/collection.service', () => ({
  CollectionService: class {},
}));

/**
 * Review 2 (tasks/*): the hourly record is written in one transaction with
 * its log row. Before, a failure between the two left the trading rows
 * without the log row, and the next run wrote the same hour again (double
 * volume).
 */
describe('CollectionTradingDataService._recordCollectionTradingData', () => {
  it('writes the trading rows and the log row in one transaction', async () => {
    const t = { id: 'tx' };
    const sequelize = {
      query: jest
        .fn()
        .mockResolvedValueOnce([
          { volume: '1', count: '1', contract_address: '0xabc', chain_id: '1' },
        ])
        .mockResolvedValueOnce([]),
      transaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(t)),
    };
    const logRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
    };
    const dataRepo = { bulkCreate: jest.fn().mockResolvedValue([]) };
    // job locks of runExclusive (owner token, T9): free
    const cache = {
      acquire: jest.fn().mockResolvedValue(true),
      renew: jest.fn().mockResolvedValue(true),
      release: jest.fn().mockResolvedValue(true),
    };
    const service = new CollectionTradingDataService(
      {} as any,
      sequelize as any,
      logRepo as any,
      dataRepo as any,
      cache as any,
    );
    await service._recordCollectionTradingData();
    expect(dataRepo.bulkCreate).toHaveBeenCalledTimes(1);
    expect(dataRepo.bulkCreate.mock.calls[0][1]).toMatchObject({ transaction: t });
    expect(logRepo.create.mock.calls[0][1]).toMatchObject({ transaction: t });
  });

  it('does not run twice at once (another replica holds the lock)', async () => {
    const sequelize = { query: jest.fn(), transaction: jest.fn() };
    const logRepo = { findOne: jest.fn(), create: jest.fn() };
    // job locks of runExclusive: held by another replica
    const cache = {
      acquire: jest.fn().mockResolvedValue(false),
      renew: jest.fn(),
      release: jest.fn(),
    };
    const service = new CollectionTradingDataService(
      {} as any,
      sequelize as any,
      logRepo as any,
      { bulkCreate: jest.fn() } as any,
      cache as any,
    );
    await service._recordCollectionTradingData();
    expect(logRepo.findOne).not.toHaveBeenCalled();
    expect(sequelize.query).not.toHaveBeenCalled();
  });
});
