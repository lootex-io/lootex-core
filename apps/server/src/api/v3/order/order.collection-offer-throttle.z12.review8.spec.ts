/**
 * Review 8 Z12(a): `GET orders/collection-offer?force=true` writes a
 * state-store key and re-checks offers on chain; as found it had only the
 * global limit. Now a forced request has the strict limit (a tenth); the
 * plain cached read keeps the global one. (That the slug is checked before
 * the key is written: core/dao/best-collection-offer.z11.review8.dbtest.ts.)
 */
import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { ThrottlerException } from '@nestjs/throttler';
import { OrderController, forcedCollectionOffer } from './order.controller';
import { AppThrottlerGuard } from '@/common/guards/throttle';

declare const describe: any, it: any, expect: any, jest: any;

const guardFor = () => {
  const hits = new Map<string, number>();
  const storage = {
    storage: {},
    increment: async (key: string) => {
      hits.set(key, (hits.get(key) ?? 0) + 1);
      return { totalHits: hits.get(key), timeToExpire: 10 };
    },
  };
  return new AppThrottlerGuard({ ttl: 10, limit: 100 }, storage as any, new Reflector());
};

const contextFor = (query: Record<string, unknown>, ip: string) =>
  ({
    getHandler: () => OrderController.prototype.getCollectionOffer,
    getClass: () => OrderController,
    switchToHttp: () => ({
      getRequest: () => ({ ip, headers: {}, query }),
      getResponse: () => ({ header: jest.fn() }),
    }),
  }) as any;

describe('Z12(a): a forced best-collection-offer rebuild has the strict limit', () => {
  it('force=true: 10 per window, the 11th is refused', async () => {
    const guard = guardFor();
    const context = contextFor({ slug: 's', force: 'true' }, '203.0.113.20');
    for (let i = 0; i < 10; i++) await expect(guard.canActivate(context)).resolves.toBe(true);
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('without force: the global limit', async () => {
    const guard = guardFor();
    const context = contextFor({ slug: 's' }, '203.0.113.21');
    for (let i = 0; i < 50; i++) await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  it('reads force as QueryBoolPipe does', () => {
    for (const forced of ['true', '1', 'TRUE', 'yes', ['false', 'true']]) expect(forcedCollectionOffer(forced)).toBe(true);
    for (const plain of [undefined, '', 'false', '0', ['true', 'false']]) expect(forcedCollectionOffer(plain)).toBe(false);
  });
});
