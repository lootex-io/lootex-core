import { Test, TestingModule } from '@nestjs/testing';
import { CurrencyTasksService } from '@/microservice/currency-price/currency.price.service';
import { CurrencyService } from '@/core/third-party-api/currency/currency.service';
import { CacheModule } from '@/common/cache';

const CurrencyServiceMock = jest.mock(
  '@/core/third-party-api/currency/currency.service',
);

describe('CurrencyTasksService', () => {
  let service: CurrencyTasksService;
  let currencyService: CurrencyService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [CacheModule.register()],
      providers: [CurrencyTasksService, CurrencyService],
    })
      .overrideProvider(CurrencyService)
      .useValue(CurrencyServiceMock)
      .compile();

    service = module.get<CurrencyTasksService>(CurrencyTasksService);
    currencyService = module.get<CurrencyService>(CurrencyService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('CurrencyTasksService.handleTimeout', async () => {
    currencyService.updatePricesToCache = jest
      .fn()
      .mockResolvedValue({});
    const updatePricesToCache = jest.spyOn(
      currencyService,
      'updatePricesToCache',
    );
    await service.handleTimeout();
    expect(updatePricesToCache).toHaveBeenCalled();
  });

  it('CurrencyTasksService.handleCron', async () => {
    currencyService.updatePricesToCache = jest
      .fn()
      .mockResolvedValue({});
    const updatePricesToCache = jest.spyOn(
      currencyService,
      'updatePricesToCache',
    );
    await service.handleCron();
    expect(updatePricesToCache).toHaveBeenCalled();
  });
});
