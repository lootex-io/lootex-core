/**
 * Throttler review (second round): who the rate limiter counts, and which
 * routes get the tighter limit.
 */
import 'reflect-metadata';
import * as express from 'express';
import { Reflector } from '@nestjs/core';
import { ThrottlerException } from '@nestjs/throttler';
import { AuthController } from '@/api/v3/auth/auth.controller';
import { OrderController } from '@/api/v3/order/order.controller';
import { AssetController } from '@/api/v3/asset/asset.controller';
import { CollectionController } from '@/api/v3/collection/collection.controller';
import {
  AppThrottlerGuard,
  STRICT_THROTTLE_METADATA,
  strictLimit,
  trustProxySetting,
} from './throttle';

const trustFn = (setting: unknown) => {
  const app = express();
  app.set('trust proxy', setting);
  return app.get('trust proxy fn') as (addr: string, hop: number) => boolean;
};

describe('throttler: client address', () => {
  const saved = process.env.THROTTLER_TRUST_PROXY;
  afterAll(() => {
    if (saved === undefined) delete process.env.THROTTLER_TRUST_PROXY;
    else process.env.THROTTLER_TRUST_PROXY = saved;
  });

  it('T16: by default X-Forwarded-For is believed from nobody, private peers included', () => {
    for (const unset of [undefined, '', '  ']) {
      if (unset === undefined) delete process.env.THROTTLER_TRUST_PROXY;
      else process.env.THROTTLER_TRUST_PROXY = unset;
      expect(trustProxySetting()).toBe(false);
      const trust = trustFn(trustProxySetting());
      // a client that reaches the API directly does not choose its address
      expect(trust('203.0.113.7', 0)).toBe(false);
      expect(trust('2001:db8::1', 0)).toBe(false);
      // nor does another container on the Docker network / a LAN peer
      expect(trust('127.0.0.1', 0)).toBe(false);
      expect(trust('172.18.0.3', 0)).toBe(false);
      expect(trust('10.0.0.5', 0)).toBe(false);
    }
  });

  it('an explicit THROTTLER_TRUST_PROXY list (e.g. the old private-range default) is still honoured', () => {
    process.env.THROTTLER_TRUST_PROXY = 'loopback, uniquelocal';
    const trust = trustFn(trustProxySetting());
    expect(trust('127.0.0.1', 0)).toBe(true);
    expect(trust('172.18.0.3', 0)).toBe(true);
    expect(trust('203.0.113.7', 0)).toBe(false);
    process.env.THROTTLER_TRUST_PROXY = '1';
    expect(trustProxySetting()).toBe(1);
  });

  it('THROTTLER_TRUST_PROXY=false ignores X-Forwarded-For; a number counts hops', () => {
    process.env.THROTTLER_TRUST_PROXY = 'false';
    expect(trustFn(trustProxySetting())('127.0.0.1', 0)).toBe(false);
    process.env.THROTTLER_TRUST_PROXY = '2';
    expect(trustProxySetting()).toBe(2);
  });
});

describe('throttler: expensive and stateful routes have the strict limit', () => {
  const strictRoutes: [string, any, string][] = [
    ['POST auth/challenge/get', AuthController, 'getChallenge'],
    ['POST auth/web3/sign-in', AuthController, 'signIn'],
    ['POST orders', OrderController, 'createSeaportOrder'],
    ['POST orders/bulk', OrderController, 'createBulkSeaportOrder'],
    ['POST orders/certification', OrderController, 'getOrdersCertification'],
    ['PUT orders/sync/:chainId/:txHash', OrderController, 'syncSeaportOrderByTxHash'],
    ['GET orders/sync', OrderController, 'syncSeaportOrder'],
    ['PUT orders/best-listing', OrderController, 'cacheBestListing'],
    ['PUT assets/fetch', AssetController, 'fetchHoldingAssets'],
    ['POST assets/fetch', AssetController, 'fetchAssets'],
    ['POST assets/syncCollection', AssetController, 'syncCollection'],
    ['POST assets/:chain/:contract/sync', AssetController, 'syncContractAssets'],
    ['POST assets/:chain/:contract/:tokenId/sync', AssetController, 'syncAsset'],
    ['PUT assets/user/holding', AssetController, 'syncAssetUserHolding'],
    ['PUT collections/:slug', CollectionController, 'updateCollection'],
  ];
  it.each(strictRoutes)('%s', (_route, controller, handler) => {
    expect(Reflect.getMetadata(STRICT_THROTTLE_METADATA, controller.prototype[handler])).toBe(true);
  });

  it('the strict limit is a tenth of the global one (at least 1) and is enforced', async () => {
    expect(strictLimit(100)).toBe(10);
    expect(strictLimit(5)).toBe(1);
    const hits = new Map<string, number>();
    const storage = {
      storage: {},
      increment: async (key: string) => {
        hits.set(key, (hits.get(key) ?? 0) + 1);
        return { totalHits: hits.get(key), timeToExpire: 10 };
      },
    };
    const guard = new AppThrottlerGuard({ ttl: 10, limit: 100 }, storage as any, new Reflector());
    const res = { header: jest.fn() };
    const context = {
      getHandler: () => OrderController.prototype.createSeaportOrder,
      getClass: () => OrderController,
      switchToHttp: () => ({ getRequest: () => ({ ip: '203.0.113.7', headers: {} }), getResponse: () => res }),
    } as any;
    for (let i = 0; i < 10; i++) await expect(guard.canActivate(context)).resolves.toBe(true);
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(ThrottlerException);
  });
});
