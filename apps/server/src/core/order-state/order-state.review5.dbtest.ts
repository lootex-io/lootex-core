import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import {
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  Blockchain,
  Collection,
  SeaportOrder,
  SeaportOrderAsset,
  SeaportOrderHistory,
} from '@/model/entities';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { PollerDeadLetterDao } from '@/core/dao/poller-dead-letter-dao';
import { TransientError } from '@/common/utils/poller-retry';
import { withSideFailureSink } from '@/common/utils/side-failures';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import { ChainFacts, COUNTER_SETTLE_SECONDS, OrderState } from './order-state';
import { OrderStateService, REVALIDATE_DEAD_LETTER } from './order-state.service';
import { atBlock, atObserved } from './read-at';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

/**
 * Review 5 against Postgres:
 *  V1   an open listing whose stored counter is above its maker's on-chain
 *       counter is invalidated by a settled read (revalidate, the start-up
 *       check); one listing that can not be re-derived does not fail the
 *       re-derivation of the others and is recorded in poller_dead_letter
 *       (retried, then resolved).
 *  Q    an open order quarantined by migration 202612080042 (impossible
 *       counter / salt) is invalidated (statechart T13c), idempotently.
 *  V10  the shape sweep's mark never un-hides a quarantined row.
 */
describe('review 5: counter ahead, isolated re-derivation, quarantine (Postgres)', () => {
  let sequelize: Sequelize;
  let orderState: OrderStateService;
  let deadLetters: PollerDeadLetterDao;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];
  // what "the chain" answers, per order id
  const chainCounter = new Map<string, string>();
  const failing = new Set<string>();
  const now = () => Math.floor(Date.now() / 1000);

  const facts = (counter: string): ChainFacts => ({
    status: { isValidated: false, isCancelled: false, totalFilled: '0', totalSize: '0' },
    counter,
    now: now(),
    offerItems: [{ itemType: 2, startAmount: '1', ownsToken: true, approved: true }],
  });
  const listing = async (counter: string, createdSecondsAgo = 3600) => {
    const order = await insertListing(asset);
    created.push(order.id);
    await sequelize.query(
      `UPDATE seaport_order SET counter = :counter,
              created_at = now() - make_interval(secs => :ago)
        WHERE id = :id`,
      { replacements: { counter, ago: createdSecondsAgo, id: order.id } },
    );
    return order;
  };
  const row = async (id: string) =>
    (
      (await sequelize.query(
        `SELECT status, shape_failing AS "shapeFailing" FROM seaport_order WHERE id = :id`,
        { replacements: { id }, type: QueryTypes.SELECT },
      )) as { status: string; shapeFailing: boolean }[]
    )[0];
  const deadLetter = async (id: string) =>
    (
      (await sequelize.query(
        `SELECT status, attempts, transient_failures AS "transientFailures", block_number::int AS "blockNumber"
           FROM poller_dead_letter WHERE poller = :poller AND event_key = :id`,
        { replacements: { poller: REVALIDATE_DEAD_LETTER, id }, type: QueryTypes.SELECT },
      )) as { status: string; attempts: number; transientFailures: number; blockNumber: number }[]
    )[0];
  const quarantine = async (id: string, set: string) =>
    sequelize.transaction(async (transaction) => {
      // only a migration may set the flag (lootex_legacy_quarantine_guard)
      await sequelize.query(`SET LOCAL lootex.migration = 'on'`, { transaction });
      await sequelize.query(
        `UPDATE seaport_order SET legacy_quarantined = true, shape_failing = true, ${set} WHERE id = :id`,
        { replacements: { id }, transaction },
      );
    });

  beforeAll(async () => {
    sequelize = await connectTestDb();
    const assetExtraDao = new AssetExtraDao(
      Asset,
      AssetAsEthAccount,
      AssetExtra,
      Blockchain,
      Collection,
      SeaportOrder,
      SeaportOrderAsset,
      sequelize,
    );
    deadLetters = new PollerDeadLetterDao(sequelize);
    orderState = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      assetExtraDao,
      new SeaportOrderHistoryDao(SeaportOrderHistory),
      { delCache: async () => true, setIfAbsent: async () => true } as any,
      deadLetters,
    );
    (orderState as any).logger = { log: () => undefined, warn: () => undefined, error: () => undefined };
    // the chain, as the test says it is: a first (unpinned) read, then the
    // counter at a settled head
    // (review 7 Y4: one read session per derivation; its block's timestamp
    // is the settled head of the old second counter read)
    orderState.openReadSession = (async () => ({ block: 1, blockTimestamp: async () => now() })) as any;
    orderState.readChainIn = (async (order: SeaportOrder) => {
      if (failing.has(order.id)) throw new TransientError(`chain read of ${order.id} fails`);
      return facts(chainCounter.get(order.id) ?? '0');
    }) as any;
    // review 6: the counter read at a node's head names its block (getCounterAt)
    orderState.getCounterAt = async (offerer: string) => {
      const [{ id }] = (await sequelize.query(
        `SELECT id FROM seaport_order WHERE offerer = convert_to(:offerer, 'utf8') LIMIT 1`,
        { replacements: { offerer }, type: QueryTypes.SELECT },
      )) as { id: string }[];
      return { counter: chainCounter.get(id) ?? '0', block: 1, blockTimestamp: now() };
    };
    asset = await findUnusedAsset(sequelize);
  });

  afterEach(async () => {
    const ids = created.splice(0);
    if (ids.length > 0) {
      await sequelize.query(
        `DELETE FROM poller_dead_letter WHERE poller = :poller AND event_key IN (:ids)`,
        { replacements: { poller: REVALIDATE_DEAD_LETTER, ids } },
      );
    }
    await deleteOrders(sequelize, ids);
    chainCounter.clear();
    failing.clear();
  });

  afterAll(() => sequelize.close());

  it('V1: a listing with counter 5, the maker at 3 on chain (settled): invalidated, not a transient error for ever', async () => {
    const order = await listing('5');
    chainCounter.set(order.id, '3');
    expect(await orderState.revalidate(order.id, atObserved('test'))).toBe(OrderState.INVALIDATED);
    expect((await row(order.id)).status).toBe('invalidated');
  });

  it('V1: a listing younger than the settle margin with a lower chain counter is left open (decision 37)', async () => {
    const order = await listing('5', Math.floor(COUNTER_SETTLE_SECONDS / 4));
    chainCounter.set(order.id, '3');
    await expect(orderState.revalidate(order.id, atObserved('test'))).rejects.toBeInstanceOf(TransientError);
    expect((await row(order.id)).status).toBe('active');
  });

  it('V1: the transfer re-derivation of a token: one failing listing is recorded, the others re-derived, nothing thrown', async () => {
    const ahead = await listing('5');
    chainCounter.set(ahead.id, '3');
    const broken = await listing('0');
    failing.add(broken.id);
    const fine = await listing('0');
    chainCounter.set(fine.id, '1'); // the maker incremented: cancelled

    // inside a poller round (the pollers register this sink)
    const result = await withSideFailureSink(
      (id, error, context) => orderState.recordRevalidationFailure(id, error, context),
      () => orderState.revalidateListingsOfAsset(asset.assetId, undefined, undefined, atBlock(4242, 'test')),
    );

    expect(result.failed.map((f) => f.id)).toEqual([broken.id]);
    expect((await row(ahead.id)).status).toBe('invalidated');
    expect((await row(fine.id)).status).toBe('cancelled');
    expect((await row(broken.id)).status).toBe('active');
    const recorded = await deadLetter(broken.id);
    expect(recorded).toMatchObject({ status: 'retrying', attempts: 0, transientFailures: 1, blockNumber: 4242 });

    // the Seaport poller retries it once it is due; the chain answers now
    failing.delete(broken.id);
    await sequelize.query(
      `UPDATE poller_dead_letter SET next_attempt_at = now() WHERE poller = :poller AND event_key = :id`,
      { replacements: { poller: REVALIDATE_DEAD_LETTER, id: broken.id } },
    );
    expect(
      await orderState.retryFailedRevalidations(asset.chainId, { orderIds: [broken.id] }),
    ).toBe(1);
    expect((await deadLetter(broken.id)).status).toBe('resolved');
  });

  it('V1: the start-up check invalidates open orders whose counter is above their maker\'s (settled), keeps the rest', async () => {
    const ahead = await listing('7');
    chainCounter.set(ahead.id, '2');
    const current = await listing('2');
    chainCounter.set(current.id, '2');
    const young = await listing('9', 5);
    chainCounter.set(young.id, '2');

    const result = await orderState.invalidateCounterAhead(asset.chainId, {
      orderIds: [ahead.id, current.id, young.id],
      maxShare: 1,
    });

    expect(result.aborted).toBeUndefined();
    // and the share guard: 1 of 3 is more than a 5 % share -> nothing changed
    // (checked on fresh rows below)
    expect(result.invalidated).toContain(ahead.id);
    expect(result.invalidated).not.toContain(current.id);
    expect(result.invalidated).not.toContain(young.id);
    expect((await row(ahead.id)).status).toBe('invalidated');
    expect((await row(current.id)).status).toBe('active');
    expect((await row(young.id)).status).toBe('active');
  });

  it('quarantined for an impossible counter or salt (202612080042): invalidated through the statechart, once', async () => {
    const badCounter = await listing('0');
    await quarantine(badCounter.id, `counter = '1.5'`);
    const badSalt = await listing('0');
    await quarantine(badSalt.id, `salt = convert_to('0x' || repeat('f', 70), 'utf8')`);
    const otherReason = await listing('0');
    await quarantine(otherReason.id, `updated_at = now()`); // e.g. a junk address (0043)

    const ids = { orderIds: [badCounter.id, badSalt.id, otherReason.id] };
    const first = await orderState.invalidateQuarantinedOrders(ids);
    expect(first).toEqual(expect.arrayContaining([badCounter.id, badSalt.id]));
    expect(first).not.toContain(otherReason.id);
    expect((await row(badCounter.id)).status).toBe('invalidated');
    expect((await row(badSalt.id)).status).toBe('invalidated');
    expect((await row(otherReason.id)).status).toBe('active');
    // idempotent: only open rows are looked at
    expect(await orderState.invalidateQuarantinedOrders(ids)).toEqual([]);
  });

  it('V10: the shape sweep never un-hides a quarantined row (it passes the shape check)', async () => {
    const order = await listing('0');
    await quarantine(order.id, `updated_at = now()`);
    const other = await listing('0');
    await sequelize.query(`UPDATE seaport_order SET shape_failing = true WHERE id = :id`, {
      replacements: { id: other.id },
    });

    // both pass the check now: the ordinary one is shown again, the
    // quarantined one stays hidden
    const changed = await orderState.markShapeFailing([order.id, other.id], []);
    expect(changed).toEqual([other.id]);
    expect((await row(order.id)).shapeFailing).toBe(true);
    expect((await row(other.id)).shapeFailing).toBe(false);
  });
});
