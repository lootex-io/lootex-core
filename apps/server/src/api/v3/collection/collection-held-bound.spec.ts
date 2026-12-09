/**
 * Review 4, U20: `GET explore/collections?username=` / `?walletAddress=`
 * grouped every contract the holder has a token of without a LIMIT (the
 * `holderUsername` variant was bounded in review 3, B4). Both are bounded by
 * HELD_CONTRACTS_MAX now.
 */
import { CollectionService, HELD_CONTRACTS_MAX } from './collection.service';

declare const describe: any, it: any, expect: any;

describe('U20: held-contracts queries of exploreCollectionsByOpts are bounded', () => {
  const run = async (opts: Record<string, unknown>) => {
    const calls: any[] = [];
    const service = Object.assign(Object.create(CollectionService.prototype), {
      logger: { debug: () => 0, error: () => 0 },
      configService: { get: () => 'test' },
      accountRepository: { findOne: async () => ({ id: 'a1' }) },
      walletRepository: { findAll: async () => [{ address: '0x00000000000000000000000000000000000000aa' }] },
      assetAsEthAccountRepository: {
        findAll: async (options: any) => {
          calls.push(options);
          return [];
        },
      },
      contractRepository: { findAll: async () => [] },
      collectionRepository: {
        findAndCountAll: async () => ({ rows: [], count: 0 }),
        findAll: async () => [],
        count: async () => 0,
      },
    }) as CollectionService;
    await service
      .exploreCollectionsByOpts({ limit: 10, page: 1, ...opts } as any, null as any)
      .catch(() => undefined);
    return calls;
  };

  it('username and walletAddress: at most HELD_CONTRACTS_MAX contracts', async () => {
    for (const opts of [
      { username: 'u' },
      { walletAddress: '0x00000000000000000000000000000000000000aa' },
    ]) {
      const calls = await run(opts);
      expect(calls.length).toBe(1);
      expect(calls[0].limit).toBe(HELD_CONTRACTS_MAX);
    }
  });
});
