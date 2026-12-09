import { EventPollerService } from './event-poller.service';
import { EventPollerNftTransferService } from '../event-poller-nft-transfer/event-poller-nft-transfer.service';

declare const describe: any, it: any, expect: any, jest: any, beforeAll: any, afterAll: any;

// T12 (review 3): the S11 check (header of `toBlock` and the logs in ONE
// JSON-RPC batch) only proves that SOME node had `toBlock`. A provider that
// routes the items of one batch to different nodes answers the header from a
// synced node and the logs from a lagging one: an incomplete answer passes.
// A range is therefore final only after a second read once it is
// EVENT_POLLER_CONFIRMATIONS blocks deeper; a second answer that differs
// sends the read checkpoint back and the range is read and applied again
// (specs/PollerProgress.tla, Recheck / S7f, PollerProgress.split*.cfg).

const SEAPORT = '0x00000000000000000000000000000000000000aa';
const NFT = '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const hashOf = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (n: number) => `0x${n.toString(16)}`;

type ChainLog = { address: string; blockNumber: number; topics?: string[] };
type Call = { method: string; params: any[] };

/** One node that has the chain up to `nodeHead`: answers a JSON-RPC batch in order. */
const node = (nodeHead: number, logs: ChainLog[]) => (calls: Call[]) =>
  calls.map(({ method, params }) => {
    if (method === 'eth_getBlockByNumber') {
      const n = Number(params[0]);
      return { result: n <= nodeHead ? { number: hex(n), hash: hashOf(n) } : null };
    }
    if (method === 'eth_getLogs') {
      const f = params[0];
      const addresses = [f.address].flat().map((a: string) => a.toLowerCase());
      return {
        result: logs
          .map((l, i) => ({ l, i }))
          .filter(
            ({ l }) =>
              l.blockNumber >= Number(f.fromBlock) &&
              l.blockNumber <= Math.min(Number(f.toBlock), nodeHead) &&
              addresses.includes(l.address.toLowerCase()),
          )
          .map(({ l, i }) => ({
            address: l.address,
            topics: l.topics ?? [],
            data: '0x',
            blockNumber: hex(l.blockNumber),
            blockHash: hashOf(l.blockNumber),
            transactionHash: hashOf(1000 + l.blockNumber),
            transactionIndex: '0x0',
            logIndex: hex(i),
            removed: false,
          })),
      };
    }
    return { error: { code: -32601, message: `no ${method}` } };
  });

/**
 * A provider that splits one batch across two nodes: the header from
 * `headerNode`, the logs from `logsNode`, the answers put back in order.
 */
const split =
  (headerNode: ReturnType<typeof node>, logsNode: ReturnType<typeof node>) =>
  async (calls: Call[]) =>
    calls.map((call) =>
      call.method === 'eth_getBlockByNumber' ? headerNode([call])[0] : logsNode([call])[0],
    );

/** poller_range_read in memory (EventPollerDao.rangeReads) */
const memoryRangeReads = () => {
  const rows = new Map<string, Map<number, any>>();
  const of = (poller: string, scope: string) => {
    const k = `${poller}:${scope}`;
    if (!rows.has(k)) rows.set(k, new Map());
    return rows.get(k);
  };
  return (poller: string, scope: string | number) => {
    const table = of(poller, `${scope}`);
    return {
      record: async (read: { fromBlock: number; toBlock: number }) => {
        for (const from of [...table.keys()]) {
          if (from > read.fromBlock && from <= read.toBlock) table.delete(from);
        }
        table.set(read.fromBlock, { ...read });
      },
      pending: async (upTo: number, limit: number) =>
        [...table.values()]
          .filter((r) => r.fromBlock <= upTo)
          .sort((a, b) => a.fromBlock - b.fromBlock)
          .slice(0, limit),
      finalize: async (fromBlock: number) => {
        table.delete(fromBlock);
      },
      forgetFrom: async (fromBlock: number) => {
        for (const from of [...table.keys()]) if (from >= fromBlock) table.delete(from);
      },
    };
  };
};

const deadLetters = () => ({
  requeued: async () => [],
  storeFor: () => ({
    find: async () => new Map(),
    recordFailure: async () => ({ attempts: 1, status: 'retrying', id: '1', transientFailures: 1 }),
    resolve: async () => undefined,
  }),
});

describe('T12: a range is final only after a second, deeper read with the same logs', () => {
  const savedEnv = process.env.EVENT_POLLER_CONFIRMATIONS;
  beforeAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = '2';
  });
  afterAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = savedEnv;
  });

  it('Seaport poller: a fill missed by a split batch (lagging logs node) is applied after the second read', async () => {
    const chain: ChainLog[] = [{ address: SEAPORT, blockNumber: 107 }];
    let head = 112;
    let progress = 100;
    let source = split(node(112, chain), node(105, chain)); // logs node 7 blocks behind
    const handled: number[] = [];
    const service = Object.assign(Object.create(EventPollerService.prototype), {
      logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      running: new Set<number>(),
      eventFilter: { topics: [[]] },
      configService: { get: () => undefined },
      pollerProgressRepository: {
        findOne: async () => ({ lastPolledBlock: progress }),
        update: async (values: { lastPolledBlock: number }) => {
          progress = values.lastPolledBlock;
          return [1];
        },
      },
      eventPollerDao: {
        getLatestBlockNumber: async () => head,
        rangeReads: memoryRangeReads(),
      },
      rpcHandlerService: { switchRpcIndex: jest.fn(), incrCounter: jest.fn(), getRpcUrl: () => 'http://lb' },
      pollerDeadLetterDao: deadLetters(),
    });
    service.eventProvider = () => ({ getBlock: async () => ({ timestamp: 1 }) });
    service.logSource = () => source;
    service.handleEvent = async (_chainId: number, event: { blockNumber: number }) => {
      handled.push(event.blockNumber);
    };

    // round 1: the split answer has no log; the S11 check passes (header of 110)
    await service.evmPoll(1868, [SEAPORT], 100);
    expect(handled).toEqual([]);
    expect(progress).toBe(110);

    // the endpoint behaves from now on; the chain moves on
    source = async (calls: Call[]) => node(1000, chain)(calls);
    for (let round = 0; round < 4; round++) {
      head += 2;
      await service.evmPoll(1868, [SEAPORT], 100);
    }
    expect(handled).toContain(107);
    expect(progress).toBeGreaterThanOrEqual(110);
  });

  it('NFT poller: a transfer missed by a split batch is synced after the second read', async () => {
    const chain: ChainLog[] = [
      { address: NFT, blockNumber: 107, topics: [TRANSFER, hashOf(1), hashOf(2), hashOf(3)] },
    ];
    let head = 113; // the NFT poller leaves 1 block + the confirmations
    let progress = 100;
    let source = split(node(113, chain), node(105, chain));
    const applied: number[] = [];
    const service: any = Object.assign(Object.create(EventPollerNftTransferService.prototype), {
      logger: { log: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
      whitelist: new Set([NFT]),
      latestBlockOffset: 3,
      eventFilter: { topics: [[TRANSFER]] },
      ERC721_TRANSFER_TOPIC: TRANSFER,
      projects: [{ name: 'p', chainId: 1868, abi: [], pollingBatch: 100 }],
      pollerProgressProjectRepository: {
        findOne: async () => ({ lastPolledBlock: progress }),
        update: async (values: { lastPolledBlock: number }) => {
          progress = values.lastPolledBlock;
          return [1];
        },
      },
      eventPollerDao: {
        getLatestBlockNumber: async () => head,
        rangeReads: memoryRangeReads(),
        // poller_range_target (U19, reorg-review4.spec.ts): nothing stored
        rangeTargets: () => ({
          store: async () => undefined,
          inRange: async () => [],
          forgetRange: async () => undefined,
        }),
      },
      rpcHandlerService: { switchRpcIndex: jest.fn(), getRpcUrl: () => 'http://lb' },
      pollerDeadLetterDao: deadLetters(),
    });
    service.logSource = () => source;
    service.applyTransfer = jest.fn(async (target: { blockNumber: number }) => {
      applied.push(target.blockNumber);
    });

    const project = { name: 'p', chainId: 1868, abi: [], pollingBatch: 100 };
    await service._evmPoll(project);
    expect(applied).toEqual([]);
    expect(progress).toBe(110);

    source = async (calls: Call[]) => node(1000, chain)(calls);
    for (let round = 0; round < 4; round++) {
      head += 2;
      await service._evmPoll(project);
    }
    expect(applied).toContain(107);
  });

  it('Seaport poller: a range whose second read has the same logs is not read again', async () => {
    const chain: ChainLog[] = [{ address: SEAPORT, blockNumber: 107 }];
    let head = 112;
    let progress = 100;
    const handled: number[] = [];
    const service = Object.assign(Object.create(EventPollerService.prototype), {
      logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      running: new Set<number>(),
      eventFilter: { topics: [[]] },
      configService: { get: () => undefined },
      pollerProgressRepository: {
        findOne: async () => ({ lastPolledBlock: progress }),
        update: async (values: { lastPolledBlock: number }) => {
          progress = values.lastPolledBlock;
          return [1];
        },
      },
      eventPollerDao: { getLatestBlockNumber: async () => head, rangeReads: memoryRangeReads() },
      rpcHandlerService: { switchRpcIndex: jest.fn(), incrCounter: jest.fn(), getRpcUrl: () => 'http://lb' },
      pollerDeadLetterDao: deadLetters(),
    });
    service.eventProvider = () => ({ getBlock: async () => ({ timestamp: 1 }) });
    service.logSource = () => async (calls: Call[]) => node(1000, chain)(calls);
    service.handleEvent = async (_chainId: number, event: { blockNumber: number }) => {
      handled.push(event.blockNumber);
    };
    for (let round = 0; round < 5; round++) {
      await service.evmPoll(1868, [SEAPORT], 100);
      head += 2;
    }
    // applied once, never rewound
    expect(handled).toEqual([107]);
  });
});
