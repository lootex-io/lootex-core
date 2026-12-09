import { EventPollerNftTransferService } from './event-poller-nft-transfer.service';

declare const describe: any, it: any, expect: any, jest: any;

// G14: a transfer whose asset could not be synced must not be reported as
// applied (the NFT poller would move its checkpoint past it for good).

const target = {
  contractAddress: '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab',
  tokenId: '7',
  chainId: '1868',
  blockNumber: 120,
};

const service = (assetDao: Record<string, unknown>) => {
  const cache = new Map<string, unknown>();
  const s: any = Object.assign(Object.create(EventPollerNftTransferService.prototype), {
    logger: { log: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
    cacheService: {
      getCache: async (key: string) => cache.get(key),
      setCache: async (key: string, value: unknown) => cache.set(key, value),
    },
    assetDao,
  });
  return { s, cache };
};

describe('NFT poller: applying one transfer (G14)', () => {
  it('throws when the minted token could not be imported, and does not mark it synced', async () => {
    const { s, cache } = service({
      syncAssetOnChain: jest.fn().mockResolvedValue(null),
      syncOwnershipFromChain: jest.fn().mockResolvedValue(false),
    });
    await expect(s.applyTransfer(target, 130)).rejects.toThrow(/could not be imported/);
    expect(cache.size).toBe(0);
  });

  it('reads ownership from a node at the head the logs were read up to', async () => {
    const syncOwnershipFromChain = jest.fn().mockResolvedValue(true);
    const { s, cache } = service({
      syncAssetOnChain: jest.fn().mockResolvedValue({ id: 'a' }),
      syncOwnershipFromChain,
    });
    await s.applyTransfer(target, 130);
    expect(syncOwnershipFromChain).toHaveBeenCalledWith(
      expect.objectContaining({ tokenId: '7' }),
      expect.objectContaining({ atLeastBlock: 130 }),
    );
    expect(cache.size).toBe(1);
  });

  it('a burn of a token that was never imported has nothing to sync', async () => {
    const { s } = service({
      syncAssetOnChain: jest.fn(),
      syncOwnershipFromChain: jest.fn().mockResolvedValue(false),
    });
    await expect(
      s.applyTransfer({ ...target, isErc721Burn: true, fromAddress: '0x1', toAddress: '0x0' }, 130),
    ).resolves.toBeUndefined();
  });
});
