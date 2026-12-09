import { OrderService } from '@/api/v3/order/order.service';
import { OrderTasksService } from './order.sync.service';

jest.mock('@/api/v3/order/order.service');

describe('OrderTasksService', () => {
  it('handleCron sweeps expired orders', async () => {
    const assetExtraRepository = { findAll: jest.fn().mockResolvedValue([]) };
    const orderService = {
      syncExpiredOrders: jest.fn().mockResolvedValue({}),
    } as unknown as OrderService;
    const service = new OrderTasksService(
      assetExtraRepository as any,
      null,
      null,
      { query: jest.fn().mockResolvedValue([]) } as any,
      orderService,
      null,
      // the overlap lock (review 2): always free here
      { setIfAbsent: jest.fn().mockResolvedValue(true), delCache: jest.fn() } as any,
      null as any, // OrderStateService (W7 H5)
    );

    await service.handleCron();

    expect(orderService.syncExpiredOrders).toHaveBeenCalled();
  });
});
