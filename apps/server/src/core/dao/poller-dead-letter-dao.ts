import { Injectable } from '@nestjs/common';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { env } from '@/configuration/env';
import {
  DeadLetterState,
  DeadLetterStatus,
  DeadLetterStore,
  PollerEvent,
  retryBackoffMs,
} from '@/common/utils/poller-retry';

/** the most rows one `requeued()` call returns */
export const REQUEUED_BATCH = 50;
// the two halves of the rotation of `requeued()` (cursor: the last row returned)
const AFTER_CURSOR_SQL = 'AND (block_number, id) > (:afterBlock, CAST(:afterId AS bigint))';
const UP_TO_CURSOR_SQL = 'AND (block_number, id) <= (:afterBlock, CAST(:afterId AS bigint))';

/** 'order-revalidate' (review 5, V1): a side failure of an applied event, key = order id */
export type PollerName = 'seaport' | 'nft-transfer' | 'order-revalidate';

/**
 * Review 6 X18: the order (`seaport_order` under `alias`) has a PARKED
 * 'order-revalidate' dead letter: its side re-derivation failed
 * deterministically EVENT_POLLER_MAX_ATTEMPTS times, so its state is not
 * known to match the chain. Part of the offerable definition
 * (core/dao/offerable-order.ts: NOT this): such an order is not shown,
 * ranked or matched as fillable while the row is parked, and is again once
 * it is resolved (re-queued by an operator and re-derived) - the dead-letter
 * row is the one source of truth, nothing else is written. Uses the unique
 * index (poller, chain_id, event_key). Model: PollerProgress
 * "hideParkedSide", S7i / S7j.
 */
const quotedAliasSql = (alias: string): string => '"' + alias.replace(/"/g, '""') + '"';
export const revalidationParkedSql = (alias: string): string => {
  const aliasSql = quotedAliasSql(alias);
  return `EXISTS (SELECT 1 FROM poller_dead_letter pdl
                   WHERE pdl.poller = 'order-revalidate' AND pdl.chain_id = ${aliasSql}."chain_id"
                     AND pdl.event_key = ${aliasSql}."id"::text AND pdl.status = 'parked')`;
};

export interface DeadLetterRow {
  id: string;
  poller: PollerName;
  chainId: number;
  eventKey: string;
  blockNumber: number;
  txHash: string | null;
  logIndex: number | null;
  payload: unknown;
  attempts: number;
  /** failures of the RPC endpoint / network: retried, never park (R13) */
  transientFailures: number;
  /**
   * still retrying after EVENT_POLLER_STALL_ALERT_AFTER transient failures:
   * the poller waits for it and logs STALLED at error level (S17, S7d)
   */
  stalled: boolean;
  lastError: string | null;
  status: DeadLetterStatus;
  nextAttemptAt: Date;
  parkedAt: Date | null;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

type DeadLetterFailure = {
  attempts: number;
  status: DeadLetterStatus;
  id: string;
  transientFailures: number;
};

const COLUMNS = `id::text AS id, poller, chain_id AS "chainId", event_key AS "eventKey",
  block_number::int AS "blockNumber", tx_hash AS "txHash", log_index AS "logIndex",
  payload, attempts, transient_failures AS "transientFailures", last_error AS "lastError", status,
  next_attempt_at AS "nextAttemptAt", parked_at AS "parkedAt",
  resolved_at AS "resolvedAt", created_at AS "createdAt", updated_at AS "updatedAt",
  (status = 'retrying' AND transient_failures >= :stallAfter) AS stalled`;

/** Table poller_dead_letter (db/migrations/202612070002_poller_dead_letter.sql). */
@Injectable()
export class PollerDeadLetterDao {
  constructor(private readonly sequelize: Sequelize) {}

  /** The store one poller's rounds use (common/utils/poller-retry.ts). */
  storeFor(
    poller: PollerName,
    chainId: number,
    limits: { maxAttempts?: number; maxBackoffMs?: number } = {},
  ): DeadLetterStore {
    const maxAttempts = limits.maxAttempts ?? env.pollerMaxAttempts();
    const maxBackoffMs = limits.maxBackoffMs ?? env.pollerMaxBackoffMs();
    return {
      find: (keys) => this.find(poller, chainId, keys),
      recordFailure: (event, error, options) =>
        options?.transient
          ? this.recordTransientFailure(poller, chainId, event, error, {
              maxBackoffMs,
            })
          : this.recordFailure(poller, chainId, event, error, {
              maxAttempts,
              maxBackoffMs,
            }),
      resolve: (applied) => this.resolve(poller, chainId, applied),
    };
  }

  async find(
    poller: PollerName,
    chainId: number,
    keys: string[],
  ): Promise<Map<string, DeadLetterState>> {
    const states = new Map<string, DeadLetterState>();
    if (keys.length === 0) return states;
    const rows = (await this.sequelize.query(
      `SELECT event_key AS "eventKey", status, attempts, next_attempt_at AS "nextAttemptAt"
         FROM poller_dead_letter
        WHERE poller = :poller AND chain_id = :chainId AND event_key IN (:keys)`,
      { replacements: { poller, chainId, keys }, type: QueryTypes.SELECT },
    )) as (DeadLetterState & { eventKey: string })[];
    for (const row of rows) {
      states.set(row.eventKey, {
        status: row.status,
        attempts: row.attempts,
        nextAttemptAt: new Date(row.nextAttemptAt),
      });
    }
    return states;
  }

  /** One more failed attempt; parks the event when the budget is used up. */
  async recordFailure(
    poller: PollerName,
    chainId: number,
    event: PollerEvent<unknown>,
    error: string,
    limits: { maxAttempts: number; maxBackoffMs: number },
  ): Promise<DeadLetterFailure> {
    const [rows] = await this.sequelize.query(
      `INSERT INTO poller_dead_letter AS d
              (poller, chain_id, event_key, block_number, tx_hash, log_index, payload,
               attempts, last_error, status, next_attempt_at, parked_at)
       VALUES (:poller, :chainId, :key, :blockNumber, :txHash, :logIndex, CAST(:payload AS jsonb),
               1, :error,
               CASE WHEN 1 >= :maxAttempts THEN 'parked' ELSE 'retrying' END,
               now() + make_interval(secs => :firstBackoffS),
               CASE WHEN 1 >= :maxAttempts THEN now() END)
       ON CONFLICT (poller, chain_id, event_key) DO UPDATE
          SET attempts = d.attempts + 1,
              -- review 10 T2: never lowered (a concurrent defer / failure
              -- for a newer block of the same key keeps its block)
              block_number = GREATEST(d.block_number, EXCLUDED.block_number),
              last_error = EXCLUDED.last_error,
              status = CASE WHEN d.attempts + 1 >= :maxAttempts THEN 'parked' ELSE 'retrying' END,
              next_attempt_at = now() + make_interval(secs =>
                LEAST(:maxBackoffS, power(2, d.attempts)::numeric)),
              parked_at = CASE WHEN d.attempts + 1 >= :maxAttempts THEN now() END,
              resolved_at = NULL,
              updated_at = now()
       RETURNING id::text AS id, attempts, status, transient_failures AS "transientFailures"`,
      {
        replacements: {
          poller,
          chainId,
          key: event.key,
          blockNumber: event.blockNumber,
          txHash: event.txHash ?? null,
          logIndex: event.logIndex ?? null,
          payload: JSON.stringify(event.payload ?? null),
          error: error.slice(0, 2000),
          maxAttempts: limits.maxAttempts,
          maxBackoffS: limits.maxBackoffMs / 1000,
          firstBackoffS: retryBackoffMs(1, limits.maxBackoffMs) / 1000,
        },
      },
    );
    return (rows as DeadLetterFailure[])[0];
  }

  /**
   * A failure of the RPC endpoint / network (common/utils/poller-retry.ts,
   * `isTransientError`): retried after a capped backoff, for as long as it
   * takes. Not an attempt, so it never parks the event (finding R13).
   */
  async recordTransientFailure(
    poller: PollerName,
    chainId: number,
    event: PollerEvent<unknown>,
    error: string,
    limits: { maxBackoffMs: number },
  ): Promise<DeadLetterFailure> {
    const [rows] = await this.sequelize.query(
      `INSERT INTO poller_dead_letter AS d
              (poller, chain_id, event_key, block_number, tx_hash, log_index, payload,
               attempts, transient_failures, last_error, status, next_attempt_at)
       VALUES (:poller, :chainId, :key, :blockNumber, :txHash, :logIndex, CAST(:payload AS jsonb),
               0, 1, :error, 'retrying', now() + make_interval(secs => :firstBackoffS))
       ON CONFLICT (poller, chain_id, event_key) DO UPDATE
          SET transient_failures = d.transient_failures + 1,
              block_number = GREATEST(d.block_number, EXCLUDED.block_number),
              last_error = EXCLUDED.last_error,
              status = CASE WHEN d.status = 'resolved' THEN 'retrying' ELSE d.status END,
              next_attempt_at = now() + make_interval(secs =>
                LEAST(:maxBackoffS, power(2, d.transient_failures)::numeric)),
              resolved_at = NULL,
              updated_at = now()
       RETURNING id::text AS id, attempts, status, transient_failures AS "transientFailures"`,
      {
        replacements: {
          poller,
          chainId,
          key: event.key,
          blockNumber: event.blockNumber,
          txHash: event.txHash ?? null,
          logIndex: event.logIndex ?? null,
          payload: JSON.stringify(event.payload ?? null),
          error: `[transient] ${error}`.slice(0, 2000),
          maxBackoffS: limits.maxBackoffMs / 1000,
          firstBackoffS: retryBackoffMs(1, limits.maxBackoffMs) / 1000,
        },
      },
    );
    return (rows as DeadLetterFailure[])[0];
  }

  /**
   * Review 9 S1: work deferred to the retry path (a side re-derivation that
   * did not fit its event's budget): the row is due now, status retrying;
   * no attempt and no transient failure is counted (a deferral is not a
   * failure). A row already parked stays parked; a resolved one is due again.
   */
  async defer(poller: PollerName, chainId: number, event: PollerEvent<unknown>): Promise<void> {
    await this.sequelize.query(
      `INSERT INTO poller_dead_letter AS d
              (poller, chain_id, event_key, block_number, payload, attempts, transient_failures,
               last_error, status, next_attempt_at)
       VALUES (:poller, :chainId, :key, :blockNumber, CAST(:payload AS jsonb), 0, 0,
               '[deferred] over the side re-derivation budget of its event', 'retrying', now())
       ON CONFLICT (poller, chain_id, event_key) DO UPDATE
          SET status = CASE WHEN d.status = 'parked' THEN d.status ELSE 'retrying' END,
              block_number = GREATEST(d.block_number, EXCLUDED.block_number),
              next_attempt_at = CASE WHEN d.status = 'parked' THEN d.next_attempt_at
                                     ELSE LEAST(d.next_attempt_at, now()) END,
              resolved_at = CASE WHEN d.status = 'parked' THEN d.resolved_at END,
              updated_at = now()`,
      {
        replacements: {
          poller,
          chainId,
          key: event.key,
          blockNumber: event.blockNumber,
          payload: JSON.stringify(event.payload ?? null),
        },
      },
    );
  }

  /**
   * Review 10 T2: the events were applied - each valid for `block` (a poller
   * event: its own block; an 'order-revalidate' row: the block its
   * re-derivation was required to read at, its reads are at or past it).
   * Compare-and-set, one statement per row: resolved only while the row's
   * block is at most that block. A deferral or failure recorded for a NEWER
   * block meanwhile (the NFT poller holds another lock than the Seaport
   * poller's retry) moved the row's block up (GREATEST) and survives: the
   * row stays retrying and is re-derived at its new block. As found every
   * row of the keys was resolved, and the newer deferral was erased (the
   * order stayed offered after its maker sold the token). Model:
   * specs/PollerProgress.tla "resolveAtRead", "failGreatest" (S7l).
   */
  async resolve(poller: PollerName, chainId: number, applied: { key: string; block: number }[]) {
    for (const { key, block } of applied) {
      await this.sequelize.query(
        `UPDATE poller_dead_letter
            SET status = 'resolved', resolved_at = now(), updated_at = now()
          WHERE poller = :poller AND chain_id = :chainId AND event_key = :key
            AND status <> 'resolved' AND block_number <= :block`,
        { replacements: { poller, chainId, key, block } },
      );
    }
  }

  /**
   * Where the last `requeued()` batch of each (poller, chain) ended: the
   * next batch continues after it (per process; a replica has its own, which
   * changes nothing about fairness - every replica still rotates).
   */
  private readonly requeueCursor = new Map<string, { block: number; id: string }>();

  /**
   * Re-queued events behind the poller's progress (an operator set a parked
   * row back to 'retrying', or a failed side re-derivation of
   * 'order-revalidate') that are due for another attempt: at most
   * REQUEUED_BATCH rows, in block order.
   *
   * Review 7 (open item, review 6 X16 limitation): as found every call
   * returned the REQUEUED_BATCH LOWEST-block due rows. A row the caller
   * leaves due - the order-revalidate retry skips the rows of a contract
   * whose circuit breaker is open and touches at most REVAL_RETRY_MAX_ROWS
   * a round - kept its place, so with more due rows than the batch, a due
   * row above them was never offered. Now the batches rotate over all due
   * rows in (block_number, id) order: each call continues after the last
   * row the previous call returned and wraps round to the lowest block, so
   * every due row is offered within ceil(due / REQUEUED_BATCH) calls. With
   * no more due rows than the batch (the usual case) every call returns all
   * of them, as before.
   *
   * The poller's own guarantee is unchanged: these rows are already behind
   * its progress (a dead letter never holds the range back once parked or
   * re-queued; poller-retry.ts), and a batch is still applied in block
   * order (the callers apply it one row at a time, concurrency 1).
   */
  async requeued(
    poller: PollerName,
    chainId: number,
    upToBlock: number,
  ): Promise<DeadLetterRow[]> {
    const cursorKey = `${poller}:${chainId}`;
    const after = this.requeueCursor.get(cursorKey);
    const select = (rangeSql: string, limit: number) =>
      this.sequelize.query(
        `SELECT ${COLUMNS} FROM poller_dead_letter
          WHERE poller = :poller AND chain_id = :chainId AND status = 'retrying'
            AND block_number <= :upToBlock AND next_attempt_at <= now()
            ${rangeSql}
          ORDER BY block_number, id
          LIMIT :limit`,
        {
          replacements: {
            poller,
            chainId,
            upToBlock,
            limit,
            afterBlock: after?.block ?? 0,
            afterId: after?.id ?? '0',
            stallAfter: env.pollerStallAlertAfter(),
          },
          type: QueryTypes.SELECT,
        },
      ) as Promise<DeadLetterRow[]>;
    // after the cursor, then round from the lowest block up to it
    const tail = after
      ? await select(AFTER_CURSOR_SQL, REQUEUED_BATCH)
      : [];
    const head =
      tail.length < REQUEUED_BATCH
        ? await select(
            after ? UP_TO_CURSOR_SQL : '',
            REQUEUED_BATCH - tail.length,
          )
        : [];
    const picked = [...tail, ...head];
    const last = picked[picked.length - 1];
    if (last) {
      this.requeueCursor.set(cursorKey, { block: last.blockNumber, id: last.id });
    } else {
      this.requeueCursor.delete(cursorKey);
    }
    // one batch in block order (head holds the lower blocks)
    return [...head, ...tail];
  }

  /** For operators: what is failing or parked (newest first). */
  async list(options: {
    status?: DeadLetterStatus;
    limit?: number;
  }): Promise<DeadLetterRow[]> {
    return (await this.sequelize.query(
      `SELECT ${COLUMNS} FROM poller_dead_letter
        WHERE (CAST(:status AS varchar) IS NULL AND status <> 'resolved') OR status = :status
        ORDER BY updated_at DESC
        LIMIT :limit`,
      {
        replacements: {
          status: options.status ?? null,
          limit: Math.min(Math.max(options.limit ?? 100, 1), 500),
          stallAfter: env.pollerStallAlertAfter(),
        },
        type: QueryTypes.SELECT,
      },
    )) as DeadLetterRow[];
  }
}
