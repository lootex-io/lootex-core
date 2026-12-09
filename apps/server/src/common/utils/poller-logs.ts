/**
 * The logs of a block range, read so that "no logs" can be trusted (finding
 * S11).
 *
 * The pollers learn the head from one request and read the logs with
 * another. Behind a load-balanced endpoint (CHAIN_RPC_URL_EVENT_POLLER is
 * often one) those two requests can reach different nodes, and a node that
 * has not imported block N yet answers `eth_getLogs(.., toBlock >= N)` with
 * no logs for the blocks it lacks — some clients clamp the range to their
 * head instead of failing. Recording such a range as done skips its events
 * for good.
 *
 * Therefore one JSON-RPC BATCH (one HTTP request, one connection) asks
 * first for the header of `toBlock` and then for the logs. A node answers a
 * batch in order and imports a block together with its logs, so a non-null
 * header means the node that answered had `toBlock`, logs included, before it
 * looked for the logs. A null header (node behind), any error item, a log
 * outside the range, a removed log, or a log of `toBlock` with another block
 * hash (a reorg between the two items) is a `TransientRpcError`: the caller
 * saves nothing and reads the range again.
 *
 * Why not the alternatives: `eth_getLogs({ blockHash })` proves the node has
 * the block but works for one block only (a request per block when catching
 * up); `eth_blockNumber` after `eth_getLogs` in a SEPARATE request may reach
 * yet another node. Limitation: a load balancer that splits one batch across
 * nodes defeats the check; the second read of every range (range finality,
 * T12, below) is the line for that case.
 */
import { createHash } from 'crypto';
import { ethers } from 'ethers';
import { TransientRpcError, rpcRequest } from './poller-retry';

export type JsonRpcCall = { method: string; params: unknown[] };
export type JsonRpcAnswer = { result?: unknown; error?: { code?: number; message?: string } };
/** Sends the calls as ONE JSON-RPC batch; answers in the order of the calls. */
export type JsonRpcBatch = (calls: JsonRpcCall[]) => Promise<JsonRpcAnswer[]>;

/** A log as the node returned it, with numbers decoded. */
export interface RangeLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
  transactionIndex: number;
  logIndex: number;
  removed: boolean;
}

export interface LogFilter {
  address: string | string[];
  topics?: unknown[];
}

const hex = (n: number) => `0x${n.toString(16)}`;

/** One HTTP POST of a JSON-RPC batch to `url` (ethers' fetch, with a deadline). */
export const httpJsonRpcBatch =
  (url: string, timeoutMs = 30_000): JsonRpcBatch =>
  async (calls) => {
    const body = calls.map((call, i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: call.method,
      params: call.params,
    }));
    const answer = await rpcRequest(
      `JSON-RPC batch (${calls.map((c) => c.method).join(', ')})`,
      () => ethers.utils.fetchJson({ url, timeout: timeoutMs }, JSON.stringify(body)),
      timeoutMs + 1000,
    );
    if (!Array.isArray(answer)) {
      // e.g. one error object for the whole batch
      throw new TransientRpcError(
        `JSON-RPC batch: the endpoint did not answer a batch: ${JSON.stringify(answer)?.slice(0, 300)}`,
      );
    }
    // a malformed item (null, no id) is "no answer" for its call, not a TypeError
    const byId = new Map(
      answer.map((item: { id?: unknown } | null) => [Number(item?.id), item]),
    );
    return calls.map((_, i) => {
      const item = byId.get(i + 1) as JsonRpcAnswer | undefined;
      return item ?? { error: { message: `no answer for item ${i + 1}` } };
    });
  };

const toRangeLog = (raw: any): RangeLog => ({
  address: `${raw.address}`.toLowerCase(),
  topics: raw.topics ?? [],
  data: raw.data ?? '0x',
  blockNumber: Number(raw.blockNumber),
  blockHash: `${raw.blockHash}`.toLowerCase(),
  transactionHash: raw.transactionHash,
  transactionIndex: Number(raw.transactionIndex),
  logIndex: Number(raw.logIndex),
  removed: raw.removed === true,
});

/**
 * The logs of every filter in [fromBlock, toBlock], in chain order, from a
 * node that had reached `toBlock` (see the top of this file). Throws a
 * `TransientRpcError` otherwise.
 */
export const getLogsUpTo = async (
  batch: JsonRpcBatch,
  filters: LogFilter[],
  fromBlock: number,
  toBlock: number,
): Promise<RangeLog[]> => {
  if (!(Number.isSafeInteger(fromBlock) && Number.isSafeInteger(toBlock) && fromBlock <= toBlock)) {
    throw new Error(`invalid block range ${fromBlock}-${toBlock}`);
  }
  const calls: JsonRpcCall[] = [
    // first: the node must have toBlock before it looks for the logs
    { method: 'eth_getBlockByNumber', params: [hex(toBlock), false] },
    ...filters.map((filter) => ({
      method: 'eth_getLogs',
      params: [
        {
          address: filter.address,
          ...(filter.topics ? { topics: filter.topics } : {}),
          fromBlock: hex(fromBlock),
          toBlock: hex(toBlock),
        },
      ],
    })),
  ];
  const answers = await batch(calls);
  const failed = answers.findIndex((answer) => !answer || answer.error);
  if (failed >= 0) {
    const error = answers[failed]?.error;
    throw new TransientRpcError(
      `${calls[failed].method} ${fromBlock}-${toBlock}: ${error?.message ?? 'no answer'} (code ${error?.code})`,
      error,
    );
  }
  const header = answers[0].result as { number?: string; hash?: string } | null;
  if (!header || Number(header.number) !== toBlock || typeof header.hash !== 'string') {
    throw new TransientRpcError(
      `the RPC node that served the logs has not reached block ${toBlock} yet (no header in the same batch)`,
    );
  }
  const toBlockHash = header.hash.toLowerCase();
  const logs: RangeLog[] = [];
  for (let i = 1; i < answers.length; i++) {
    const result = answers[i].result;
    if (!Array.isArray(result)) {
      throw new TransientRpcError(`eth_getLogs ${fromBlock}-${toBlock}: not a list of logs`);
    }
    for (const raw of result) {
      const log = toRangeLog(raw);
      if (log.removed) {
        throw new TransientRpcError(`eth_getLogs ${fromBlock}-${toBlock}: a removed log (reorg in progress)`);
      }
      if (!(log.blockNumber >= fromBlock && log.blockNumber <= toBlock)) {
        throw new TransientRpcError(
          `eth_getLogs ${fromBlock}-${toBlock}: a log of block ${log.blockNumber} outside the range`,
        );
      }
      if (log.blockNumber === toBlock && log.blockHash !== toBlockHash) {
        throw new TransientRpcError(
          `eth_getLogs ${fromBlock}-${toBlock}: block ${toBlock} changed between the header and the logs (reorg)`,
        );
      }
      logs.push(log);
    }
  }
  logs.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  return logs;
};

/*
 * Range finality (finding T12).
 *
 * The batch above proves only that SOME node had `toBlock`: a provider that
 * routes the items of one batch to different nodes (or a load balancer that
 * splits it) can answer the header from a synced node and the logs from a
 * lagging one, and only the hash of `toBlock` is compared. So the first read
 * of a range is applied at once (the read checkpoint, `last_polled_block`),
 * and its answer is recorded (`poller_range_read`). A range is FINAL only
 * after a second read, once it is EVENT_POLLER_CONFIRMATIONS blocks deeper
 * than the first read was allowed to go, gave the same logs (same blocks,
 * block hashes, transactions, log indexes). A second answer that differs
 * sends the read checkpoint back to the start of that range: it is read and
 * applied again (every handler is idempotent). The final checkpoint is the
 * block before the oldest range not final yet (or the read checkpoint when
 * there is none). Model: specs/PollerProgress.tla (Recheck, S7f,
 * PollerProgress.split*.cfg). Assumption: a node that answers is fewer than
 * EVENT_POLLER_CONFIRMATIONS blocks behind the head, so the deeper read is
 * complete.
 */

/** The identity of a log, enough to tell two answers for one range apart. */
export type LogIdentity = Pick<RangeLog, 'blockNumber' | 'blockHash' | 'transactionHash' | 'logIndex' | 'address'>;

/** A first read of [fromBlock, toBlock] whose second read is still due. */
export interface RangeRead {
  fromBlock: number;
  toBlock: number;
  digest: string;
  logCount: number;
}

/** Table poller_range_read for one poller and one scope (chain / project). */
export interface RangeReadStore {
  /** Records a first read (and drops any older record it overlaps). */
  record(read: RangeRead): Promise<void>;
  /** First reads that start at or before `upTo`, oldest first. */
  pending(upTo: number, limit: number): Promise<RangeRead[]>;
  /** The second read agreed: the range is final. */
  finalize(fromBlock: number): Promise<void>;
  /** Forgets the first reads from `fromBlock` on (they are read again). */
  forgetFrom(fromBlock: number): Promise<void>;
}

/**
 * U19 (review 4): the targets (holders / tokens to sync) the reads of blocks
 * not final yet named (table poller_range_target). Stored before a read is
 * applied, synced again by every read of their block, dropped once the
 * block is final.
 */
export interface RangeTargetStore<T> {
  store(targets: { block: number; key: string; target: T }[]): Promise<void>;
  inRange(fromBlock: number, toBlock: number): Promise<{ block: number; key: string; target: T }[]>;
  forgetRange(fromBlock: number, toBlock: number): Promise<void>;
}

/** Order-independent fingerprint of the logs of a range. */
export const rangeDigest = (logs: LogIdentity[]): string => {
  const lines = logs
    .map(
      (log) =>
        `${Number(log.blockNumber)}:${`${log.blockHash}`.toLowerCase()}:${`${log.transactionHash}`.toLowerCase()}:${Number(log.logIndex)}:${`${log.address}`.toLowerCase()}`,
    )
    .sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
};

/** The first read of [fromBlock, upTo], of which `logs` may hold more. */
export const firstRead = (logs: LogIdentity[], fromBlock: number, upTo: number): RangeRead => {
  const inRange = logs.filter((log) => log.blockNumber >= fromBlock && log.blockNumber <= upTo);
  return { fromBlock, toBlock: upTo, digest: rangeDigest(inRange), logCount: inRange.length };
};

export interface FinalityOutcome {
  /** ranges that became final in this pass */
  finalized: RangeRead[];
  /** the first range whose second read differed (the read checkpoint went back) */
  changed?: { range: RangeRead; logCount: number };
}

/**
 * The second read of the ranges whose time has come: at most `maxRanges`,
 * oldest first, each one only once `toBlock + confirmations <= latestBlock`
 * (`latestBlock` = the highest block the poller may read now). Stops at the
 * first range that differs: `rewind(range.fromBlock - 1)` puts the read
 * checkpoint back, then the records from that range on are forgotten.
 * Throws (TransientRpcError) when a range can not be read; nothing changes.
 */
export const confirmRanges = async (options: {
  batch: JsonRpcBatch;
  filters: LogFilter[];
  store: RangeReadStore;
  readCheckpoint: number;
  latestBlock: number;
  confirmations: number;
  rewind: (toBlock: number) => Promise<unknown>;
  maxRanges?: number;
  /**
   * U18: called before every write (finalize, rewind, forget); throws when
   * the caller may not write any more (its job lock was lost: `run.check`)
   */
  check?: () => void;
}): Promise<FinalityOutcome> => {
  const { batch, filters, store, readCheckpoint, latestBlock, confirmations, rewind } = options;
  const check = options.check ?? (() => undefined);
  const finalized: RangeRead[] = [];
  const due = await store.pending(readCheckpoint, options.maxRanges ?? 5);
  for (const range of due) {
    if (range.toBlock + confirmations > latestBlock) break; // not deep enough yet
    const second = await getLogsUpTo(batch, filters, range.fromBlock, range.toBlock);
    if (rangeDigest(second) === range.digest) {
      check();
      await store.finalize(range.fromBlock);
      finalized.push(range);
      continue;
    }
    // read checkpoint first: a crash in between leaves records past it,
    // which are ignored (pending only looks up to the read checkpoint) and
    // replaced when the range is read again
    check();
    await rewind(range.fromBlock - 1);
    check();
    await store.forgetFrom(range.fromBlock);
    return { finalized, changed: { range, logCount: second.length } };
  }
  return { finalized };
};
