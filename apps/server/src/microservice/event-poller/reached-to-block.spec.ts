import { EventPollerService } from './event-poller.service';
import { Interface } from 'ethers-v6';
import { EventPollerNftTransferService } from '../event-poller-nft-transfer/event-poller-nft-transfer.service';
import { ERC_1155_ABI } from '../event-poller-nft-transfer/constants';

declare const describe: any, it: any, expect: any, jest: any, beforeAll: any, afterAll: any;

// S11 (review 2): a load-balanced RPC endpoint answers the head from one node
// and the logs from another that is still behind. A node that has not reached
// `toBlock` answers no logs for the blocks it lacks; the poller must not
// record that range as done.

const SEAPORT = '0x00000000000000000000000000000000000000aa';
const NFT = '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab';
const hashOf = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (n: number) => `0x${n.toString(16)}`;

/**
 * One node of the endpoint: it has blocks up to `nodeHead`; `logs` are the
 * logs of the chain (it only knows those up to its head). It answers both an
 * ethers provider (`getLogs`, used as found) and a JSON-RPC batch (the fix).
 */
const node = (nodeHead: number, logs: { address: string; blockNumber: number; topics?: string[]; data?: string }[]) => {
  const raw = (l: (typeof logs)[number], i: number) => ({
    address: l.address,
    topics: l.topics ?? [],
    data: l.data ?? '0x',
    blockNumber: hex(l.blockNumber),
    blockHash: hashOf(l.blockNumber),
    transactionHash: hashOf(1000 + l.blockNumber),
    transactionIndex: '0x0',
    logIndex: hex(i),
    removed: false,
  });
  const visible = (from: number, to: number, address: string | string[]) =>
    logs
      .map((l, i) => ({ l, i }))
      .filter(
        ({ l }) =>
          l.blockNumber >= from &&
          l.blockNumber <= Math.min(to, nodeHead) &&
          [address].flat().map((a) => a.toLowerCase()).includes(l.address.toLowerCase()),
      );
  return {
    // ethers provider (v5 and v6 shapes are the same for these fields)
    getLogs: async (f: { address: string | string[]; fromBlock: number; toBlock: number }) =>
      visible(f.fromBlock, f.toBlock, f.address).map(({ l, i }) => ({
        ...raw(l, i),
        blockNumber: l.blockNumber,
        logIndex: i,
        transactionIndex: 0,
        index: i,
      })),
    getBlock: async () => ({ timestamp: 1 }),
    // one JSON-RPC batch, answered in order by this node
    batch: async (calls: { method: string; params: any[] }[]) =>
      calls.map(({ method, params }) => {
        if (method === 'eth_getBlockByNumber') {
          const n = Number(params[0]);
          return { result: n <= nodeHead ? { number: hex(n), hash: hashOf(n) } : null };
        }
        if (method === 'eth_getLogs') {
          const f = params[0];
          return {
            result: visible(Number(f.fromBlock), Number(f.toBlock), f.address).map(({ l, i }) =>
              raw(l, i),
            ),
          };
        }
        return { error: { code: -32601, message: `no ${method}` } };
      }),
  };
};

// poller_range_read with no first read pending (T12 is range-finality.spec.ts)
const rangeReads = () => ({
  record: async () => undefined,
  pending: async () => [],
  finalize: async () => undefined,
  forgetFrom: async () => undefined,
});
// poller_range_target with nothing stored (U19 is reorg-review4.spec.ts)
const rangeTargets = () => ({
  store: async () => undefined,
  inRange: async () => [],
  forgetRange: async () => undefined,
});

const deadLetters = () => ({
  requeued: async () => [],
  storeFor: () => ({
    find: async () => new Map(),
    recordFailure: async () => ({ attempts: 1, status: 'retrying', id: '1', transientFailures: 1 }),
    resolve: async () => undefined,
  }),
});

const seaportPoller = (head: number, rpcNode: ReturnType<typeof node>) => {
  const saved: number[] = [];
  const handled: number[] = [];
  const service = Object.assign(Object.create(EventPollerService.prototype), {
    logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    running: new Set<number>(),
    eventFilter: { topics: [[]] },
    configService: { get: () => undefined },
    pollerProgressRepository: {
      findOne: async () => ({ lastPolledBlock: 100 }),
      update: async (values: { lastPolledBlock: number }) => {
        saved.push(values.lastPolledBlock);
        return [1];
      },
    },
    eventPollerDao: { getLatestBlockNumber: async () => head, rangeReads },
    rpcHandlerService: { switchRpcIndex: jest.fn(), incrCounter: jest.fn(), getRpcUrl: () => 'http://lb' },
    pollerDeadLetterDao: deadLetters(),
  });
  service.eventProvider = () => rpcNode;
  service.logSource = () => rpcNode.batch;
  service.handleEvent = async (_chainId: number, event: { blockNumber: number }) => {
    handled.push(event.blockNumber);
  };
  return { service, saved, handled };
};

describe('S11: a range is done only when the node that served its logs reached toBlock', () => {
  // the head is taken as is here (no confirmations): the check under test is
  // the one that has to hold even when the margin is 0
  const saved = process.env.EVENT_POLLER_CONFIRMATIONS;
  beforeAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = '0';
  });
  afterAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = saved;
  });

  it('Seaport poller: logs from a lagging node do not move the progress', async () => {
    // head 110 from node A; the logs node B is at 105 and has not seen the
    // fill in block 107
    const lagging = node(105, [{ address: SEAPORT, blockNumber: 107 }]);
    const { service, saved, handled } = seaportPoller(110, lagging);

    expect(await service.evmPoll(1868, [SEAPORT], 100)).toBe(false);
    expect(saved).toEqual([]);
    expect(handled).toEqual([]);
  });

  it('Seaport poller: the same range from a node that reached toBlock is applied and saved', async () => {
    const synced = node(110, [{ address: SEAPORT, blockNumber: 107 }]);
    const { service, saved, handled } = seaportPoller(110, synced);

    expect(await service.evmPoll(1868, [SEAPORT], 100)).toBe(true);
    expect(handled).toEqual([107]);
    expect(saved).toEqual([110]);
  });

  it('NFT poller: logs from a lagging node do not move the progress', async () => {
    const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const lagging = node(105, [
      {
        address: NFT,
        blockNumber: 107,
        topics: [TRANSFER, hashOf(1), hashOf(2), hashOf(3)],
      },
    ]);
    const saved: number[] = [];
    const service: any = Object.assign(
      Object.create(EventPollerNftTransferService.prototype),
      {
        logger: { log: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
        whitelist: new Set([NFT]),
        latestBlockOffset: 1,
        eventFilter: { topics: [[TRANSFER]] },
        ERC721_TRANSFER_TOPIC: TRANSFER,
        pollerProgressProjectRepository: {
          findOne: async () => ({ lastPolledBlock: 100 }),
          update: async (values: { lastPolledBlock: number }) => {
            saved.push(values.lastPolledBlock);
            return [1];
          },
        },
        eventPollerDao: { getLatestBlockNumber: async () => 111, rangeReads, rangeTargets },
        rpcHandlerService: {
          switchRpcIndex: jest.fn(),
          createStaticJsonRpcProviderV6: () => lagging,
          getRpcUrl: () => 'http://lb',
        },
        pollerDeadLetterDao: deadLetters(),
      },
    );
    service.logSource = () => lagging.batch;
    service.applyTransfer = jest.fn(async () => undefined);

    await service._evmPoll({ name: 'p', chainId: 1868, abi: [], pollingBatch: 100 });
    expect(saved).toEqual([]);
    expect(service.applyTransfer).not.toHaveBeenCalled();
  });

  it('S20: NFT poller: a transfer log that does not decode is not skipped; it fails like any event', async () => {
    const SINGLE = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62';
    // TransferSingle with no data: the ABI decode throws
    const rpcNode = node(110, [
      { address: NFT, blockNumber: 107, topics: [SINGLE, hashOf(1), hashOf(2), hashOf(3)], data: '0x' },
    ]);
    const saved: number[] = [];
    const failures: string[] = [];
    const service: any = Object.assign(
      Object.create(EventPollerNftTransferService.prototype),
      {
        logger: { log: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() },
        whitelist: new Set([NFT]),
        latestBlockOffset: 1,
        eventFilter: { topics: [[SINGLE]] },
        projects: [{ name: 'p', chainId: 1868, abi: [], pollingBatch: 100 }],
        pollerProgressProjectRepository: {
          findOne: async () => ({ lastPolledBlock: 100 }),
          update: async (values: { lastPolledBlock: number }) => {
            saved.push(values.lastPolledBlock);
            return [1];
          },
        },
        eventPollerDao: { getLatestBlockNumber: async () => 111, rangeReads, rangeTargets },
        rpcHandlerService: {
          switchRpcIndex: jest.fn(),
          createStaticJsonRpcProviderV6: () => rpcNode,
          getRpcUrl: () => 'http://lb',
        },
        pollerDeadLetterDao: {
          requeued: async () => [],
          storeFor: () => ({
            find: async () => new Map(),
            recordFailure: async (event: { key: string }) => {
              failures.push(event.key);
              return { attempts: 1, status: 'retrying', id: '1', transientFailures: 0 };
            },
            resolve: async () => undefined,
          }),
        },
      },
    );
    service.logSource = () => rpcNode.batch;
    service.applyTransfer = jest.fn(async () => undefined);
    service.ERC1155_TRANSFER_SINGLE_TOPIC = SINGLE;
    service.erc1155Interface = new Interface(ERC_1155_ABI);

    await service._evmPoll({ name: 'p', chainId: 1868, abi: [], pollingBatch: 100 });
    // the progress stays in front of block 107, the log is a failed event
    expect(saved.every((block) => block < 107)).toBe(true);
    expect(failures).toEqual([`undecodable:${hashOf(1107)}:0`]);
  });
});
