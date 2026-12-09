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
import { OFFERABLE_SO_SQL } from '@/core/dao/offerable-order';
import { TransientError, isTransientError } from '@/common/utils/poller-retry';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import { ChainFacts, COUNTER_SETTLE_SECONDS, OrderState } from './order-state';
import { OrderStateService, REVALIDATE_DEAD_LETTER } from './order-state.service';
import { DecisionReadAt, atBlock, atObserved, namedBlock } from './read-at';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

/**
 * Review 6 against Postgres:
 *  X2   POST orders records the block of its creation-time reads
 *       (chain_read_block); a re-derivation reads at or past it and records
 *       the block its write was read at (never lowered); a node behind it
 *       decides nothing.
 *  X17  the counter-ahead settle rule counts chain time from the block of the
 *       creation-time counter read (counter_read_block_time), not created_at.
 *  X18  an order whose side re-derivation is parked is not offerable while
 *       parked, and offerable again once resolved.
 *  0043 an open order quarantined for an address that is not an address is
 *       invalidated at start (product default; statechart T13c).
 */
describe('review 6: pinned reads, chain-time settle, parked = hidden, junk-address quarantine (Postgres)', () => {
  let sequelize: Sequelize;
  let orderState: OrderStateService;
  let deadLetters: PollerDeadLetterDao;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];
  // the chain as the test says it is
  let nodeHead = 1_000;
  const chainCounter = new Map<string, string>();
  const ownedBy = new Map<string, boolean>();
  let headTimestamp = 0;
  const required: number[] = [];

  const facts = (id: string, readBlock: number): ChainFacts => ({
    status: { isValidated: false, isCancelled: false, totalFilled: '0', totalSize: '0' },
    counter: chainCounter.get(id) ?? '0',
    now: Math.floor(Date.now() / 1000),
    offerItems: [{ itemType: 2, startAmount: '1', ownsToken: ownedBy.get(id) ?? true, approved: true }],
    readBlock,
  });
  const listing = async (set = `updated_at = now()`) => {
    const order = await insertListing(asset);
    created.push(order.id);
    await sequelize.query(`UPDATE seaport_order SET ${set} WHERE id = :id`, {
      replacements: { id: order.id },
    });
    return order;
  };
  const row = async (id: string) =>
    (
      (await sequelize.query(
        `SELECT status, chain_read_block::int AS "chainReadBlock",
                (SELECT count(*)::int FROM seaport_order so WHERE so.id = :id AND ${OFFERABLE_SO_SQL}) AS offerable
           FROM seaport_order WHERE id = :id`,
        { replacements: { id }, type: QueryTypes.SELECT },
      )) as { status: string; chainReadBlock: number | null; offerable: number }[]
    )[0];
  const quarantine = async (id: string, set: string) =>
    sequelize.transaction(async (transaction) => {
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
    // the stack's pollers have their own progress; the test's chain is its own
    orderState.observedBlock = async () => 0;
    // the node: answers at its head if it has reached the required block
    // (review 7 Y4: the derivation's read session - its block is the
    // required one, its reads are the test's chain at that block)
    orderState.openReadSession = (async (_chainId: number, at: DecisionReadAt, floor?: number | null) => {
      const need = Math.max(namedBlock(at), Number(floor ?? 0));
      required.push(need);
      if (nodeHead < need) {
        throw Object.assign(new Error(`RPC node is behind: at ${nodeHead}, need ${need}`), {
          cause: new TransientError('behind'),
        });
      }
      return { block: need, blockTimestamp: async () => headTimestamp };
    }) as any;
    orderState.readChainIn = (async (order: SeaportOrder, session: { block: number }) =>
      facts(order.id, session.block)) as any;
    orderState.getCounterAt = async (_offerer: string, _chainId: number, _ex: string, at: DecisionReadAt) => {
      const [{ id }] = (await sequelize.query(
        `SELECT id FROM seaport_order WHERE id IN (:created) ORDER BY created_at DESC LIMIT 1`,
        { replacements: { created }, type: QueryTypes.SELECT },
      )) as { id: string }[];
      return { counter: chainCounter.get(id) ?? '0', block: Math.max(nodeHead, namedBlock(at)), blockTimestamp: headTimestamp };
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
    ownedBy.clear();
    required.splice(0);
    nodeHead = 1_000;
  });

  afterAll(() => sequelize.close());

  it('X2: the re-derivation reads at or past the creation-time reads; a node behind them decides nothing', async () => {
    const order = await listing();
    await sequelize.transaction((t) =>
      orderState.recordCreationReads(order.id, { chainReadBlock: 1_200, counterReadBlock: 1_200, counterReadBlockTime: 5_000 }, t),
    );
    // the buyer's listing: a node at 1 000 says "not the owner yet"
    ownedBy.set(order.id, false);
    nodeHead = 1_000;
    const lagging = await orderState
      .revalidate(order.id, atObserved('after POST orders'))
      .then(() => null, (error) => error);
    expect(isTransientError(lagging)).toBe(true);
    expect(required).toEqual([1_200]);
    expect((await row(order.id)).status).toBe('active');

    // a node at the block: decides, and records the block its read was at
    nodeHead = 1_300;
    ownedBy.set(order.id, true);
    chainCounter.set(order.id, '0');
    // unchanged: nothing written, the read block stays
    expect(await orderState.revalidate(order.id, atBlock(1_250, 'transfer'))).toBe(OrderState.ACTIVE);
    expect((await row(order.id)).chainReadBlock).toBe(1_200);
    // a transfer at 1 250 away from the maker: invalidated, read block 1 250
    ownedBy.set(order.id, false);
    expect(await orderState.revalidate(order.id, atBlock(1_250, 'transfer'))).toBe(OrderState.INVALIDATED);
    expect((await row(order.id)).chainReadBlock).toBe(1_250);
  });

  it('X17: settled is counted in chain time from the creation-time counter read, not from created_at', async () => {
    // created_at long ago (an API host clock far behind), but the counter
    // was read and found current at a block of timestamp 10 000
    const order = await listing(`counter = '5', created_at = now() - interval '1 day'`);
    await sequelize.transaction((t) =>
      orderState.recordCreationReads(order.id, { chainReadBlock: 900, counterReadBlock: 900, counterReadBlockTime: 10_000 }, t),
    );
    chainCounter.set(order.id, '3'); // a node behind the maker's increment
    headTimestamp = 10_000 + COUNTER_SETTLE_SECONDS - 1; // a block not 120 s of chain time later
    const early = await orderState
      .revalidate(order.id, atObserved('GET orders/sync'))
      .then(() => null, (error) => error);
    expect(isTransientError(early)).toBe(true);
    expect((await row(order.id)).status).toBe('active');
    // 120 s of chain time later still lower: the order carries a counter Seaport never had
    headTimestamp = 10_000 + COUNTER_SETTLE_SECONDS;
    expect(await orderState.revalidate(order.id, atObserved('GET orders/sync'))).toBe(OrderState.INVALIDATED);
  });

  it('X18: an order whose side re-derivation is parked is not offerable while parked, offerable again once resolved', async () => {
    const order = await listing();
    expect((await row(order.id)).offerable).toBe(1);
    // a deterministic failure, recorded until the attempt limit parks it
    for (let i = 0; i < 20; i++) {
      await orderState.recordRevalidationFailure(order.id, new Error('row can not be written'), { blockNumber: 7 });
      const [{ status }] = (await sequelize.query(
        `SELECT status FROM poller_dead_letter WHERE poller = :poller AND event_key = :id`,
        { replacements: { poller: REVALIDATE_DEAD_LETTER, id: order.id }, type: QueryTypes.SELECT },
      )) as { status: string }[];
      if (status === 'parked') break;
    }
    expect((await row(order.id)).status).toBe('active');
    expect((await row(order.id)).offerable).toBe(0);
    // an operator re-queues it and the retry succeeds: resolved, offered again
    await sequelize.query(
      `UPDATE poller_dead_letter SET status = 'retrying', attempts = 0, next_attempt_at = now()
        WHERE poller = :poller AND event_key = :id`,
      { replacements: { poller: REVALIDATE_DEAD_LETTER, id: order.id } },
    );
    nodeHead = 1_000;
    expect(await orderState.retryFailedRevalidations(asset.chainId, { orderIds: [order.id] })).toBe(1);
    expect(required).toEqual([7]); // at the block stored with the row
    expect((await row(order.id)).offerable).toBe(1);
  });

  it('0043: an open order quarantined for an address that is not an address is invalidated at start, once', async () => {
    const junkExchange = await listing();
    await quarantine(junkExchange.id, `exchange_address = convert_to('not-an-address', 'utf8')`);
    const otherReason = await listing();
    await quarantine(otherReason.id, `updated_at = now()`);

    const ids = { orderIds: [junkExchange.id, otherReason.id] };
    expect(await orderState.invalidateQuarantinedOrders(ids)).toEqual([junkExchange.id]);
    expect((await row(junkExchange.id)).status).toBe('invalidated');
    expect((await row(otherReason.id)).status).toBe('active');
    expect(await orderState.invalidateQuarantinedOrders(ids)).toEqual([]);
  });
});
