import { ActiveChainConfig } from '@/common/utils/chain.config';
import { nftWhitelistEnvName } from '@/common/utils/nft-whitelist';
import { AssetDao } from './asset-dao';

declare const describe: any, it: any, expect: any, jest: any, afterEach: any;

const WHITELISTED = '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab';
const OTHER = '0x00000000000000000000000000000000000000ff';

describe('AssetDao collection suspension (decision 12)', () => {
  const envName = nftWhitelistEnvName();
  const original = process.env[envName];
  afterEach(() => {
    process.env[envName] = original;
  });

  const daoWith = (cache: Map<string, unknown>): any =>
    Object.assign(Object.create(AssetDao.prototype), {
      logger: { warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
      cacheService: {
        getCache: async (key: string) => cache.get(key),
        setCache: async (key: string, value: unknown) => cache.set(key, value),
      },
    });

  it('ten failures suspend a collection that is not whitelisted, never one that is', async () => {
    process.env[envName] = `${WHITELISTED}:0:39`;
    const cache = new Map<string, unknown>();
    const dao = daoWith(cache);

    for (let i = 0; i < 12; i++) {
      await dao.trackMetadataFailure(
        ActiveChainConfig.id,
        WHITELISTED.toUpperCase().replace('0X', '0x'),
        `${i}`,
        new Error('rpc down'),
      );
      await dao.trackMetadataFailure(
        ActiveChainConfig.id,
        OTHER,
        `${i}`,
        new Error('rpc down'),
      );
    }

    expect(
      await dao.isCollectionSuspended(ActiveChainConfig.id, WHITELISTED),
    ).toBe(false);
    expect(await dao.isCollectionSuspended(ActiveChainConfig.id, OTHER)).toBe(
      true,
    );
  });

  /**
   * Review 4, U5: with an empty whitelist every contract is importable; ten
   * anonymous requests for token ids that do not exist suspended the
   * collection's imports for 24 h. Only a trusted caller (the NFT poller,
   * `rethrowTransient` / `countFailures`) counts towards the suspension now.
   */
  it('public requests for missing tokens never suspend a collection; the poller\'s failures do', async () => {
    process.env[envName] = '';
    const cache = new Map<string, unknown>();
    const dao = daoWith(cache);
    dao._findCacheBlockChain = jest.fn().mockResolvedValue({ shortName: 'x' });
    dao.gatewayService = {
      getNftByTokenIdByContractOnChain: jest.fn().mockResolvedValue({ metadata: null }),
    };
    const chainId = `${ActiveChainConfig.id}`;

    for (let i = 0; i < 12; i++) {
      // a public route: GET assets/:chain/:contract/:tokenId of an id that does not exist
      await dao.syncAssetOnChain({ chainId, contractAddress: OTHER, tokenId: `${9_000_000 + i}` });
    }
    expect(await dao.isCollectionSuspended(ActiveChainConfig.id, OTHER)).toBe(false);
    expect(dao.gatewayService.getNftByTokenIdByContractOnChain).toHaveBeenCalledTimes(12);

    for (let i = 0; i < 10; i++) {
      await dao.syncAssetOnChain(
        { chainId, contractAddress: OTHER, tokenId: `${i}` },
        { rethrowTransient: true },
      );
    }
    expect(await dao.isCollectionSuspended(ActiveChainConfig.id, OTHER)).toBe(true);
  });

  // ownership question 16
  it('does not import assets of contracts outside the whitelist', async () => {
    process.env[envName] = `${WHITELISTED}:0:39`;
    const dao = daoWith(new Map());
    dao._findCacheBlockChain = jest.fn().mockResolvedValue({ shortName: 'x' });
    dao.gatewayService = { getNftByTokenIdByContractOnChain: jest.fn() };

    expect(
      await dao.syncAssetOnChain({
        chainId: `${ActiveChainConfig.id}`,
        contractAddress: OTHER,
        tokenId: '1',
      }),
    ).toBeNull();
    expect(
      dao.gatewayService.getNftByTokenIdByContractOnChain,
    ).not.toHaveBeenCalled();
  });
});
