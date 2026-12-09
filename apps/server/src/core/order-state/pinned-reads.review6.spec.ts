import { ethers } from 'ethers';
import { OrderStateService } from './order-state.service';
import { OrderState } from './order-state';
import { atBlock, atObserved } from './read-at';
import { TransientError, isTransientError } from '@/common/utils/poller-retry';
import { withSideFailureSink } from '@/common/utils/side-failures';

declare const describe: any, it: any, expect: any, jest: any;

/**
 * Review 6 X2 (class "every chain read that decides order state is
 * pinned"), through the real read path (revalidate -> readChain -> the
 * pinned eth_call helper) against a fake load-balanced RPC endpoint whose
 * answering node is one block behind.
 *
 * The chain: token 7 of the NFT contract belongs to SELLER up to block 99,
 * and to BUYER from block 100 on (the transfer / sale is in block 100). The
 * node that answers has reached block `nodeHead`.
 *
 * As found the re-derivation read with no block: a node at 99 answered "the
 * seller still owns it" after the transfer (the sold listing stayed active,
 * no failure recorded) and "the buyer does not own it yet" for a listing the
 * buyer made right after buying (invalidated for good).
 * Model: specs/OrderLifecycle.tla "pinnedReads", OrderLifecycle.lag*.cfg.
 */
const SEAPORT = '0x0000000000000068f116a894984e2db1123eb395';
const NFT = '0x0721000000000000000000000000000000000721';
const SELLER = '0x00000000000000000000000000000000000000a1';
const BUYER = '0x00000000000000000000000000000000000000b2';
const TRANSFER_BLOCK = 100;

const abi = new ethers.utils.Interface([
  'function getOrderStatus(bytes32 orderHash) view returns (bool isValidated, bool isCancelled, uint256 totalFilled, uint256 totalSize)',
  'function getCounter(address offerer) view returns (uint256 counter)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
]);

/** a node of a load-balanced endpoint that has reached `head` */
const lagProvider = (head: number) => {
  const calls: { method: string; blockTag: unknown }[] = [];
  const provider: any = {
    _isProvider: true,
    getBlockNumber: async () => head,
    getBlock: async (tag: number | string) => ({
      number: tag === 'latest' ? head : Number(tag),
      timestamp: 1_000_000 + (tag === 'latest' ? head : Number(tag)) * 2,
    }),
    getNetwork: async () => ({ chainId: 1868, name: 'test' }),
    resolveName: async (name: string) => name,
    call: async (tx: { data: string }, blockTag?: unknown) => {
      const parsed = abi.parseTransaction({ data: tx.data });
      calls.push({ method: parsed.name, blockTag });
      const at =
        blockTag === undefined || blockTag === null || blockTag === 'latest'
          ? head
          : Number(blockTag);
      if (at > head) throw new Error(`node at ${head} asked for block ${at}`);
      switch (parsed.name) {
        case 'ownerOf':
          return abi.encodeFunctionResult('ownerOf', [at >= TRANSFER_BLOCK ? BUYER : SELLER]);
        case 'getCounter':
          return abi.encodeFunctionResult('getCounter', [0]);
        case 'getOrderStatus':
          return abi.encodeFunctionResult('getOrderStatus', [false, false, 0, 0]);
        case 'isApprovedForAll':
          return abi.encodeFunctionResult('isApprovedForAll', [true]);
      }
      throw new Error(`unexpected call ${parsed.name}`);
    },
  };
  return { provider, calls };
};

const listingBy = (offerer: string) => ({
  id: 'o',
  status: 'active',
  version: 3,
  endTime: 4_000_000_000,
  counter: '0',
  chainId: 1868,
  hash: `0x${'ab'.repeat(32)}`,
  offerer,
  exchangeAddress: SEAPORT,
  conduitKey: ethers.constants.HashZero,
  createdAt: '2026-12-01T00:00:00.000Z',
  SeaportOrderAssets: [
    { side: 0, itemType: 2, token: NFT, identifierOrCriteria: '7', startAmount: '1', availableAmount: '1' },
  ],
});

const serviceFor = (options: {
  offerer: string;
  nodeHead: number;
  /** seaport_order.chain_read_block of the order (POST orders: its creation-time reads) */
  chainReadBlock?: number | null;
  observed?: number;
}) => {
  const { provider, calls } = lagProvider(options.nodeHead);
  const transition = jest.fn(async (ids: string[], to: OrderState) =>
    ids.map((id) => ({ id, hash: '0x', chainId: 1868, to })),
  );
  const service: any = Object.assign(Object.create(OrderStateService.prototype), {
    logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
    seaportOrderRepository: { findOne: async () => listingBy(options.offerer) },
    rpcHandlerService: {
      createStaticJsonRpcProvider: () => provider,
      switchRpcIndex: jest.fn(),
    },
    sequelize: {
      transaction: async (fn: (t: unknown) => unknown) => fn({}),
      query: jest.fn().mockResolvedValue([[{ id: 'o' }]]),
    },
    // the blocks recorded on the row and the observed block (raw SQL in the
    // service); unused by the code as found
    readsOf: async () => ({
      chainReadBlock: options.chainReadBlock ?? null,
      counterReadBlockTime: null,
    }),
    observedBlock: async () => options.observed ?? 0,
    openListingsOfAsset: async () => ['o'],
    transition,
    writeRemaining: jest.fn(),
    afterTransition: jest.fn(),
    refreshDerived: jest.fn(),
  });
  return { service, transition, calls };
};

const outcome = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ value, error: undefined as unknown }),
    (error) => ({ value: undefined, error }),
  );

describe('X2: a decision read from a node behind the required block is transient, never a verdict', () => {
  it('side re-derivation after the transfer in block 100, node at 99: recorded at block 100, the listing not decided "still owned"', async () => {
    const { service, transition } = serviceFor({ offerer: SELLER, nodeHead: TRANSFER_BLOCK - 1 });
    const sink = jest.fn(async () => undefined);
    const result: any = await withSideFailureSink(sink, () =>
      service.revalidateListingsOfAsset('asset', undefined, undefined, atBlock(TRANSFER_BLOCK, 'transfer')),
    );
    // the failure is recorded for the retry, with the block it must be read at
    expect(result.failed.map((f: { id: string }) => f.id)).toEqual(['o']);
    expect(sink).toHaveBeenCalledTimes(1);
    const [, error, context] = (sink.mock.calls[0] as unknown[]) as [string, unknown, { blockNumber: number }];
    expect(isTransientError(error)).toBe(true);
    expect(context).toEqual({ blockNumber: TRANSFER_BLOCK });
    expect(transition).not.toHaveBeenCalled();
  });

  it('... and the node that has the transfer decides: the seller no longer owns it -> invalidated', async () => {
    const { service, transition } = serviceFor({ offerer: SELLER, nodeHead: TRANSFER_BLOCK });
    expect(await service.revalidate('o', atBlock(TRANSFER_BLOCK, 'transfer'))).toBe(OrderState.INVALIDATED);
    expect(transition).toHaveBeenCalledWith(['o'], OrderState.INVALIDATED, expect.anything());
  });

  it('the buyer lists right after buying (creation-time reads at block 100), node at 99: transient, not invalidated for good', async () => {
    const { service, transition } = serviceFor({
      offerer: BUYER,
      nodeHead: TRANSFER_BLOCK - 1,
      chainReadBlock: TRANSFER_BLOCK,
    });
    const { error } = await outcome(service.revalidate('o', atObserved('after POST orders')));
    expect(error).toBeInstanceOf(Error);
    expect(isTransientError(error)).toBe(true);
    expect(transition).not.toHaveBeenCalled();
  });

  it('a read path (GET orders/sync) reads at or past the latest observed block: node behind it -> transient', async () => {
    const { service, transition, calls } = serviceFor({
      offerer: BUYER,
      nodeHead: TRANSFER_BLOCK - 1,
      observed: TRANSFER_BLOCK,
    });
    const { error } = await outcome(service.revalidate('o', atObserved('GET orders/sync')));
    expect(isTransientError(error)).toBe(true);
    expect(transition).not.toHaveBeenCalled();
    // nothing was asked of a node that is behind
    expect(calls).toEqual([]);
  });

  it('every eth_call of a re-derivation names a block (no "latest")', async () => {
    const { service, calls } = serviceFor({ offerer: BUYER, nodeHead: TRANSFER_BLOCK + 5 });
    expect(await service.revalidate('o', atBlock(TRANSFER_BLOCK, 'transfer'))).toBe(OrderState.ACTIVE);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(typeof call.blockTag === 'number' || /^0x/.test(`${call.blockTag}`)).toBe(true);
      expect(Number(call.blockTag)).toBeGreaterThanOrEqual(TRANSFER_BLOCK);
    }
  });

  it('the retry of a failed side re-derivation reads at the block stored with it', async () => {
    const { service, transition } = serviceFor({ offerer: SELLER, nodeHead: TRANSFER_BLOCK - 1 });
    const recorded: { transient?: boolean }[] = [];
    const resolved: string[][] = [];
    service.pollerDeadLetterDao = {
      requeued: async () => [
        { eventKey: 'o', blockNumber: TRANSFER_BLOCK, payload: { orderId: 'o' } },
      ],
      storeFor: () => ({
        find: async () => new Map([['o', { status: 'retrying', attempts: 0, nextAttemptAt: new Date(0) }]]),
        recordFailure: async (_e: unknown, _m: string, o: { transient?: boolean }) => {
          recorded.push(o);
          return { attempts: 0, status: 'retrying', id: '1', transientFailures: 1 };
        },
        resolve: async (keys: string[]) => resolved.push(keys),
      }),
    };
    await service.retryFailedRevalidations(1868);
    // as found: read at the node's head (99), "the seller owns it", resolved
    expect(resolved).toEqual([]);
    expect(recorded).toEqual([{ transient: true }]);
    expect(transition).not.toHaveBeenCalled();
  });

  it('the node behind is reported as such (TransientError, "behind")', async () => {
    const { service } = serviceFor({ offerer: SELLER, nodeHead: 10 });
    const { error } = await outcome(
      service.getErc721OwnerOnChain(1868, NFT, '7', atBlock(TRANSFER_BLOCK, 'test')),
    );
    expect(`${(error as Error).message}`).toMatch(/behind/);
    expect(isTransientError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(TransientError); // wrapped by the retry loop, transient by its cause
  });
});
