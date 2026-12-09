import { ethers } from 'ethers';
import { EventPollerService } from './event-poller.service';
import { SEAPORT_ABI } from './constants';
import { EventPollerNftTransferService } from '../event-poller-nft-transfer/event-poller-nft-transfer.service';
import { ERC_1155_ABI } from '../event-poller-nft-transfer/constants';

declare const describe: any, it: any, expect: any, jest: any, beforeAll: any, afterAll: any;

/*
 * Review 4.
 *  U9  a fill re-mined at another log index by a reorg inside the
 *      confirmation window must not leave two sale rows
 *      (specs/PollerProgress.tla "supersedeSale", S9 / S9a).
 *  U19 a re-read after a reorg syncs every holder an earlier read named, not
 *      only those of the new logs ("resyncFirstRead", S10).
 *  U10 a poller whose progress row could not be created at boot (RPC down)
 *      starts once the RPC answers.
 */

const SEAPORT = '0x00000000000000000000000000000000000000aa';
const NFT = '0x0000000000000000000000000000000000001155';
const hashOf = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const hex = (n: number) => `0x${n.toString(16)}`;
type Call = { method: string; params: any[] };
type RawLog = {
  address: string;
  blockNumber: number;
  tx: string;
  logIndex: number;
  topics: string[];
  data: string;
  /** another fork of the same height: another block hash */
  fork?: number;
};

/** a node with the whole chain; `logs()` is the chain now (it may change: a reorg) */
const node = (logs: () => RawLog[]) => async (calls: Call[]) =>
  calls.map(({ method, params }) => {
    if (method === 'eth_getBlockByNumber') {
      const n = Number(params[0]);
      return { result: { number: hex(n), hash: hashOf(n) } };
    }
    const f = params[0];
    const addresses = [f.address].flat().map((a: string) => a.toLowerCase());
    return {
      result: logs()
        .filter(
          (l) =>
            l.blockNumber >= Number(f.fromBlock) &&
            l.blockNumber <= Number(f.toBlock) &&
            addresses.includes(l.address.toLowerCase()),
        )
        .map((l) => ({
          address: l.address,
          topics: l.topics,
          data: l.data,
          blockNumber: hex(l.blockNumber),
          // a reorg changes the block's hash too
          blockHash: hashOf(l.blockNumber * 1000 + l.logIndex + (l.fork ?? 0) * 1_000_000),
          transactionHash: l.tx,
          transactionIndex: '0x0',
          logIndex: hex(l.logIndex),
          removed: false,
        })),
    };
  });

const memoryRangeReads = () => {
  const table = new Map<number, any>();
  return () => ({
    record: async (read: { fromBlock: number; toBlock: number }) => {
      for (const from of [...table.keys()]) if (from > read.fromBlock && from <= read.toBlock) table.delete(from);
      table.set(read.fromBlock, { ...read });
    },
    pending: async (upTo: number, limit: number) =>
      [...table.values()].filter((r) => r.fromBlock <= upTo).sort((a, b) => a.fromBlock - b.fromBlock).slice(0, limit),
    finalize: async (fromBlock: number) => void table.delete(fromBlock),
    forgetFrom: async (fromBlock: number) => {
      for (const from of [...table.keys()]) if (from >= fromBlock) table.delete(from);
    },
  });
};

/** poller_range_target in memory (EventPollerDao.rangeTargets) */
const memoryRangeTargets = () => {
  const rows = new Map<string, { block: number; key: string; target: any }>();
  return () => ({
    store: async (targets: { block: number; key: string; target: any }[]) => {
      for (const t of targets) {
        const k = `${t.block}|${t.key}`;
        if (!rows.has(k)) rows.set(k, JSON.parse(JSON.stringify(t)));
      }
    },
    inRange: async (from: number, to: number) =>
      [...rows.values()].filter((r) => r.block >= from && r.block <= to),
    forgetRange: async (from: number, to: number) => {
      for (const [k, r] of rows) if (r.block >= from && r.block <= to) rows.delete(k);
    },
  });
};

const deadLetters = () => ({
  requeued: async () => [],
  storeFor: () => ({
    find: async () => new Map(),
    recordFailure: async () => ({ attempts: 1, status: 'retrying', id: '1', transientFailures: 1 }),
    resolve: async () => undefined,
  }),
});

const logger = () => ({ debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() });

describe('review 4: reorg inside the confirmation window', () => {
  const savedEnv = process.env.EVENT_POLLER_CONFIRMATIONS;
  beforeAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = '2';
  });
  afterAll(() => {
    process.env.EVENT_POLLER_CONFIRMATIONS = savedEnv;
  });

  it('U9: a fill re-mined at another log index leaves exactly one sale row', async () => {
    const seaport = new ethers.utils.Interface(SEAPORT_ABI);
    const ORDER = hashOf(0xabc);
    const TX = hashOf(0x7777);
    const fill = (logIndex: number): RawLog => {
      const encoded = seaport.encodeEventLog(seaport.getEvent('OrderFulfilled'), [
        ORDER,
        '0x0000000000000000000000000000000000000001',
        ethers.constants.AddressZero,
        '0x0000000000000000000000000000000000000002',
        [],
        [],
      ]);
      return { address: SEAPORT, blockNumber: 107, tx: TX, logIndex, topics: encoded.topics, data: encoded.data };
    };
    let chain: RawLog[] = [fill(0)];
    let head = 112;
    let progress = 100;
    // seaport_order_history: unique per (tx, log index, order) - the real index
    const history = new Map<string, { tx: string; logIndex: number; hash: string }>();
    const service: any = Object.assign(Object.create(EventPollerService.prototype), {
      logger: logger(),
      seaportInterface: seaport,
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
      rpcHandlerService: { switchRpcIndex: jest.fn(), incrCounter: jest.fn(), getRpcUrl: () => 'http://node' },
      pollerDeadLetterDao: deadLetters(),
      // the SQL of SeaportOrderHistoryDao.deleteSupersededEventRows (its
      // own test against Postgres: seaport-order-history-dao.dbtest.ts)
      seaportOrderHistoryDao: {
        deleteSupersededEventRows: async (_c: number, tx: string, logs: { logIndex: number; orderHash: string }[]) => {
          const keep = new Set(logs.map((l) => `${l.logIndex}:${l.orderHash.toLowerCase()}`));
          const hashes = new Set(logs.map((l) => l.orderHash.toLowerCase()));
          const deleted: string[] = [];
          for (const [k, row] of history) {
            if (row.tx === tx.toLowerCase() && hashes.has(row.hash) && !keep.has(`${row.logIndex}:${row.hash}`)) {
              history.delete(k);
              deleted.push(k);
            }
          }
          return deleted;
        },
      },
    });
    service.eventProvider = () => ({ getBlock: async () => ({ timestamp: 1 }) });
    service.logSource = () => node(() => chain);
    // the fill handler: a sale row per chain log (ignoreDuplicates)
    service.handleEvent = async (_chainId: number, event: any) => {
      const parsed = seaport.parseLog(event);
      const row = { tx: `${event.transactionHash}`.toLowerCase(), logIndex: Number(event.logIndex), hash: `${parsed.args.orderHash}`.toLowerCase() };
      history.set(`${row.tx}:${row.logIndex}:${row.hash}`, row);
    };

    await service.evmPoll(1868, [SEAPORT], 100);
    expect([...history.values()].map((r) => r.logIndex)).toEqual([0]);

    // reorg inside the window: the same transaction re-mined, its fill now log 3
    chain = [fill(3)];
    for (let round = 0; round < 5; round++) {
      head += 2;
      await service.evmPoll(1868, [SEAPORT], 100);
    }
    // one sale row, the one of the log the chain has now
    expect([...history.values()].map((r) => r.logIndex)).toEqual([3]);
  });

  it('U19: the holder named only by the vanished transfer is synced again', async () => {
    const erc1155 = new ethers.utils.Interface(ERC_1155_ABI);
    const HOLDER_A = '0x00000000000000000000000000000000000000a1';
    const HOLDER_B = '0x00000000000000000000000000000000000000b2';
    const SELLER = '0x00000000000000000000000000000000000000c3';
    const transferTo = (to: string, fork: number): RawLog => {
      const encoded = erc1155.encodeEventLog(erc1155.getEvent('TransferSingle'), [SELLER, SELLER, to, 8, 1]);
      return { address: NFT, blockNumber: 107, tx: hashOf(0x8888 + fork), logIndex: 0, fork, topics: encoded.topics, data: encoded.data };
    };
    let chain: RawLog[] = [transferTo(HOLDER_A, 0)];
    let head = 113;
    let progress = 100;
    const synced: { to?: string; at: number }[] = [];
    let round = 0;
    const service: any = Object.assign(Object.create(EventPollerNftTransferService.prototype), {
      logger: logger(),
      whitelist: new Set([NFT]),
      latestBlockOffset: 3,
      eventFilter: { topics: [[]] },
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
        rangeTargets: memoryRangeTargets(),
      },
      rpcHandlerService: { switchRpcIndex: jest.fn(), getRpcUrl: () => 'http://node' },
      pollerDeadLetterDao: deadLetters(),
    });
    service.ERC721_TRANSFER_TOPIC = ethers.utils.id('Transfer(address,address,uint256)');
    service.ERC1155_TRANSFER_SINGLE_TOPIC = ethers.utils.id('TransferSingle(address,address,address,uint256,uint256)');
    service.ERC1155_TRANSFER_BATCH_TOPIC = ethers.utils.id('TransferBatch(address,address,address,uint256[],uint256[])');
    service.erc1155Interface = { parseLog: (log: any) => erc1155.parseLog(log) };
    service.logSource = () => node(() => chain);
    service.applyTransfer = jest.fn(async (target: { toAddress?: string }) => {
      synced.push({ to: target.toAddress, at: round });
    });
    const project = service.projects[0];

    await service._evmPoll(project);
    expect(synced.map((s) => s.to)).toEqual([HOLDER_A]);

    // reorg inside the window: block 107 now sends the unit to B
    chain = [transferTo(HOLDER_B, 1)];
    for (round = 1; round <= 5; round++) {
      head += 2;
      await service._evmPoll(project);
    }
    const afterReorg = synced.filter((s) => s.at >= 1).map((s) => s.to);
    expect(afterReorg).toContain(HOLDER_B);
    // A's balance was raised by the vanished transfer: read again
    expect(afterReorg).toContain(HOLDER_A);
  });
});

describe('U10: a progress row that could not be created at boot', () => {
  it('Seaport poller: created by the first round once the RPC answers', async () => {
    let row: { lastPolledBlock: number } | null = null;
    let rpcUp = false;
    const service: any = Object.assign(Object.create(EventPollerService.prototype), {
      logger: logger(),
      eventFilter: { topics: [[]] },
      configService: { get: () => undefined },
      pollerProgressRepository: {
        findOne: async () => row,
        create: async (values: { lastPolledBlock: number }) => {
          row = { lastPolledBlock: values.lastPolledBlock };
          return row;
        },
        update: async (values: { lastPolledBlock: number }) => {
          row = { lastPolledBlock: values.lastPolledBlock };
          return [1];
        },
      },
      eventPollerDao: {
        getLatestBlockNumber: async () => {
          if (!rpcUp) throw new Error('connect ECONNREFUSED');
          return 500;
        },
        rangeReads: memoryRangeReads(),
      },
      rpcHandlerService: { switchRpcIndex: jest.fn(), incrCounter: jest.fn(), getRpcUrl: () => 'http://node' },
      pollerDeadLetterDao: deadLetters(),
    });
    service.eventProvider = () => ({ getBlock: async () => ({ timestamp: 1 }) });
    service.logSource = () => node(() => []);

    await service.onModuleInit(); // RPC down: only logged
    expect(row).toBeNull();
    await service.evmPoll(1868, [SEAPORT], 100); // still down
    expect(row).toBeNull();

    rpcUp = true;
    await service.evmPoll(1868, [SEAPORT], 100);
    expect(row).not.toBeNull();
    // starts at the head it found (501) and polls from there
    expect(row.lastPolledBlock).toBeGreaterThanOrEqual(500);
  });

  it('NFT poller: the project is not dropped, and the round creates its row', async () => {
    let row: { lastPolledBlock: number } | null = null;
    let rpcUp = false;
    const service: any = Object.assign(Object.create(EventPollerNftTransferService.prototype), {
      logger: logger(),
      whitelist: new Set([NFT]),
      latestBlockOffset: 3,
      eventFilter: { topics: [[]] },
      configService: { get: () => undefined },
      projects: [{ name: 'p', chainId: 1868, abi: [], pollingBatch: 100 }],
      pollerProgressProjectRepository: {
        findOne: async () => row,
        create: async (values: { lastPolledBlock: number }) => {
          row = { lastPolledBlock: values.lastPolledBlock };
          return row;
        },
        update: async (values: { lastPolledBlock: number }) => {
          row = { lastPolledBlock: values.lastPolledBlock };
          return [1];
        },
      },
      eventPollerDao: {
        getLatestBlockNumber: async () => {
          if (!rpcUp) throw new Error('connect ECONNREFUSED');
          return 500;
        },
        rangeReads: memoryRangeReads(),
        rangeTargets: memoryRangeTargets(),
      },
      rpcHandlerService: { switchRpcIndex: jest.fn(), getRpcUrl: () => 'http://node' },
      pollerDeadLetterDao: deadLetters(),
    });
    service.syncWhitelistRanges = async () => undefined;
    service.logSource = () => node(() => []);

    await service.onModuleInit(); // RPC down
    expect(service.projects.map((p: { name: string }) => p.name)).toEqual(['p']);

    rpcUp = true;
    await service._evmPoll(service.projects[0]);
    expect(row).not.toBeNull();
  });
});
