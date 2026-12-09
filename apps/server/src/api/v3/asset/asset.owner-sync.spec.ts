/**
 * Review 3 (W4 B4): `PUT assets/fetch` refreshes any wallet. The cap of
 * running refreshes was per process (4 per API replica); it is now
 * deployment-wide: one of 4 Redis slots, released when the refresh ends.
 */
import { HttpException } from '@nestjs/common';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { AssetController } from './asset.controller';

const redis = () => {
  const keys = new Set<string>();
  return {
    keys,
    setIfAbsent: jest.fn(async (key: string) => {
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    }),
    getCache: jest.fn(async () => undefined),
    setCache: jest.fn(async () => undefined),
    delCache: jest.fn(async (key: string) => keys.delete(key)),
  };
};

const controller = (cacheService: ReturnType<typeof redis>, refresh: Promise<void>) =>
  Object.assign(Object.create(AssetController.prototype), {
    logger: { debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
    configService: { get: () => '300' },
    cacheService,
    assetService: { updateAssetsByQueue: jest.fn(() => refresh) },
  }) as AssetController;

const wallet = (i: number) => `0x${i.toString(16).padStart(40, '0')}`;

describe('PUT assets/fetch: deployment-wide cap of running wallet refreshes', () => {
  it('a 5th refresh anywhere in the deployment is a 429; a finished one frees its slot', async () => {
    const shared = redis();
    let finish!: () => void;
    const running = new Promise<void>((resolve) => (finish = resolve));
    const chainId = String(ActiveChainConfig.id) as any;
    // four refreshes, as if in four API processes (fresh controllers)
    for (let i = 1; i <= 4; i++) {
      (AssetController as any).runningOwnerSyncs = 0;
      await controller(shared, running).fetchHoldingAssets(wallet(i), chainId);
    }
    (AssetController as any).runningOwnerSyncs = 0;
    const error = await controller(shared, running)
      .fetchHoldingAssets(wallet(5), chainId)
      .catch((e) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
    // the refused wallet's own lock is released, so it can retry later
    expect([...shared.keys].some((k) => k.includes(wallet(5)))).toBe(false);

    finish();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    (AssetController as any).runningOwnerSyncs = 0;
    await expect(
      controller(shared, Promise.resolve()).fetchHoldingAssets(wallet(5), chainId),
    ).resolves.toMatchObject({ ownerAddress: wallet(5) });
  });
});
