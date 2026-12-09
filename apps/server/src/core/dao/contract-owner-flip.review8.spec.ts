/**
 * Review 8, Z4 (class B: an AUTHORISATION read is a decision read). The
 * contract's `owner()` decides who may edit a collection (PUT
 * collections/:slug, creator fee) and who may start a collection metadata sync
 * (POST assets/syncCollection). As found, CollectionDao.readContractOwner went
 * through GatewayService.getContractOwnerOnChain -> RpcService.getContractOwner,
 * which is `@Cacheable({ seconds: 300 })`: after `transferOwnership(B)` the
 * former owner A kept both rights for up to five minutes and B had none.
 *
 * Real path: CollectionController.updateCollection / AssetService.syncCollection
 * -> CollectionDao.isAccountContractOwner -> readContractOwner -> GatewayService
 * -> RpcService (with its real @Cacheable, over an in-memory response cache)
 * -> a fake multicall endpoint whose `owner()` answer flips from A to B.
 */
import { HttpException } from '@nestjs/common';
import { CollectionDao } from './collection-dao';
import { GatewayService } from '@/core/third-party-api/gateway/gateway.service';
import { RpcService } from '@/core/third-party-api/rpc/rpc.service';
import { AssetService } from '@/api/v3/asset/asset.service';
import { CollectionController } from '@/api/v3/collection/collection.controller';
import { CollectionService } from '@/api/v3/collection/collection.service';
import { ActiveChainConfig } from '@/common/utils/chain.config';

declare const describe: any, it: any, expect: any, jest: any;

const CONTRACT = '0x0c0c000000000000000000000000000000000c0c';
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const ACCOUNT_OF = { [A]: 'account-a', [B]: 'account-b' } as Record<string, string>;
const WALLETS_OF = { 'account-a': [A], 'account-b': [B] } as Record<string, string[]>;

/** the response cache store as @Cacheable uses it (always up) */
const memoryCache = () => {
  const store = new Map<string, unknown>();
  return {
    enabled: true,
    // a fresh copy on every read, as a Redis round trip gives
    getCache: async (key: string) =>
      store.has(key) ? JSON.parse(store.get(key) as string) : undefined,
    setCache: async (key: string, value: unknown) => {
      store.set(key, JSON.stringify(value));
      return true;
    },
  };
};

const world = () => {
  const chain = { owner: A, ownerReads: 0 };
  const responseCache = memoryCache();

  const rpc: any = Object.create(RpcService.prototype);
  Object.assign(rpc, {
    responseCache,
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    logService: { log: jest.fn() },
    configService: { get: () => undefined },
    rpcHandlerService: { incrCounter: jest.fn() },
    // the multicall endpoint: `owner()` of the contract on the chain now
    get: async (_chain: unknown, reqs: { contractAddress: string }[]) => {
      chain.ownerReads += 1;
      return reqs.map((r) => ({
        value: [
          { methodName: 'owner', success: true, returnValues: [chain.owner], reference: r.contractAddress },
        ],
      }));
    },
  });

  const gateway: any = Object.create(GatewayService.prototype);
  Object.assign(gateway, {
    responseCache,
    rpcService: rpc,
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });

  const dao: any = Object.create(CollectionDao.prototype);
  Object.assign(dao, {
    responseCache,
    gatewayService: gateway,
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    walletRepository: {
      findAll: async ({ where }: { where: { accountId: string } }) =>
        (WALLETS_OF[where.accountId] ?? []).map((address) => ({ address })),
    },
  });

  // POST assets/syncCollection
  const assets: any = Object.create(AssetService.prototype);
  const syncState = new Map<string, unknown>();
  Object.assign(assets, {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    collectionDao: dao,
    collectionRepository: { findOne: async () => ({ id: 'collection-1' }) },
    assetRepository: { findAll: async () => [] },
    cacheService: {
      getCache: async (k: string) => syncState.get(k),
      setCache: async (k: string, v: unknown) => syncState.set(k, v),
      delCache: async (k: string) => syncState.delete(k),
    },
  });
  const syncCollection = (address: string) => {
    syncState.clear();
    return assets.syncCollection(
      { id: ACCOUNT_OF[address] },
      { chainId: `${ActiveChainConfig.id}`, contractAddress: CONTRACT, assetNum: 1 },
    );
  };

  // PUT collections/:slug (creator fee)
  const collections: any = Object.create(CollectionService.prototype);
  Object.assign(collections, {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    collectionDao: dao,
    collectionRepository: {
      findOne: async () => ({ id: 'collection-1', contractAddress: CONTRACT }),
    },
  });
  const edited: string[] = [];
  const controller: any = Object.create(CollectionController.prototype);
  Object.assign(controller, {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    collectionService: Object.assign(collections, {
      getCollectionBySlug: async () => ({
        id: 'collection-1',
        contractAddress: CONTRACT,
        creatorFee: '0',
        set: (key: string) => edited.push(key),
      }),
    }),
  });
  const updateCollection = async (address: string) => {
    edited.length = 0;
    try {
      await controller.updateCollection(
        { slug: 'c' },
        { name: 'renamed', creatorFee: '1' },
        { id: ACCOUNT_OF[address] },
      );
    } catch (error) {
      // past the owner check: whatever the (stubbed) rest of the route did
      if (error instanceof HttpException && error.getStatus() === 403) throw error;
    }
    return edited.length > 0;
  };

  return { chain, dao, syncCollection, updateCollection };
};

const status = async (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e) => (e instanceof HttpException ? `${e.getStatus()}` : `error ${e}`),
  );

describe('Z4: owner() for a permission is read now, never from a cache', () => {
  it('isAccountContractOwner follows a transferOwnership at once', async () => {
    const { chain, dao } = world();
    expect(await dao.isAccountContractOwner('account-a', CONTRACT)).toBe(true);
    expect(await dao.isAccountContractOwner('account-b', CONTRACT)).toBe(false);
    chain.owner = B;
    expect(await dao.isAccountContractOwner('account-a', CONTRACT)).toBe(false);
    expect(await dao.isAccountContractOwner('account-b', CONTRACT)).toBe(true);
  });

  it('POST assets/syncCollection: A refused and B accepted right after the transfer', async () => {
    const { chain, syncCollection } = world();
    expect(await status(syncCollection(A))).toBe('accepted');
    expect(await status(syncCollection(B))).toBe('403');
    chain.owner = B;
    expect(await status(syncCollection(A))).toBe('403');
    expect(await status(syncCollection(B))).toBe('accepted');
  });

  it('PUT collections/:slug (creator fee): A refused and B accepted right after the transfer', async () => {
    const { chain, updateCollection } = world();
    expect(await updateCollection(A)).toBe(true);
    await expect(updateCollection(B)).rejects.toMatchObject({ status: 403 });
    chain.owner = B;
    await expect(updateCollection(A)).rejects.toMatchObject({ status: 403 });
    expect(await updateCollection(B)).toBe(true);
  });

  it('each permission check asks the chain (no answer is reused)', async () => {
    const { chain, dao } = world();
    await dao.isAccountContractOwner('account-a', CONTRACT);
    await dao.isAccountContractOwner('account-a', CONTRACT);
    expect(chain.ownerReads).toBe(2);
  });

  it('the display read (getContractOwner) may still be cached', async () => {
    const { chain, dao } = world();
    await dao.getContractOwner(`${ActiveChainConfig.id}`, CONTRACT);
    await dao.getContractOwner(`${ActiveChainConfig.id}`, CONTRACT);
    expect(chain.ownerReads).toBe(1);
  });
});
