/**
 * Second review S14 (server part): `assets/syncCollection` trusted the
 * `owner_address` stored when the collection row was created, so a former
 * owner (contract ownership transferred since) could still start or cancel a
 * metadata sync. The owner is now the contract's `owner()` on the configured
 * chain (CollectionDao.isAccountContractOwner, shared with PUT collections).
 */
import { HttpException } from '@nestjs/common';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { CollectionDao } from '@/core/dao/collection-dao';
import { AssetService } from './asset.service';

const FORMER_OWNER = '0x00000000000000000000000000000000000000aa';
const NEW_OWNER = '0x00000000000000000000000000000000000000bb';
const CONTRACT = '0x00000000000000000000000000000000000000cc';

const serviceWith = (chainOwner: string) => {
  const cacheService = {
    getCache: jest.fn(async () => true), // a sync is running
    setCache: jest.fn(async () => undefined),
    delCache: jest.fn(async () => undefined),
  };
  const walletRepository = {
    findAll: jest.fn(async () => [{ address: FORMER_OWNER }]),
  };
  const collectionDao = Object.assign(Object.create(CollectionDao.prototype), {
    walletRepository,
    // review 3 (T10): the ownership check reads the chain uncached
    readContractOwner: jest.fn(async () => chainOwner),
  });
  const service = Object.assign(Object.create(AssetService.prototype), {
    logger: { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
    walletRepository,
    // the row still names the former owner
    collectionRepository: {
      findOne: jest.fn(async () => ({ id: 'c1', ownerAddress: FORMER_OWNER, contractAddress: CONTRACT })),
    },
    collectionDao,
    cacheService,
  }) as AssetService;
  return { service, cacheService };
};

const dto = (cancel: boolean) =>
  ({ chainId: `${ActiveChainConfig.id}`, contractAddress: CONTRACT, cancel }) as any;

describe('assets/syncCollection ownership (S14)', () => {
  it('refuses a former owner whom the stored owner_address still names', async () => {
    const { service, cacheService } = serviceWith(NEW_OWNER);
    const attempt = service.syncCollection({ id: 'a1' } as any, dto(true));
    await expect(attempt).rejects.toBeInstanceOf(HttpException);
    await expect(attempt).rejects.toMatchObject({ status: 403 });
    expect(cacheService.delCache).not.toHaveBeenCalled();
  });

  it('lets the on-chain owner cancel a running sync', async () => {
    const { service, cacheService } = serviceWith(FORMER_OWNER);
    expect(await service.syncCollection({ id: 'a1' } as any, dto(true))).toBe('Task is canceled');
    expect(cacheService.delCache).toHaveBeenCalled();
  });

  it('refuses a collection of another chain', async () => {
    const { service } = serviceWith(FORMER_OWNER);
    await expect(
      service.syncCollection({ id: 'a1' } as any, { ...dto(true), chainId: '1' }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
