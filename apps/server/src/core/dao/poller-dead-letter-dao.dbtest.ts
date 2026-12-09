import { randomBytes } from 'crypto';
import { Sequelize } from 'sequelize-typescript';
import { PollerDeadLetterDao } from '@/core/dao/poller-dead-letter-dao';
import { applyRound, fromRpc, PollerEvent } from '@/common/utils/poller-retry';
import { connectTestDb } from '@/test-support/db';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

// Chain id no real poller uses, so the rows never meet the running stack's.
const CHAIN = 990_001;
const silent = { error: () => undefined, warn: () => undefined };

describe('PollerDeadLetterDao (poller poison pill)', () => {
  let sequelize: Sequelize;
  let dao: PollerDeadLetterDao;

  beforeAll(async () => {
    sequelize = await connectTestDb();
    dao = new PollerDeadLetterDao(sequelize);
    await sequelize.query('DELETE FROM poller_dead_letter WHERE chain_id = :c', {
      replacements: { c: CHAIN },
    });
  });

  afterAll(async () => {
    await sequelize.query('DELETE FROM poller_dead_letter WHERE chain_id = :c', {
      replacements: { c: CHAIN },
    });
    await sequelize.close();
  });

  const event = (block: number): PollerEvent<number> => {
    const tx = `0x${randomBytes(32).toString('hex')}`;
    return {
      key: `${tx}:0`,
      blockNumber: block,
      txHash: tx,
      logIndex: 0,
      payload: { transactionHash: tx, blockNumber: block },
      item: block,
    };
  };

  it('counts attempts, parks after the budget, and a re-queued event is applied and resolved', async () => {
    // no backoff, so that every round may try again
    const store = dao.storeFor('seaport', CHAIN, { maxAttempts: 3, maxBackoffMs: 0 });
    const poison = event(100);
    const fine = event(101);
    let poisonous = true;
    const apply = async (e: PollerEvent<number>) => {
      if (e.key === poison.key && poisonous) throw new Error('handler failed at https://rpc.example/key123');
    };

    const rounds = [];
    for (let i = 0; i < 3; i++) {
      rounds.push(
        await applyRound([poison, fine], apply, store, { concurrency: 2, logger: silent, label: 'dbtest' }),
      );
    }
    expect(rounds.map((r) => r.blocked)).toEqual([[100], [100], []]);
    expect(rounds[2].parked.map((e) => e.key)).toEqual([poison.key]);

    const parked = await dao.list({ status: 'parked' });
    const row = parked.find((r) => r.eventKey === poison.key);
    expect(row).toMatchObject({ attempts: 3, status: 'parked', blockNumber: 100, txHash: poison.txHash });
    expect(row.parkedAt).not.toBeNull();
    expect(row.payload).toEqual(poison.payload);

    // a parked event is skipped: the next round neither tries it nor is held up
    const after = await applyRound([poison, fine], apply, store, { concurrency: 2, logger: silent, label: 'dbtest' });
    expect(after.blocked).toEqual([]);
    expect(after.applied.map((e) => e.key)).toEqual([fine.key]);

    // nothing behind the progress is re-queued until an operator asks for it
    expect(await dao.requeued('seaport', CHAIN, 1000)).toEqual([]);
    await sequelize.query(
      `UPDATE poller_dead_letter SET status = 'retrying', attempts = 0, next_attempt_at = now() WHERE id = :id`,
      { replacements: { id: row.id } },
    );
    const requeued = await dao.requeued('seaport', CHAIN, 1000);
    expect(requeued.map((r) => r.eventKey)).toEqual([poison.key]);

    poisonous = false;
    const retried = await applyRound(
      requeued.map((r) => ({ ...poison, payload: r.payload })),
      apply,
      store,
      { concurrency: 1, logger: silent, label: 'dbtest' },
    );
    expect(retried.applied.map((e) => e.key)).toEqual([poison.key]);
    const [resolved] = (await dao.list({ status: 'resolved', limit: 500 })).filter(
      (r) => r.eventKey === poison.key,
    );
    expect(resolved.resolvedAt).not.toBeNull();
    expect(await dao.requeued('seaport', CHAIN, 1000)).toEqual([]);
  });

  // R13: an RPC outage longer than the attempt budget parks nothing
  it('a failure of the RPC endpoint is retried without counting and never parks', async () => {
    const store = dao.storeFor('seaport', CHAIN, { maxAttempts: 2, maxBackoffMs: 0 });
    const healthy = event(300);
    let rpcDown = true;
    const apply = async () => {
      if (rpcDown) {
        // as OrderStateService.call throws it (S17: classified at the RPC boundary)
        throw Object.assign(new Error('chain read getOrderStatus failed'), {
          cause: fromRpc(Object.assign(new Error('missing response'), { code: 'SERVER_ERROR' }), 'eth_call'),
        });
      }
    };
    const errors: string[] = [];
    const logger = { error: (m: string) => errors.push(m), warn: () => undefined };
    for (let i = 0; i < 5; i++) {
      const round = await applyRound([healthy], apply, store, {
        concurrency: 1,
        logger,
        label: 'dbtest',
        stallAfter: 4,
      });
      expect(round.parked).toEqual([]);
      expect(round.blocked).toEqual([300]);
      // S17: from the 4th transient failure on it is reported as stalled
      expect(round.stalled.map((e) => e.key)).toEqual(i >= 3 ? [healthy.key] : []);
    }
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/STALLED/);
    const [row] = (await dao.list({ status: 'retrying', limit: 500 })).filter((r) => r.eventKey === healthy.key);
    expect(row).toMatchObject({ attempts: 0, transientFailures: 5, status: 'retrying' });
    // the operator view flags it (EVENT_POLLER_STALL_ALERT_AFTER, default 30)
    expect(row.stalled).toBe(false);
    process.env.EVENT_POLLER_STALL_ALERT_AFTER = '5';
    try {
      const [flagged] = (await dao.list({ status: 'retrying', limit: 500 })).filter(
        (r) => r.eventKey === healthy.key,
      );
      expect(flagged.stalled).toBe(true);
    } finally {
      delete process.env.EVENT_POLLER_STALL_ALERT_AFTER;
    }

    rpcDown = false;
    const after = await applyRound([healthy], apply, store, { concurrency: 1, logger: silent, label: 'dbtest' });
    expect(after.applied.map((e) => e.key)).toEqual([healthy.key]);
    expect(after.blocked).toEqual([]);
  });

  it('waits out the backoff before the next attempt', async () => {
    const store = dao.storeFor('nft-transfer', CHAIN, { maxAttempts: 5, maxBackoffMs: 60_000 });
    const failing = event(200);
    let calls = 0;
    const apply = async () => {
      calls++;
      throw new Error('rpc down');
    };
    const first = await applyRound([failing], apply, store, { concurrency: 1, logger: silent, label: 'dbtest' });
    const second = await applyRound([failing], apply, store, { concurrency: 1, logger: silent, label: 'dbtest' });
    expect(first.blocked).toEqual([200]);
    expect(second.blocked).toEqual([200]); // still blocking, but not tried
    expect(calls).toBe(1);
    const [row] = (await dao.list({ status: 'retrying' })).filter((r) => r.eventKey === failing.key);
    expect(row.attempts).toBe(1);
    expect(new Date(row.nextAttemptAt).getTime()).toBeGreaterThan(Date.now());
  });

  // Review 6 X16 limitation (review 7 open item): `requeued()` returned the
  // 50 lowest-block due rows on every call. Rows a caller leaves due (the
  // order-revalidate retry skips the rows of a contract whose circuit
  // breaker is open, and touches at most REVAL_RETRY_MAX_ROWS) filled that
  // window for ever: a due row at block 51 or above was never offered.
  // Now the selection rotates over every due row (in block order, wrapping
  // round), each call continuing after the last row the previous call
  // returned; one batch is still in block order.
  it('offers every due row within a full rotation, even when the caller leaves the lowest ones due', async () => {
    const CHAIN2 = CHAIN + 1;
    await sequelize.query('DELETE FROM poller_dead_letter WHERE chain_id = :c', { replacements: { c: CHAIN2 } });
    const rotating = new PollerDeadLetterDao(sequelize);
    try {
      // 60 due rows, blocks 1..60, inserted in reverse block order
      for (let block = 60; block >= 1; block--) {
        await sequelize.query(
          `INSERT INTO poller_dead_letter (poller, chain_id, event_key, block_number, payload, status, next_attempt_at)
           VALUES ('order-revalidate', :c, :key, :block, '{}'::jsonb, 'retrying', now() - interval '1 minute')`,
          { replacements: { c: CHAIN2, key: `k-${block}`, block } },
        );
      }
      const first = await rotating.requeued('order-revalidate', CHAIN2, Number.MAX_SAFE_INTEGER);
      const second = await rotating.requeued('order-revalidate', CHAIN2, Number.MAX_SAFE_INTEGER);
      const third = await rotating.requeued('order-revalidate', CHAIN2, Number.MAX_SAFE_INTEGER);
      const blocks = (rows: { blockNumber: number }[]) => rows.map((r) => r.blockNumber);
      // a batch is never larger than before, and is in block order
      for (const batch of [first, second, third]) {
        expect(batch.length).toBeLessThanOrEqual(50);
        expect(blocks(batch)).toEqual([...blocks(batch)].sort((a, b) => a - b));
      }
      expect(blocks(first)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
      // nobody consumed a row: the second call still offers 51..60 (as found: 1..50 again)
      const seen = new Set([...blocks(first), ...blocks(second)]);
      expect(seen.size).toBe(60);
      // 51..60, then round to 1..40 (returned in block order)
      expect(blocks(second)).toEqual([
        ...Array.from({ length: 40 }, (_, i) => i + 1),
        ...Array.from({ length: 10 }, (_, i) => i + 51),
      ]);
      // the rotation continues where it stopped: 41..60, then 1..30
      expect(new Set([...blocks(second), ...blocks(third)]).size).toBe(60);
      // what is not due (backoff, another chain, above upToBlock) is never offered
      await sequelize.query(
        `UPDATE poller_dead_letter SET next_attempt_at = now() + interval '1 hour' WHERE chain_id = :c AND block_number > 5`,
        { replacements: { c: CHAIN2 } },
      );
      expect(blocks(await rotating.requeued('order-revalidate', CHAIN2, Number.MAX_SAFE_INTEGER))).toEqual([1, 2, 3, 4, 5]);
      expect(blocks(await rotating.requeued('order-revalidate', CHAIN2, 3))).toEqual([1, 2, 3]);
      expect(await rotating.requeued('seaport', CHAIN2, Number.MAX_SAFE_INTEGER)).toEqual([]);
    } finally {
      await sequelize.query('DELETE FROM poller_dead_letter WHERE chain_id = :c', { replacements: { c: CHAIN2 } });
    }
  });
});
