import {
  JsonRpcCall,
  RangeRead,
  RangeReadStore,
  confirmRanges,
  firstRead,
  rangeDigest,
} from './poller-logs';
import { TransientRpcError } from './poller-retry';

/**
 * T12 (review 3): the second read of a block range (common/utils/poller-logs.ts
 * `confirmRanges`), with a fake provider that reorders, drops or changes the
 * logs of a range. The poller-level scenario is
 * microservice/event-poller/range-finality.spec.ts.
 */
const ADDR = '0x00000000000000000000000000000000000000aa';
const hashOf = (n: number, fork = 0) => `0x${(n + fork * 1_000_000).toString(16).padStart(64, '0')}`;
const hex = (n: number) => `0x${n.toString(16)}`;

type ChainLog = { blockNumber: number; logIndex: number; fork?: number };
const raw = (l: ChainLog) => ({
  address: ADDR,
  topics: [],
  data: '0x',
  blockNumber: hex(l.blockNumber),
  blockHash: hashOf(l.blockNumber, l.fork),
  transactionHash: hashOf(5000 + l.blockNumber),
  transactionIndex: '0x0',
  logIndex: hex(l.logIndex),
  removed: false,
});
const asRangeLog = (l: ChainLog) => ({
  address: ADDR,
  blockNumber: l.blockNumber,
  blockHash: hashOf(l.blockNumber, l.fork),
  transactionHash: hashOf(5000 + l.blockNumber),
  logIndex: l.logIndex,
});

/** A node with the given logs; `order` lets it answer them in any order. */
const provider =
  (logs: ChainLog[], order: (logs: ChainLog[]) => ChainLog[] = (x) => x) =>
  async (calls: JsonRpcCall[]) =>
    calls.map(({ method, params }) => {
      if (method === 'eth_getBlockByNumber') {
        const n = Number(params[0]);
        return { result: { number: hex(n), hash: hashOf(n) } };
      }
      const f = params[0] as { fromBlock: string; toBlock: string };
      return {
        result: order(
          logs.filter(
            (l) => l.blockNumber >= Number(f.fromBlock) && l.blockNumber <= Number(f.toBlock),
          ),
        ).map(raw),
      };
    });

const memoryStore = (reads: RangeRead[]) => {
  const rows = new Map(reads.map((r) => [r.fromBlock, r]));
  const store: RangeReadStore & { rows: Map<number, RangeRead> } = {
    rows,
    record: async (read) => void rows.set(read.fromBlock, read),
    pending: async (upTo, limit) =>
      [...rows.values()]
        .filter((r) => r.fromBlock <= upTo)
        .sort((a, b) => a.fromBlock - b.fromBlock)
        .slice(0, limit),
    finalize: async (from) => void rows.delete(from),
    forgetFrom: async (from) => {
      for (const k of [...rows.keys()]) if (k >= from) rows.delete(k);
    },
  };
  return store;
};

const chain: ChainLog[] = [
  { blockNumber: 103, logIndex: 0 },
  { blockNumber: 103, logIndex: 1 },
  { blockNumber: 107, logIndex: 4 },
];

describe('rangeDigest', () => {
  it('does not depend on the order of the logs', () => {
    expect(rangeDigest(chain.map(asRangeLog))).toBe(
      rangeDigest([...chain].reverse().map(asRangeLog)),
    );
  });
  it('changes with a missing log or another block hash', () => {
    const digest = rangeDigest(chain.map(asRangeLog));
    expect(rangeDigest(chain.slice(1).map(asRangeLog))).not.toBe(digest);
    expect(
      rangeDigest(chain.map((l, i) => asRangeLog(i === 2 ? { ...l, fork: 1 } : l))),
    ).not.toBe(digest);
  });
});

describe('confirmRanges', () => {
  const run = (store: RangeReadStore, batch: ReturnType<typeof provider>, latestBlock: number) => {
    const rewound: number[] = [];
    return {
      rewound,
      outcome: confirmRanges({
        batch,
        filters: [{ address: ADDR }],
        store,
        readCheckpoint: 120,
        latestBlock,
        confirmations: 5,
        rewind: async (block) => void rewound.push(block),
      }),
    };
  };

  it('the same logs, answered in another order: final, nothing read again', async () => {
    const store = memoryStore([firstRead(chain.map(asRangeLog), 101, 110)]);
    const { outcome, rewound } = run(store, provider(chain, (x) => [...x].reverse()), 120);
    expect((await outcome).finalized.map((r) => r.fromBlock)).toEqual([101]);
    expect(rewound).toEqual([]);
    expect(store.rows.size).toBe(0);
  });

  it('a first read that missed a log (lagging node): the read checkpoint goes back', async () => {
    const first = firstRead(chain.slice(0, 2).map(asRangeLog), 101, 110);
    const later = firstRead([], 111, 120);
    const store = memoryStore([first, later]);
    const { outcome, rewound } = run(store, provider(chain), 130);
    const result = await outcome;
    expect(result.changed?.range.fromBlock).toBe(101);
    expect(result.changed?.logCount).toBe(3);
    expect(rewound).toEqual([100]);
    // the records from that range on are forgotten (read again)
    expect(store.rows.size).toBe(0);
  });

  it('a log whose block was replaced (reorg below toBlock): read again', async () => {
    const store = memoryStore([firstRead(chain.map(asRangeLog), 101, 110)]);
    const reorged = chain.map((l) => (l.blockNumber === 103 ? { ...l, fork: 1 } : l));
    const { outcome, rewound } = run(store, provider(reorged), 120);
    expect((await outcome).changed?.range.fromBlock).toBe(101);
    expect(rewound).toEqual([100]);
  });

  it('a range not yet N blocks deeper is not read a second time', async () => {
    const store = memoryStore([firstRead([], 101, 110)]);
    const batch = jest.fn(provider(chain));
    const { outcome, rewound } = run(store, batch, 114); // 110 + 5 > 114
    expect((await outcome).finalized).toEqual([]);
    expect(batch).not.toHaveBeenCalled();
    expect(rewound).toEqual([]);
    expect(store.rows.size).toBe(1);
  });

  it('a second read that fails changes nothing (TransientRpcError)', async () => {
    const store = memoryStore([firstRead([], 101, 110)]);
    const failing = async (calls: JsonRpcCall[]) =>
      calls.map(() => ({ error: { code: -32000, message: 'header not found' } }));
    const { outcome, rewound } = run(store, failing as any, 120);
    await expect(outcome).rejects.toBeInstanceOf(TransientRpcError);
    expect(rewound).toEqual([]);
    expect(store.rows.size).toBe(1);
  });
});
