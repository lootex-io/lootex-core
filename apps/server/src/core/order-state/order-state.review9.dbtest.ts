import { randomUUID } from 'crypto';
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
import { withSideFailureSink } from '@/common/utils/side-failures';
import { processJobLocks, runExclusive } from '@/common/utils/run-exclusive';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing, sleep } from '@/test-support/db';
import { ChainFacts, OrderState } from './order-state';
import { OrderStateService, REVALIDATE_DEAD_LETTER } from './order-state.service';
import { DecisionReadAt, atBlock, namedBlock } from './read-at';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

/**
 * Review 9 against Postgres:
 *  S1 (i)   inside a bounded poller round, one event re-derives at most the
 *           budget of listings; the rest is deferred to the retry path
 *           (poller_dead_letter 'order-revalidate', retrying, no attempt),
 *           and the retry path re-derives every deferred one;
 *  S1 (ii)  the per (maker, asset, side) count of POST orders' cap;
 *  S1 (iii) a run the watchdog abandoned stops inside the re-derivation
 *           loop (as found it re-derived every listing, writing nothing);
 *  R1       an order stored `unfunded` gets its LIST / OFFER activity row on
 *           its first transition to `active` (once; idempotent).
 */
describe('review 9: bounded side work, per-asset cap count, abandoned runs stop, activity on first active (Postgres)', () => {
  let sequelize: Sequelize;
  let orderState: OrderStateService;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];
  const derived: string[] = [];
  let derivationMs = 0;

  const facts = (readBlock: number): ChainFacts => ({
    status: { isValidated: false, isCancelled: false, totalFilled: '0', totalSize: '0' },
    counter: '0',
    now: Math.floor(Date.now() / 1000),
    offerItems: [{ itemType: 2, startAmount: '1', ownsToken: true, approved: true }],
    readBlock,
  });
  const maker = `0x${'9'.repeat(39)}1`;
  const listings = async (n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const order = await insertListing(asset);
      created.push(order.id);
      ids.push(order.id);
    }
    // a counter read recorded at creation: a derivation that finds nothing
    // changed writes NOTHING (the as-found path of S1 (iii))
    await sequelize.query(
      `UPDATE seaport_order SET offerer = convert_to(:maker, 'UTF8'), counter_read_block = 1, counter_read_block_time = 1
        WHERE id IN (:ids)`,
      {
        replacements: { maker, ids },
      },
    );
    return ids;
  };
  const deadLetters = async (ids: string[]) =>
    (await sequelize.query(
      `SELECT event_key AS id, status, attempts, transient_failures AS "transientFailures", last_error AS "lastError"
         FROM poller_dead_letter WHERE poller = :poller AND event_key IN (:ids) ORDER BY event_key`,
      { replacements: { poller: REVALIDATE_DEAD_LETTER, ids }, type: QueryTypes.SELECT },
    )) as { id: string; status: string; attempts: number; transientFailures: number; lastError: string }[];
  const sink = {
    sink: async () => undefined,
    defer: (ids: string[], context: { blockNumber: number }) => orderState.deferRevalidations(ids, context),
  };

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
    orderState = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      assetExtraDao,
      new SeaportOrderHistoryDao(SeaportOrderHistory),
      { delCache: async () => true, setIfAbsent: async () => true, getCache: async () => ({ price: '2000' }) } as any,
      new PollerDeadLetterDao(sequelize),
    );
    (orderState as any).logger = { log: () => undefined, warn: () => undefined, error: () => undefined };
    orderState.observedBlock = async () => 0;
    orderState.openReadSession = (async (_chainId: number, at: DecisionReadAt, floor?: number | null) => ({
      block: Math.max(namedBlock(at), Number(floor ?? 0), 1_000),
      blockTimestamp: async () => Math.floor(Date.now() / 1000),
    })) as any;
    orderState.readChainIn = (async (order: SeaportOrder, session: { block: number }) => {
      derived.push(order.id);
      if (derivationMs > 0) await sleep(derivationMs);
      return facts(session.block);
    }) as any;
    asset = await findUnusedAsset(sequelize);
  });

  afterEach(async () => {
    const ids = created.splice(0);
    if (ids.length > 0) {
      await sequelize.query(`DELETE FROM poller_dead_letter WHERE poller = :poller AND event_key IN (:ids)`, {
        replacements: { poller: REVALIDATE_DEAD_LETTER, ids },
      });
    }
    await deleteOrders(sequelize, ids);
    derived.splice(0);
    derivationMs = 0;
  });

  afterAll(() => sequelize.close());

  it('S1 (i): one event re-derives at most its budget; the rest is deferred (no attempt) and re-derived by the retry path', async () => {
    const ids = await listings(8);
    const result = await withSideFailureSink(
      sink.sink,
      () => orderState.revalidateListingsOfAsset(asset.assetId, undefined, undefined, atBlock(1_000, 'test fill')),
      { defer: sink.defer, budget: { maxPerEvent: 3, eventBudgetMs: 60_000, roundBudgetMs: 60_000 } },
    );
    expect(result.failed).toEqual([]);
    expect(derived.length).toBe(3);
    const rows = await deadLetters(ids);
    expect(rows.length).toBe(5);
    for (const row of rows) {
      expect([row.status, row.attempts, row.transientFailures]).toEqual(['retrying', 0, 0]);
      expect(row.lastError).toMatch(/^\[deferred\]/);
    }
    // the retry path (after the range, 10 rows a round) re-derives them
    derived.splice(0);
    expect(await orderState.retryFailedRevalidations(asset.chainId, { orderIds: ids })).toBe(5);
    expect(derived.length).toBe(5);
    expect((await deadLetters(ids)).map((row) => row.status)).toEqual(Array(5).fill('resolved'));
  });

  it('S1 (i): the time budget of the round counts across events', async () => {
    const ids = await listings(4);
    derivationMs = 60;
    await withSideFailureSink(
      sink.sink,
      async () => {
        await orderState.revalidateListingsOfAsset(asset.assetId, undefined, undefined, atBlock(1_000, 'event 1'));
        await orderState.revalidateListingsOfAsset(asset.assetId, undefined, undefined, atBlock(1_000, 'event 2'));
      },
      { defer: sink.defer, budget: { maxPerEvent: 100, eventBudgetMs: 60_000, roundBudgetMs: 100 } },
    );
    // the first event spends the round's 100 ms after two orders; the second defers all
    expect(derived.length).toBeLessThanOrEqual(3);
    expect((await deadLetters(ids)).length).toBe(4);
  });

  it('S1 (i): outside a bounded round (an API request, a read path) nothing is deferred', async () => {
    const ids = await listings(4);
    await orderState.revalidateListingsOfAsset(asset.assetId, undefined, undefined, atBlock(1_000, 'PUT orders/sync'));
    expect(derived.length).toBe(4);
    expect(await deadLetters(ids)).toEqual([]);
  });

  it('S1 (iii): a run the watchdog abandoned stops inside the re-derivation loop', async () => {
    await listings(8);
    derivationMs = 100;
    const logger = { error: () => undefined, warn: () => undefined, debug: () => undefined, log: () => undefined };
    let ended: unknown = 'running';
    await runExclusive(
      processJobLocks(),
      `review9-zombie-${randomUUID()}`,
      30,
      () =>
        orderState
          .revalidateListingsOfAsset(asset.assetId, undefined, undefined, atBlock(1_000, 'abandoned'))
          .then(() => (ended = 'finished'), (error) => (ended = error?.constructor?.name)),
      logger as any,
      { maxRunMs: 250 },
    );
    // the watchdog let go after 250 ms; the body keeps running until its next check
    await sleep(1_200);
    expect(ended).toBe('JobLockLostError');
    expect(derived.length).toBeLessThan(8);
  });

  it('S1 (ii): open orders of one maker, token and side are counted for the creation cap', async () => {
    await listings(3);
    const group = { maker, token: asset.contractAddress, identifier: `${asset.tokenId}` };
    expect(await orderState.countOpenOrdersOfMakerAsset({ ...group, category: 'listing' })).toBe(3);
    expect(await orderState.countOpenOrdersOfMakerAsset({ ...group, category: 'offer' })).toBe(0);
    expect(await orderState.countOpenOrdersOfMakerAsset({ ...group, category: 'listing', maker: `0x${'8'.repeat(40)}` })).toBe(0);
    await sequelize.query(`UPDATE seaport_order SET updated_at = now() WHERE id = :id`, { replacements: { id: created[0] } });
    await orderState.transition([created[0]], OrderState.CANCELLED);
    expect(await orderState.countOpenOrdersOfMakerAsset({ ...group, category: 'listing' })).toBe(2);
  });

  const historyOf = async (id: string) =>
    (await sequelize.query(
      `SELECT h.category::text AS category, h.token_id AS "tokenId", h.amount, h.currency_symbol AS symbol,
              h.price, h.usd_price AS "usdPrice", lootex_bytea_text(h.from_address) AS "from"
         FROM seaport_order_history h JOIN seaport_order so ON so.hash = h.hash AND so.chain_id = h.chain_id
        WHERE so.id = :id ORDER BY h.created_at`,
      { replacements: { id }, type: QueryTypes.SELECT },
    )) as { category: string; tokenId: string; amount: string; symbol: string; price: number; usdPrice: number; from: string }[];

  it('R1: an order stored unfunded gets its LIST row on its first transition to active, once', async () => {
    const [id] = await listings(1);
    const [eth] = (await sequelize.query(
      `SELECT c.id FROM currency c JOIN blockchain b ON b.id = c.blockchain_id
        WHERE b.chain_id = :chainId AND lootex_bytea_text(c.address) = '0x0000000000000000000000000000000000000000' LIMIT 1`,
      { replacements: { chainId: asset.chainId }, type: QueryTypes.SELECT },
    )) as { id: string }[];
    await SeaportOrderAsset.create({
      id: randomUUID(),
      seaportOrderId: id,
      side: 1,
      itemType: 0,
      itemIndex: 0,
      currencyId: eth?.id ?? null,
      token: '0x0000000000000000000000000000000000000000',
      identifierOrCriteria: '0',
      startAmount: '1000',
      endAmount: '1000',
      availableAmount: '1000',
      recipient: maker,
    });
    // stored unfunded (POST orders writes no activity row for it: Z6)
    await orderState.transition([id], OrderState.UNFUNDED);
    expect(await historyOf(id)).toEqual([]);
    await orderState.transition([id], OrderState.ACTIVE);
    const rows = await historyOf(id);
    expect(rows.map((row) => [row.category, row.tokenId, row.amount, row.from])).toEqual([
      ['list', `${asset.tokenId}`, '1', maker],
    ]);
    // unfunded again and active again: still one row
    await orderState.transition([id], OrderState.UNFUNDED);
    await orderState.transition([id], OrderState.ACTIVE);
    expect((await historyOf(id)).length).toBe(1);
  });

  it('R1: an order stored active (its row written at creation) gets no second row', async () => {
    const [id] = await listings(1);
    await sequelize.query(
      `INSERT INTO seaport_order_history (id, contract_address, token_id, amount, chain_id, category, start_time, price, from_address, hash)
       SELECT gen_random_uuid(), convert_to(:token, 'UTF8'), :tokenId, '1', so.chain_id, 'list', now(), 1, so.offerer, so.hash
         FROM seaport_order so WHERE so.id = :id`,
      { replacements: { id, token: asset.contractAddress, tokenId: `${asset.tokenId}` } },
    );
    await orderState.transition([id], OrderState.UNFUNDED);
    await orderState.transition([id], OrderState.ACTIVE);
    expect((await historyOf(id)).length).toBe(1);
  });
});
