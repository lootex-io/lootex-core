import { ethers } from 'ethers';
import {
  OBSERVED_AHEAD_CLAMP_MS,
  OBSERVED_AHEAD_CONTINUITY_MS,
  OrderStateService,
  READ_RETRY,
} from './order-state.service';
import { OrderState } from './order-state';
import { atBlock, atObserved } from './read-at';
import { isTransientError } from '@/common/utils/poller-retry';

declare const describe: any, it: any, expect: any, jest: any, beforeAll: any, afterAll: any, afterEach: any;

/**
 * Review 7 Y4 / Y6 / Y9 (model: specs/ReadSession.tla), through the real read
 * path (revalidate / getErc721OwnerAt -> openReadSession -> pinnedCall)
 * against a fake load-balanced RPC endpoint: two backends answering in turn
 * (round robin over every request), "a" at the head H, "b" one block behind.
 * A backend asked for a block it has not got answers "header not found" (a
 * node error, not a revert).
 */
const SEAPORT = '0x0000000000000068f116a894984e2db1123eb395';
const NFT = '0x0721000000000000000000000000000000000721';
const SELLER = '0x00000000000000000000000000000000000000a1';
const HEAD = 100;

const abi = new ethers.utils.Interface([
  'function getOrderStatus(bytes32 orderHash) view returns (bool isValidated, bool isCancelled, uint256 totalFilled, uint256 totalSize)',
  'function getCounter(address offerer) view returns (uint256 counter)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
]);

const revert = () =>
  Object.assign(new Error('execution reverted: ERC721: invalid token ID'), {
    code: ethers.utils.Logger.errors.CALL_EXCEPTION,
    data: '0x7e273289' + '0'.repeat(64),
  });

/** a round-robin endpoint over backends at `heads`; `first`: the backend of the first request */
const balancer = (options: { heads?: number[]; first?: number; burned?: boolean } = {}) => {
  const heads = options.heads ?? [HEAD, HEAD - 1];
  let turn = options.first ?? 0;
  const counts: Record<string, number> = {};
  const blocks = new Set<number>();
  const next = () => {
    const head = heads[turn % heads.length];
    turn += 1;
    return head;
  };
  const count = (method: string) => {
    counts[method] = (counts[method] ?? 0) + 1;
  };
  const provider: any = {
    _isProvider: true,
    getNetwork: async () => ({ chainId: 1868, name: 'test' }),
    resolveName: async (name: string) => name,
    getBlockNumber: async () => {
      count('eth_blockNumber');
      return next();
    },
    getBlock: async (tag: number) => {
      count('eth_getBlockByNumber');
      const head = next();
      return Number(tag) > head ? null : { number: Number(tag), timestamp: 1_000_000 + Number(tag) * 2 };
    },
    call: async (tx: { data: string }, blockTag?: unknown) => {
      count('eth_call');
      const head = next();
      const at = typeof blockTag === 'number' ? blockTag : head;
      if (at > head) throw new Error(`header not found (node at ${head}, asked for ${at})`);
      blocks.add(at);
      const parsed = abi.parseTransaction({ data: tx.data });
      switch (parsed.name) {
        case 'ownerOf':
          if (options.burned) throw revert();
          return abi.encodeFunctionResult('ownerOf', [SELLER]);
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
  return { provider, counts, blocks };
};

const listing = {
  id: 'o',
  status: 'active',
  version: 3,
  endTime: 4_000_000_000,
  counter: '0',
  chainId: 1868,
  hash: `0x${'ab'.repeat(32)}`,
  offerer: SELLER,
  exchangeAddress: SEAPORT,
  conduitKey: ethers.constants.HashZero,
  createdAt: '2026-12-01T00:00:00.000Z',
  SeaportOrderAssets: [
    { side: 0, itemType: 2, token: NFT, identifierOrCriteria: '7', startAmount: '1', availableAmount: '1' },
  ],
};

const serviceFor = (
  provider: unknown,
  options: { observed?: number; chainReadBlock?: number | null } = {},
) => {
  const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  const service: any = Object.assign(Object.create(OrderStateService.prototype), {
    logger,
    seaportOrderRepository: { findOne: async () => listing },
    rpcHandlerService: { createStaticJsonRpcProvider: () => provider, switchRpcIndex: jest.fn() },
    sequelize: {
      transaction: async (fn: (t: unknown) => unknown) => fn({}),
      query: jest.fn().mockResolvedValue([[{ id: 'o' }]]),
    },
    readsOf: async () => ({ chainReadBlock: options.chainReadBlock ?? null, counterReadBlockTime: 1_000_000 }),
    observedBlock: async () => options.observed ?? HEAD,
    transition: jest.fn(async (ids: string[], to: OrderState) => ids.map((id) => ({ id, hash: '0x', chainId: 1868, to }))),
    writeRemaining: jest.fn(),
    afterTransition: jest.fn(),
  });
  return { service, logger };
};

const outcome = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ value, error: undefined as unknown }),
    (error) => ({ value: undefined, error }),
  );

describe('Y4: one head per derivation, every read pinned to it, retried at that block', () => {
  const base = READ_RETRY.baseMs;
  beforeAll(() => {
    READ_RETRY.baseMs = 0;
  });
  afterAll(() => {
    READ_RETRY.baseMs = base;
  });

  it.each([0, 1])(
    'behind a round-robin balancer (backend b a block behind, first request to %s): decided, no transient error, one block',
    async (first: number) => {
      const { provider, counts, blocks } = balancer({ first });
      const { service } = serviceFor(provider, { observed: HEAD });
      expect(await service.revalidate('o', atObserved('GET orders/sync'))).toBe(OrderState.ACTIVE);
      // every eth_call of the derivation at the one block (R2)
      expect([...blocks]).toEqual([HEAD]);
      // one head read, plus one more when the first went to the backend behind
      expect(counts.eth_blockNumber).toBe(first === 0 ? 1 : 2);
    },
  );

  it('RPC calls of one derivation of a listing on a healthy node: 1 head + 4 calls (as found: 4 heads + 4 calls)', async () => {
    const { provider, counts } = balancer({ heads: [HEAD] });
    const { service } = serviceFor(provider, { observed: HEAD - 5 });
    expect(await service.revalidate('o', atObserved('GET orders/sync'))).toBe(OrderState.ACTIVE);
    expect(counts).toEqual({ eth_blockNumber: 1, eth_call: 4 });
  });

  it('a node that is behind the required block for every attempt: transient (never a verdict)', async () => {
    const { provider } = balancer({ heads: [HEAD - 1] });
    const { service } = serviceFor(provider, { observed: HEAD });
    const { error } = await outcome(service.revalidate('o', atObserved('test')));
    expect(isTransientError(error)).toBe(true);
    expect(`${(error as Error).message}`).toMatch(/behind/);
    expect(service.transition).not.toHaveBeenCalled();
  });
});

describe('Y9: a revert is the contract\'s answer, returned at once', () => {
  const base = READ_RETRY.baseMs;
  beforeAll(() => {
    READ_RETRY.baseMs = 0;
  });
  afterAll(() => {
    READ_RETRY.baseMs = base;
  });

  it('ownerOf of a burned token behind the balancer: the zero address, not transient', async () => {
    // first request (head) to a, the call to b (lacks the block: node
    // error), its retry to a (revert); as found the next retry went to b
    // and its "header not found" was the error that decided
    const { provider, counts } = balancer({ first: 0, burned: true });
    const { service } = serviceFor(provider, { observed: HEAD });
    const owner = await service.getErc721OwnerAt(1868, NFT, '7', atObserved('POST orders'));
    expect(owner.value).toBe(ethers.constants.AddressZero);
    expect(counts.eth_call).toBe(2);
  });

  it('a burned listing is invalidated by its derivation, not left transient', async () => {
    const { provider } = balancer({ first: 1, burned: true });
    const { service } = serviceFor(provider, { observed: HEAD });
    expect(await service.revalidate('o', atObserved('transfer'))).toBe(OrderState.INVALIDATED);
  });
});

describe('Y6: a saved poller progress above every head', () => {
  const base = READ_RETRY.baseMs;
  let now = 1_700_000_000_000;
  beforeAll(() => {
    READ_RETRY.baseMs = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterAll(() => {
    READ_RETRY.baseMs = base;
    (Date.now as any).mockRestore?.();
  });
  afterEach(() => {
    now += 10 * OBSERVED_AHEAD_CLAMP_MS; // the next case starts fresh
  });

  it('is "behind" at first, clamped to the highest head after OBSERVED_AHEAD_CLAMP_MS, logged loudly', async () => {
    const chain = 7001; // a chain of its own: the clamp state is per chain
    const { provider } = balancer();
    const { service, logger } = serviceFor(provider, { observed: HEAD + 50 });
    service.rpcHandlerService.createStaticJsonRpcProvider = () => provider;
    const first = await outcome(service.openReadSession(chain, atObserved('test')));
    expect(isTransientError(first.error)).toBe(true);
    // review 8 Z10: the lag must be continuous - seen again within
    // OBSERVED_AHEAD_CONTINUITY_MS each time (as found one sighting at the
    // start and one at the end were enough)
    const start = now;
    while (now + OBSERVED_AHEAD_CONTINUITY_MS < start + OBSERVED_AHEAD_CLAMP_MS - 1) {
      now += OBSERVED_AHEAD_CONTINUITY_MS;
      expect(isTransientError((await outcome(service.openReadSession(chain, atObserved('test')))).error)).toBe(true);
    }
    now = start + OBSERVED_AHEAD_CLAMP_MS - 1;
    const second = await outcome(service.openReadSession(chain, atObserved('test')));
    expect(isTransientError(second.error)).toBe(true);
    expect(logger.error).not.toHaveBeenCalled();
    now += 2;
    const session = await service.openReadSession(chain, atObserved('test'));
    expect(session.block).toBe(HEAD);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/saved poller progress \(block 150\) is above every head/));
  });

  it('never lowers the caller\'s block or the order\'s own last read', async () => {
    const chain = 7002;
    const { provider } = balancer();
    const { service } = serviceFor(provider, { observed: HEAD + 50 });
    await outcome(service.openReadSession(chain, atObserved('test')));
    for (let t = 0; t < OBSERVED_AHEAD_CLAMP_MS; t += OBSERVED_AHEAD_CONTINUITY_MS) {
      now += OBSERVED_AHEAD_CONTINUITY_MS; // Z10: a continuous lag
      await outcome(service.openReadSession(chain, atObserved('test')));
    }
    now += 1;
    // the event's block is above every head: still behind
    const named = await outcome(service.openReadSession(chain, atBlock(HEAD + 10, 'event')));
    expect(isTransientError(named.error)).toBe(true);
    // the order's own last read is above every head: still behind
    const floor = await outcome(service.openReadSession(chain, atObserved('test'), HEAD + 10));
    expect(isTransientError(floor.error)).toBe(true);
  });

  it('a head that reaches the saved progress ends the clamp', async () => {
    const chain = 7003;
    const heads = [HEAD, HEAD - 1];
    const { provider } = balancer({ heads });
    const { service } = serviceFor(provider, { observed: HEAD + 50 });
    await outcome(service.openReadSession(chain, atObserved('test')));
    for (let t = 0; t + OBSERVED_AHEAD_CONTINUITY_MS < OBSERVED_AHEAD_CLAMP_MS; t += OBSERVED_AHEAD_CONTINUITY_MS) {
      now += OBSERVED_AHEAD_CONTINUITY_MS; // Z10: a continuous lag
      await outcome(service.openReadSession(chain, atObserved('test')));
    }
    now += OBSERVED_AHEAD_CONTINUITY_MS;
    expect((await service.openReadSession(chain, atObserved('test'))).block).toBe(HEAD);
    heads[0] = HEAD + 60; // the chain passes the saved progress
    expect((await service.openReadSession(chain, atObserved('test'))).block).toBe(HEAD + 60);
    heads[0] = HEAD; // a stale node again: "behind", the clamp starts over
    heads[1] = HEAD;
    const again = await outcome(service.openReadSession(chain, atObserved('test')));
    expect(isTransientError(again.error)).toBe(true);
  });
});

describe('open item of review 6 (X17 for rows stored before 0089): the counter read is backfilled', () => {
  const base = READ_RETRY.baseMs;
  beforeAll(() => {
    READ_RETRY.baseMs = 0;
  });
  afterAll(() => {
    READ_RETRY.baseMs = base;
  });

  it('a row without its creation-time counter read gets the block and timestamp of the first derivation that finds its counter current, once', async () => {
    const { provider } = balancer({ heads: [HEAD] });
    const { service } = serviceFor(provider, { observed: HEAD });
    service.readsOf = async () => ({ chainReadBlock: null, counterReadBlockTime: null });
    expect(await service.revalidate('o', atObserved('GET orders/sync'))).toBe(OrderState.ACTIVE);
    const [sql, options] = service.sequelize.query.mock.calls[0];
    expect(sql).toMatch(/SET counter_read_block = COALESCE\(counter_read_block, :counterReadBlock\)/);
    expect(sql).toMatch(/counter_read_block_time IS NULL/);
    expect(options.replacements).toMatchObject({ counterReadBlock: HEAD, counterReadBlockTime: 1_000_000 + HEAD * 2 });
  });

  it('a row that has it is not written (the no-op derivation stays a no-op)', async () => {
    const { provider } = balancer({ heads: [HEAD] });
    const { service } = serviceFor(provider, { observed: HEAD });
    expect(await service.revalidate('o', atObserved('GET orders/sync'))).toBe(OrderState.ACTIVE);
    expect(service.sequelize.query).not.toHaveBeenCalled();
  });
});
