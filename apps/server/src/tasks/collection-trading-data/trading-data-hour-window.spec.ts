/**
 * Review 4 (W8, B11 trading-data job): the hourly volume window was
 * `start_time >= :startTime AND start_time <= :endTime`, so a sale at exactly
 * HH:00:00 was counted in two consecutive hours. The window is half-open.
 */
import { CollectionTradingDataService } from './collection-trading-data.service';

jest.mock('@/api/v3/collection/collection.service', () => ({
  CollectionService: class {},
}));

describe('trading data: hourly window', () => {
  it('is [start, end): the end of one hour is the start of the next', async () => {
    const sequelize = {
      query: jest.fn().mockResolvedValue([]),
      transaction: jest.fn(),
    };
    const service = new CollectionTradingDataService(
      {} as any,
      sequelize as any,
      { findOne: jest.fn().mockResolvedValue(null), create: jest.fn() } as any,
      { bulkCreate: jest.fn() } as any,
      {
        acquire: jest.fn().mockResolvedValue(true),
        renew: jest.fn().mockResolvedValue(true),
        release: jest.fn().mockResolvedValue(true),
      } as any,
    );
    await service._recordCollectionTradingData();
    const volumeSql = String(sequelize.query.mock.calls[0][0]);
    expect(volumeSql).toMatch(/soh\.start_time >= :startTime/);
    expect(volumeSql).toMatch(/soh\.start_time < :endTime/);
    expect(volumeSql).not.toMatch(/soh\.start_time <= :endTime/);
  });
});
