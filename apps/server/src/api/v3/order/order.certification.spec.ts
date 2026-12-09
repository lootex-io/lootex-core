/**
 * `POST orders/certification` is public and took a bare array of any length;
 * every element, also a made-up hash, was answered through `@Cacheable` and so
 * left one Redis key behind for an hour (unbounded Redis writes).
 */
import { HttpException } from '@nestjs/common';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { OrderService } from './order.service';
import { CERTIFICATION_MAX_ORDERS } from './order.dto';

const order = (n: number) => ({
  hash: `0x${n.toString(16).padStart(64, '0')}`,
  exchangeAddress: `0x${'5e'.repeat(20)}`,
  chainId: `${ActiveChainConfig.id}`,
});

const serviceWith = (known: string[]) => {
  const service = Object.assign(Object.create(OrderService.prototype), {
    logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
    seaportOrderRepository: {
      findAll: jest.fn(async () => known.map((hash) => ({ hash }))),
      findOne: jest.fn(async () => null),
    },
  }) as OrderService;
  const certify = jest
    .spyOn(service, 'getOrderCertification')
    .mockImplementation(async (o: any) => ({ orderHash: o.hash, isOrderFind: true }) as any);
  jest.spyOn(service, 'getDbOrderStatus').mockImplementation(async () => null);
  return { service, certify };
};

describe('POST orders/certification', () => {
  it('does not run (and cache) the certification of an order the server does not have', async () => {
    const { service, certify } = serviceWith([order(1).hash]);
    const result = await service.getOrdersCertification([order(1), order(2), order(3)] as any);
    expect(certify).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(3);
    expect((result[1] as any).certification.isOrderFind).toBe(false);
  });

  it(`refuses more than ${CERTIFICATION_MAX_ORDERS} orders`, async () => {
    const { service, certify } = serviceWith([]);
    const many = Array.from({ length: CERTIFICATION_MAX_ORDERS + 1 }, (_, i) => order(i));
    await expect(service.getOrdersCertification(many as any)).rejects.toBeInstanceOf(HttpException);
    expect(certify).not.toHaveBeenCalled();
  });
});
