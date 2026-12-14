import { env } from '@/configuration/env';
import { EventPollerNftTransferService } from './event-poller-nft-transfer.service';

declare const describe: any, it: any, expect: any, jest: any;

// Decision 14 (verification/decisions.md): the whitelist range sync tries a
// token that could not be imported twice more; if it still fails, the
// checkpoint stays in front of it (later tokens are still imported) and a
// restart resumes there. Curated imports require an owner but tolerate a missing URI.

const CONTRACT = '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab';
const owner = (id: number) => `0x${id.toString(16).padStart(40, '0')}`;

/**
 * The service with fakes for the chain (multicall ownerOf / tokenURI), the
 * asset import and the checkpoint table. `failures(id)` says how often the
 * import of a token fails before it works (Infinity: always).
 */
const setup = (opts: {
  failures?: (id: number) => number;
  missing?: (id: number) => boolean;
  uriFailure?: boolean;
  checkpoint?: number;
  /** how many multicalls fail on the RPC endpoint before it answers */
  rpcFailures?: number;
  /** an owner row that already exists (written by the transfer poller) */
  storedOwner?: string;
}) => {
  let rpcFailures = opts.rpcFailures ?? 0;
  const ownerWrites: string[] = [];
  const resynced: string[] = [];
  const attempts = new Map<number, number>();
  const imported = new Set<number>();
  const checkpoints: number[] = [];
  const service: any = Object.assign(
    Object.create(EventPollerNftTransferService.prototype),
    {
      logger: { log: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
      whitelistRangeConfig: new Map([[CONTRACT, [{ start: 0, end: 7 }]]]),
      rangeSyncRetryDelayMs: 1,
      rpcService: {
        get: async (_chain: unknown, [req]: { callData: { param: string[] }[] }[]) => {
          if (rpcFailures > 0) {
            rpcFailures -= 1;
            throw Object.assign(new Error('missing response'), { code: 'SERVER_ERROR' });
          }
          return Object.assign([{
            value: req.callData.map(({ param }, index) => {
              const id = Number(param[0]);
              return opts.missing?.(id) || (opts.uriFailure && index % 2 === 1)
                ? { success: false, returnValues: [] }
                : { success: true, returnValues: [owner(id)] };
            }),
          }], { blockNumber: 123 });
        },
      },
      assetDao: {
        syncAssetOnChain: async ({ tokenId }: { tokenId: string }) => {
          const id = Number(tokenId);
          const n = (attempts.get(id) ?? 0) + 1;
          attempts.set(id, n);
          if (n <= (opts.failures?.(id) ?? 0)) return null; // import failed
          imported.add(id);
          return { id: `asset-${id}`, contractId: 'contract' };
        },
        syncOwnershipFromChain: async ({ tokenId }: { tokenId: string }) => {
          resynced.push(tokenId);
          return true;
        },
        // review 9 S3: a new owner row through the one-row writer
        replaceErc721Owner: async (_assetId: string, ownerAddress: string) => {
          ownerWrites.push(ownerAddress);
          return true;
        },
      },
      assetAsEthAccountRepository: {
        findOne: async () =>
          opts.storedOwner
            ? {
                ownerAddress: opts.storedOwner,
                update: async ({ ownerAddress }: { ownerAddress: string }) => {
                  ownerWrites.push(ownerAddress);
                },
              }
            : null,
        create: async ({ ownerAddress }: { ownerAddress: string }) => {
          ownerWrites.push(ownerAddress);
          return {};
        },
      },
      pollerProgressProjectRepository: {
        upsert: async ({ lastPolledBlock }: { lastPolledBlock: number }) => {
          checkpoints.push(lastPolledBlock);
        },
        findOne: async () =>
          opts.checkpoint === undefined ? null : { lastPolledBlock: opts.checkpoint },
      },
    },
  );
  return { service, attempts, imported, checkpoints, ownerWrites, resynced };
};

describe('whitelist range sync (decision 14)', () => {
  it('records the range block even when an unversioned import already named the same owner', async () => {
    const { service, resynced } = setup({ storedOwner: owner(4) });
    const write = jest.spyOn(service.assetDao, 'replaceErc721Owner');
    await service.runBatchSync(CONTRACT, 4, 4, 'range');
    expect(write).toHaveBeenCalledWith('asset-4', owner(4), 'contract', 123);
    expect(resynced).toEqual([]);
  });

  it('imports a confirmed curated owner and ID even when tokenURI reverts', async () => {
    const mode = jest.spyOn(env, 'curatedProjects').mockReturnValue('[{}]');
    try {
      const { service, imported, checkpoints } = setup({ uriFailure: true });
      const write = jest.spyOn(service.assetDao, 'replaceErc721Owner');
      const sync = jest.spyOn(service.assetDao, 'syncAssetOnChain');
      await service.runBatchSync(CONTRACT, 4, 4, 'range');
      expect([...imported]).toEqual([4]);
      expect(sync.mock.calls[0][1].rangeRead).toEqual({ owner: owner(4), uri: '' });
      expect(write).toHaveBeenCalledWith('asset-4', owner(4), 'contract', 123);
      expect(checkpoints.at(-1)).toBe(4);
    } finally {
      mode.mockRestore();
    }
  });

  it('preserves the default profile skip when tokenURI reverts', async () => {
    const { service, imported, checkpoints } = setup({ uriFailure: true });
    await service.runBatchSync(CONTRACT, 4, 4, 'range');
    expect(imported.size).toBe(0);
    expect(checkpoints.at(-1)).toBe(4);
  });

  it('a token that fails once is imported on the retry and the checkpoint reaches the end', async () => {
    const { service, attempts, imported, checkpoints } = setup({
      failures: (id) => (id === 3 ? 1 : 0),
    });
    await service.runBatchSync(CONTRACT, 0, 7, 'range');
    expect(attempts.get(3)).toBe(2);
    expect([...imported].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(checkpoints.at(-1)).toBe(7);
  }, 15_000);

  it('a token that keeps failing is tried three times, later tokens are imported, the checkpoint stays in front of it', async () => {
    const { service, attempts, imported, checkpoints } = setup({
      failures: (id) => (id === 3 ? Infinity : 0),
    });
    await service.runBatchSync(CONTRACT, 0, 7, 'range');
    expect(attempts.get(3)).toBe(3);
    expect([...imported].sort()).toEqual([0, 1, 2, 4, 5, 6, 7]);
    expect(Math.max(...checkpoints)).toBe(2);
  }, 15_000);

  it('a restart resumes at the token after the checkpoint', async () => {
    const { service } = setup({ checkpoint: 2 });
    const runBatchSync = jest
      .spyOn(service, 'runBatchSync')
      .mockImplementation(async () => undefined);
    await service.syncWhitelistRanges();
    expect(runBatchSync).toHaveBeenCalledWith(CONTRACT, 3, 7, expect.any(String), expect.anything());
  });

  it('a token that does not exist on chain is skipped, not retried, and does not hold the checkpoint', async () => {
    const { service, attempts, checkpoints } = setup({ missing: (id) => id === 5 });
    await service.runBatchSync(CONTRACT, 0, 7, 'range');
    expect(attempts.has(5)).toBe(false);
    expect(checkpoints.at(-1)).toBe(7);
  }, 15_000);

  // review of the range sync: an RPC failure of one batch used to end the
  // whole range until the next restart
  it('a batch the RPC endpoint fails to answer is read again, not the end of the range', async () => {
    const { service, imported, checkpoints } = setup({ rpcFailures: 2 });
    await service.runBatchSync(CONTRACT, 0, 7, 'range');
    expect([...imported].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(checkpoints.at(-1)).toBe(7);
  }, 15_000);

  // review 4, U5 / W3 #8: the range sync is a trusted caller (token ids from
  // the configured whitelist ranges): its import failures count towards the
  // collection's suspension, as the transfer poller's do
  it('imports with countFailures: true', async () => {
    const { service } = setup({});
    const sync = jest.spyOn(service.assetDao, 'syncAssetOnChain');
    await service.runBatchSync(CONTRACT, 0, 7, 'range');
    expect(sync).toHaveBeenCalled();
    for (const [, options] of sync.mock.calls) {
      expect(options).toEqual(expect.objectContaining({ countFailures: true }));
    }
  }, 15_000);

  // review of the range sync: the owner it read in its multicall may be older
  // than the one the transfer poller has written since; an existing owner
  // row is re-read from chain (with its listings), never overwritten
  it('an owner row that exists is re-read from chain, not overwritten with the multicall answer', async () => {
    const { service, ownerWrites, resynced } = setup({ storedOwner: owner(999) });
    await service.runBatchSync(CONTRACT, 0, 7, 'range');
    expect(ownerWrites).toEqual([]);
    expect(resynced.sort()).toEqual(['0', '1', '2', '3', '4', '5', '6', '7']);
  }, 15_000);

  it('keeps the checkpoint behind a conflict until the node reaches the multicall block', async () => {
    const { service, checkpoints } = setup({ storedOwner: owner(999) });
    let head = 122;
    const reconcile = jest.spyOn(service.assetDao, 'syncOwnershipFromChain')
      .mockImplementation(async (_token, options) => {
        if (head < options?.atLeastBlock) throw new Error('node behind');
        return true;
      });
    await service.runBatchSync(CONTRACT, 4, 4, 'range');
    expect(checkpoints).toEqual([]);
    expect(reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ tokenId: '4' }),
      expect.objectContaining({ atLeastBlock: 123 }),
    );
    head = 123;
    await service.runBatchSync(CONTRACT, 4, 4, 'range');
    expect(checkpoints).toEqual([4]);
  });

  it('does not checkpoint a conflict if the asset disappeared during reconciliation', async () => {
    const { service, checkpoints } = setup({ storedOwner: owner(999) });
    const reconcile = jest.spyOn(service.assetDao, 'syncOwnershipFromChain').mockResolvedValue(false);
    await service.runBatchSync(CONTRACT, 4, 4, 'range');
    expect(checkpoints).toEqual([]);
    expect(reconcile).toHaveBeenCalledTimes(3);
  }, 15_000);

  // review 6 X23: the range sync runs under a job lock (runExclusive); once
  // the lock is lost (or the watchdog abandoned the run) it writes nothing
  // more - no owner row, no checkpoint - and stops reading
  it('stops writing once its job lock is lost', async () => {
    const { service, checkpoints, ownerWrites } = setup({});
    const controller = new AbortController();
    const run = {
      signal: controller.signal,
      check: () => {
        if (controller.signal.aborted) throw Object.assign(new Error('lock lost'), { name: 'JobLockLostError' });
      },
    };
    // the lock is lost after the first batch's checkpoint
    const upsert = service.pollerProgressProjectRepository.upsert;
    service.pollerProgressProjectRepository.upsert = async (row: { lastPolledBlock: number }) => {
      await upsert(row);
      controller.abort();
    };
    const rpc = jest.spyOn(service.rpcService, 'get');
    await service.runBatchSync(CONTRACT, 0, 120, 'range', run).catch(() => undefined);
    expect(checkpoints).toEqual([49]);
    expect(ownerWrites.length).toBe(50);
    expect(rpc).toHaveBeenCalledTimes(1);
  }, 15_000);

  it('syncWhitelistRanges hands the run of its job lock to runBatchSync', async () => {
    const { service } = setup({});
    service.cacheService = {
      setIfAbsent: async () => true,
      setNx: async () => true,
    };
    const runBatchSync = jest.spyOn(service, 'runBatchSync').mockImplementation(async () => undefined);
    const source = service.syncWhitelistRanges.toString();
    expect(source).toMatch(/runBatchSync\([^)]*run\)/);
    expect(runBatchSync).not.toHaveBeenCalled();
  });
});
