import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ethers } from 'ethers';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import {
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  Blockchain,
  Collection,
  Currency,
  SeaportOrder,
  SeaportOrderAsset,
  SeaportOrderHistory,
} from '@/model/entities';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { OrderStateService } from '@/core/order-state/order-state.service';
import { OrderState } from '@/core/order-state/order-state';
import { connectTestDb, deleteOrders } from '@/test-support/db';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { EIP_712_ORDER_TYPE } from '@/api/v3/order/constants';
import { OrderShapeSweepService } from './order-shape-sweep.service';
import { SignedOrderRepair } from './signed-order-repair';
import { OFFERABLE_TABLE_SQL } from '@/core/dao/offerable-order';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, jest: any;

// Review 6, X7: the start-up repair of the signed item order and the hash
// invariant check, against Postgres (signed-order-repair.ts).

// The well-known first anvil / hardhat development key (public test key).
const wallet = new ethers.Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const ZERO32 = `0x${'0'.repeat(64)}`;
const NATIVE = `0x${'0'.repeat(40)}`;
const FEE_B = '0xBb00000000000000000000000000000000000001'; // EIP-55: '0xBb..' < '0xaa..' as strings
const FEE_A = '0xaa00000000000000000000000000000000000000';
const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;

describe('signed item order repair and hash check against Postgres (review 6, X7)', () => {
  let sequelize: Sequelize;
  let sweep: OrderShapeSweepService;
  const created: string[] = [];

  const status = async (id: string) =>
    (
      (await sequelize.query(`SELECT status FROM seaport_order WHERE id = :id`, {
        replacements: { id },
        type: QueryTypes.SELECT,
      })) as { status: string }[]
    )[0].status;

  const itemIndexes = async (id: string) =>
    (
      (await sequelize.query(
        `SELECT lootex_bytea_text(recipient) AS recipient, item_index FROM seaport_order_asset
          WHERE seaport_order_id = :id AND side = 1 ORDER BY item_index NULLS LAST`,
        { replacements: { id }, type: QueryTypes.SELECT },
      )) as { recipient: string; item_index: number | null }[]
    ).map((r) => `${r.item_index}:${r.recipient}`);

  /**
   * A listing signed by the test key (consideration in the client's
   * sortConsiderations order, recipients as EIP-55 strings), stored the way
   * HEAD stored it and 202612080043 left it: addresses lowercase, no
   * item_index, items written in `readOrder`. `hash`: the stored hash
   * (default: the genuine one).
   */
  const legacyListing = async (
    opts: {
      hash?: string;
      status?: string;
      indexed?: boolean;
      /** review 8 Z9: the NFT is an asset of the database (its asset_extra pointers) */
      nft?: { assetId: string; contractAddress: string; tokenId: string };
    } = {},
  ) => {
    const now = Math.floor(Date.now() / 1000);
    const parameters = {
      offerer: wallet.address,
      zone: NATIVE,
      offer: [
        {
          itemType: 2,
          token: opts.nft?.contractAddress ?? hex(20),
          identifierOrCriteria: opts.nft?.tokenId ?? '7',
          startAmount: '1',
          endAmount: '1',
        },
      ],
      consideration: [
        { itemType: 0, token: NATIVE, identifierOrCriteria: '0', startAmount: '950', endAmount: '950', recipient: wallet.address },
        { itemType: 0, token: NATIVE, identifierOrCriteria: '0', startAmount: '25', endAmount: '25', recipient: FEE_B },
        { itemType: 0, token: NATIVE, identifierOrCriteria: '0', startAmount: '25', endAmount: '25', recipient: FEE_A },
      ],
      orderType: 1,
      startTime: String(now - 60),
      endTime: String(now + 3600),
      zoneHash: ZERO32,
      salt: `0x${randomBytes(32).toString('hex')}`,
      conduitKey: ZERO32,
      counter: '0',
    };
    const genuine = ethers.utils._TypedDataEncoder.hashStruct('OrderComponents', EIP_712_ORDER_TYPE, parameters);
    const domain = { name: 'Seaport', version: '1.6', chainId: ActiveChainConfig.id, verifyingContract: NATIVE };
    const order = await SeaportOrder.create({
      id: randomUUID(),
      offerer: wallet.address.toLowerCase(),
      signature: await wallet._signTypedData(domain, EIP_712_ORDER_TYPE, parameters),
      hash: opts.hash ?? genuine,
      category: 'listing',
      orderType: 1,
      startTime: now - 60,
      endTime: now + 3600,
      status: opts.status ?? 'active',
      isFillable: (opts.status ?? 'active') === 'active',
      isCancelled: opts.status === 'cancelled',
      isExpired: false,
      isValidated: false,
      totalOriginalConsiderationItems: 3,
      zone: NATIVE,
      zoneHash: ZERO32,
      counter: '0',
      conduitKey: ZERO32,
      salt: parameters.salt,
      exchangeAddress: hex(20),
      chainId: ActiveChainConfig.id,
      price: 1,
      perPrice: 1,
    });
    created.push(order.id);
    // read order: the two fees first, reversed, then the maker, then the NFT
    const rows = [
      { side: 1, ...parameters.consideration[2], signed: 2 },
      { side: 1, ...parameters.consideration[1], signed: 1 },
      { side: 1, ...parameters.consideration[0], signed: 0 },
      { side: 0, ...parameters.offer[0], recipient: null as string | null, signed: 0 },
    ];
    let t = 0;
    for (const row of rows) {
      t += 1;
      await sequelize.query(
        `INSERT INTO seaport_order_asset (id, seaport_order_id, side, item_type, token, identifier_or_criteria,
                                          start_amount, end_amount, recipient, available_amount, item_index,
                                          created_at, updated_at, asset_id)
         VALUES (:id, :orderId, :side, :itemType, convert_to(:token, 'UTF8'), convert_to(:idc, 'UTF8'),
                 convert_to(:amount, 'UTF8'), convert_to(:amount, 'UTF8'),
                 CASE WHEN :recipient::text IS NULL THEN NULL ELSE convert_to(:recipient, 'UTF8') END,
                 convert_to(:amount, 'UTF8'), :itemIndex, now() + (:t || ' ms')::interval, now(), :assetId)`,
        {
          replacements: {
            id: randomUUID(),
            orderId: order.id,
            side: row.side,
            itemType: row.itemType,
            token: row.token.toLowerCase(),
            idc: row.identifierOrCriteria,
            amount: row.startAmount,
            recipient: row.recipient ? row.recipient.toLowerCase() : null,
            itemIndex: opts.indexed ? row.signed : null,
            t,
            assetId: row.side === 0 ? (opts.nft?.assetId ?? null) : null,
          },
        },
      );
    }
    return { order, genuine };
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
    const orderState = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      assetExtraDao,
      new SeaportOrderHistoryDao(SeaportOrderHistory),
      { delCache: async () => true, setIfAbsent: async () => true } as any,
    );
    sweep = new OrderShapeSweepService(SeaportOrder, Currency, orderState);
    // migrations 202612080080 / 202612080130 (idempotent; a database migrated by goose has them)
    for (const file of ['202612080080_signed_item_order_repair.sql', '202612080130_startup_job.sql']) {
      await sequelize.query(
        readFileSync(join(__dirname, '../../../../../db/migrations', file), 'utf8')
          .split('-- +goose Down')[0]
          .replace(/-- \+goose Statement(Begin|End)/g, ''),
      );
    }
  });

  afterAll(async () => {
    await deleteOrders(sequelize, created);
    await sequelize.close();
  });

  it('recovers the signed item order of a legacy listing with equal fees to mixed-case recipients, persists it, and the hash check passes', async () => {
    const { order } = await legacyListing();
    // before: the order is not reconstructible (no signed position)
    const before = await sweep.checkSignedOrderHashes({ mode: 'dry-run', orderIds: [order.id] });
    expect(before.failing.map((f) => f.outcome)).toEqual(['unindexed']);

    const report = await sweep.repairSignedItemOrder({ maxShare: 1, orderIds: [order.id] });
    expect(report).toMatchObject({ looked: 1, matched: 1, reordered: 1, problems: [], invalidated: [] });
    expect(await itemIndexes(order.id)).toEqual([
      `0:${wallet.address.toLowerCase()}`,
      `1:${FEE_B.toLowerCase()}`,
      `2:${FEE_A.toLowerCase()}`,
    ]);
    const after = await sweep.checkSignedOrderHashes({ mode: 'enforce', maxShare: 1, orderIds: [order.id] });
    expect(after).toMatchObject({ open: 1, failing: [], invalidated: [] });
    expect(await status(order.id)).toBe('active');
    // the sweep reads the repair log as "stored before the shape check"
    const [log] = (await sequelize.query(
      `SELECT outcome, reordered, status FROM order_signed_item_repair WHERE order_id = :id`,
      { replacements: { id: order.id }, type: QueryTypes.SELECT },
    )) as any[];
    expect(log).toEqual({ outcome: 'matched', reordered: true, status: 'active' });
    // idempotent: looked at once
    expect((await sweep.repairSignedItemOrder({ maxShare: 1, orderIds: [order.id] })).looked).toBe(0);
  });

  it('an open legacy order no item order of which hashes to its stored hash is reported and invalidated; a closed one only reported', async () => {
    const open = (await legacyListing({ hash: hex(32) })).order;
    const closed = (await legacyListing({ hash: hex(32), status: 'cancelled' })).order;
    const report = await sweep.repairSignedItemOrder({ maxShare: 1, orderIds: [open.id, closed.id] });
    expect(report.matched).toBe(0);
    expect(report.problems.map((p) => [p.id, p.status, p.outcome]).sort()).toEqual(
      [
        [open.id, 'active', 'no-match'],
        [closed.id, 'cancelled', 'no-match'],
      ].sort(),
    );
    expect(report.invalidated).toEqual([open.id]);
    expect(await status(open.id)).toBe(OrderState.INVALIDATED);
    expect(await status(closed.id)).toBe('cancelled');
    expect(await itemIndexes(closed.id)).toEqual(expect.arrayContaining([expect.stringMatching(/^null:/)]));
  });

  it('nothing is invalidated when the unrecoverable orders exceed the share limit (the reconstruction is suspect, not the orders)', async () => {
    const { order } = await legacyListing({ hash: hex(32) });
    const report = await sweep.repairSignedItemOrder({ maxShare: 0, orderIds: [order.id] });
    expect(report.aborted).toMatch(/MAX_SHARE/);
    expect(report.invalidated).toEqual([]);
    expect(await status(order.id)).toBe('active');
    // the sweep hides it: its items have no signed position
    const sweepReport: any = await sweep.sweep({ maxShare: 1, orderIds: [order.id] });
    expect(sweepReport.failing.map((f: any) => f.rule)).toEqual(['signed-order']);
  });

  it('hash check: an indexed open order whose stored parameters hash to another hash is reported in dry-run and invalidated in enforce', async () => {
    const good = (await legacyListing({ indexed: true })).order;
    const bad = (await legacyListing({ indexed: true, hash: hex(32) })).order;
    const dry = await sweep.checkSignedOrderHashes({ mode: 'dry-run', maxShare: 1, orderIds: [good.id, bad.id] });
    expect(dry.failing.map((f) => [f.id, f.outcome])).toEqual([[bad.id, 'mismatch']]);
    expect(dry.invalidated).toEqual([]);
    expect(await status(bad.id)).toBe('active');
    const capped = await sweep.checkSignedOrderHashes({ mode: 'enforce', maxShare: 0, orderIds: [good.id, bad.id] });
    expect(capped.aborted).toMatch(/MAX_SHARE/);
    expect(await status(bad.id)).toBe('active');
    const enforced = await sweep.checkSignedOrderHashes({ mode: 'enforce', maxShare: 1, orderIds: [good.id, bad.id] });
    expect(enforced.invalidated).toEqual([bad.id]);
    expect(await status(bad.id)).toBe(OrderState.INVALIDATED);
    expect(await status(good.id)).toBe('active');
  });

  it('a stored order with a recipient swapped between two equal fees (what the old guess served) fails the hash check', async () => {
    const { order } = await legacyListing({ indexed: true });
    // fee positions 1 <-> 2 (via 11 / 12: the unique (order, side, item_index) index)
    for (const sql of [
      `UPDATE seaport_order_asset SET item_index = item_index + 10 WHERE seaport_order_id = :id AND side = 1 AND item_index > 0`,
      `UPDATE seaport_order_asset SET item_index = 13 - item_index WHERE seaport_order_id = :id AND side = 1 AND item_index > 10`,
    ]) {
      await sequelize.query(sql, { replacements: { id: order.id } });
    }
    const report = await sweep.checkSignedOrderHashes({ mode: 'dry-run', orderIds: [order.id] });
    expect(report.failing.map((f) => f.outcome)).toEqual(['mismatch']);
  });
  // ---- review 7 Y2 / Y5 (model: specs/SignedOrderRepair.tla) ----

  const offerable = async (id: string) =>
    (
      (await sequelize.query(`SELECT id FROM seaport_order WHERE id = :id AND ${OFFERABLE_TABLE_SQL}`, {
        replacements: { id },
        type: QueryTypes.SELECT,
      })) as unknown[]
    ).length === 1;

  it('Y2: a crash after the log rows and before the invalidation: the next start invalidates the unrecoverable open order (log-driven, restart-safe)', async () => {
    const { order } = await legacyListing({ hash: hex(32) });
    // the first start writes the log row and stops before invalidating
    // (invalidateUnrecoverable: false is exactly that state of the database)
    const first = await sweep.repairSignedItemOrder({ maxShare: 1, orderIds: [order.id], invalidateUnrecoverable: false } as any);
    expect(first.problems.map((p) => p.outcome)).toEqual(['no-match']);
    expect(await status(order.id)).toBe('active');
    // the next start
    const second = await sweep.repairSignedItemOrder({ maxShare: 1, orderIds: [order.id] });
    expect(second.invalidated).toEqual([order.id]);
    expect(await status(order.id)).toBe(OrderState.INVALIDATED);
    // idempotent: a third start changes nothing
    expect((await sweep.repairSignedItemOrder({ maxShare: 1, orderIds: [order.id] })).invalidated).toEqual([]);
  });

  it('Y2: an order with an item without item_index is not offerable - before the repair ran, and after a share-abort left it open', async () => {
    const recoverable = (await legacyListing()).order;
    const unrecoverable = (await legacyListing({ hash: hex(32) })).order;
    // the first-boot window: the repair has not reached them yet
    expect(await offerable(recoverable.id)).toBe(false);
    expect(await offerable(unrecoverable.id)).toBe(false);
    const report = await sweep.repairSignedItemOrder({ maxShare: 0, orderIds: [recoverable.id, unrecoverable.id] });
    expect(report.aborted).toMatch(/MAX_SHARE/);
    // the recovered one is offerable again; the unrecoverable one stays open (share-abort) but hidden
    expect(await offerable(recoverable.id)).toBe(true);
    if (report.aborted) {
      expect(await status(unrecoverable.id)).toBe('active');
    }
    expect(await offerable(unrecoverable.id)).toBe(false);
  });

  it('Y5: two replicas repairing the same orders at the same time: neither step fails, the unrecoverable order is invalidated, the recoverable one indexed', async () => {
    const recoverable = (await legacyListing()).order;
    const unrecoverable = (await legacyListing({ hash: hex(32) })).order;
    const ids = [recoverable.id, unrecoverable.id];
    const replica = () =>
      new SignedOrderRepair({
        sequelize,
        invalidate: async (orderIds) =>
          (await sweep['orderStateService'].transitionEach(orderIds, OrderState.INVALIDATED)).changed.map((c: any) => c.id),
      });
    const results = await Promise.allSettled([
      replica().repair({ maxShare: 1, orderIds: ids }),
      replica().repair({ maxShare: 1, orderIds: ids }),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await status(unrecoverable.id)).toBe(OrderState.INVALIDATED);
    expect(await itemIndexes(recoverable.id)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^null:/)]));
  });

  it('Y5: the start-up step runs under the job lock: a second concurrent call on the same process is skipped, not run twice', async () => {
    const { order } = await legacyListing();
    const [a, b] = await Promise.all([
      sweep.repairSignedItemOrder({ maxShare: 1, orderIds: [order.id] }),
      sweep.repairSignedItemOrder({ maxShare: 1, orderIds: [order.id] }),
    ]);
    expect([a.skipped, b.skipped].filter(Boolean)).toHaveLength(1);
    expect(a.matched + b.matched).toBe(1);
  });

  // ---- review 8 Z9 / Z5 ----

  const pointers = async (assetId: string) =>
    (
      (await sequelize.query(`SELECT best_listing_order_id AS listing FROM asset_extra WHERE asset_id = :assetId`, {
        replacements: { assetId },
        type: QueryTypes.SELECT,
      })) as { listing: string | null }[]
    )[0]?.listing ?? null;

  /**
   * An asset of its own (contract, asset, asset_extra) for the Z9 tests, so
   * they do not depend on what the NFT poller imported; removed afterwards.
   */
  const ownAsset = async () => {
    const contractId = randomUUID();
    const assetId = randomUUID();
    const contractAddress = hex(20);
    await sequelize.query(
      `INSERT INTO contract (id, address, blockchain_id)
       SELECT :contractId, convert_to(:contractAddress, 'UTF8'), id FROM blockchain WHERE chain_id = :chainId`,
      { replacements: { contractId, contractAddress, chainId: ActiveChainConfig.id } },
    );
    await sequelize.query(`INSERT INTO asset (id, token_id, contract_id, chain_id) VALUES (:assetId, '1', :contractId, :chainId)`, {
      replacements: { assetId, contractId, chainId: ActiveChainConfig.id },
    });
    await sequelize.query(`INSERT INTO asset_extra (id, asset_id) VALUES (:id, :assetId)`, {
      replacements: { id: randomUUID(), assetId },
    });
    const drop = async () => {
      await sequelize.query(`DELETE FROM asset_extra WHERE asset_id = :assetId`, { replacements: { assetId } });
      await sequelize.query(`UPDATE seaport_order_asset SET asset_id = NULL WHERE asset_id = :assetId`, { replacements: { assetId } });
      await sequelize.query(`DELETE FROM asset WHERE id = :assetId`, { replacements: { assetId } });
      await sequelize.query(`DELETE FROM contract WHERE id = :contractId`, { replacements: { contractId } });
    };
    return { assetId, contractAddress, tokenId: '1', drop };
  };

  it('Z9: the cron cleared the best-listing pointer of a legacy listing while it was unrepaired; the repair brings it back (refreshDerived), restart-safe', async () => {
    const asset = await ownAsset();
    const { order } = await legacyListing({ nft: { assetId: asset.assetId, contractAddress: asset.contractAddress, tokenId: asset.tokenId } });
    try {
      // before the upgrade the asset pointed at its listing
      await sequelize.query(`UPDATE asset_extra SET best_listing_order_id = :id WHERE asset_id = :assetId`, {
        replacements: { id: order.id, assetId: asset.assetId },
      });
      // mid-repair: the 30 s cron (_checkExtraOrder) recomputes the asset of a
      // pointer to a not-offerable order - no item_index yet - and clears it
      await sweep['orderStateService'].refreshDerived([order.id]);
      expect(await pointers(asset.assetId)).toBeNull();
      // the started-orders cursor has passed it (start time long gone): only the repair can bring it back
      const report = await sweep.repairSignedItemOrder({ maxShare: 1, orderIds: [order.id] });
      expect(report).toMatchObject({ matched: 1, refreshed: 1 });
      expect(await pointers(asset.assetId)).toBe(order.id);
      // restart-safe: the log column says the recompute ran
      const [log] = (await sequelize.query(`SELECT derived_refreshed FROM order_signed_item_repair WHERE order_id = :id`, {
        replacements: { id: order.id },
        type: QueryTypes.SELECT,
      })) as { derived_refreshed: boolean }[];
      expect(log.derived_refreshed).toBe(true);
    } finally {
      await asset.drop();
    }
  });

  it('Z9: a repair that stopped between item_index and the recompute (no server: order-hashes.cjs / legacy-seed) is finished by the next run', async () => {
    const asset = await ownAsset();
    const { order } = await legacyListing({ nft: { assetId: asset.assetId, contractAddress: asset.contractAddress, tokenId: asset.tokenId } });
    try {
      // the write half only (no refreshDerived dependency)
      await new SignedOrderRepair({ sequelize, invalidate: async () => [] }).repair({ maxShare: 1, orderIds: [order.id] });
      expect(await pointers(asset.assetId)).toBeNull();
      const next = await sweep.repairSignedItemOrder({ maxShare: 1, orderIds: [order.id] });
      expect(next).toMatchObject({ looked: 0, refreshed: 1 });
      expect(await pointers(asset.assetId)).toBe(order.id);
    } finally {
      await asset.drop();
    }
  });

  it('Z5: a deferred order gets a persisted row with its attempt count, is retried, alerts once at the limit, and the row goes when it is decided', async () => {
    const { order } = await legacyListing();
    const hashMod = await import('./signed-order-hash');
    const real = hashMod.findSignedItemOrder;
    const spy = jest.spyOn(hashMod, 'findSignedItemOrder').mockImplementation(async () => ({
      outcome: 'deferred' as const,
      tried: 1,
      reason: 'time box (test)',
    }));
    const logs: { level: string; message: string }[] = [];
    const repair = new SignedOrderRepair({
      sequelize,
      invalidate: async () => [],
      log: (level, message) => logs.push({ level, message }),
    });
    const deferral = async () =>
      (
        (await sequelize.query(`SELECT attempts, alerted_at IS NOT NULL AS alerted FROM order_signed_item_deferral WHERE order_id = :id`, {
          replacements: { id: order.id },
          type: QueryTypes.SELECT,
        })) as { attempts: number; alerted: boolean }[]
      )[0];
    try {
      const first = await repair.repair({ maxShare: 1, orderIds: [order.id], deferralAlertAttempts: 3 });
      expect(first).toMatchObject({ deferred: 1, retryLater: 1, alerted: 0 });
      expect(await deferral()).toEqual({ attempts: 1, alerted: false });
      await repair.repair({ maxShare: 1, orderIds: [order.id], deferralAlertAttempts: 3 });
      const third = await repair.repair({ maxShare: 1, orderIds: [order.id], deferralAlertAttempts: 3 });
      expect(third).toMatchObject({ deferred: 1, retryLater: 0, alerted: 1 });
      expect(await deferral()).toEqual({ attempts: 3, alerted: true });
      const alerts = logs.filter((l) => l.level === 'error' && l.message.startsWith('STARTUP_JOB_ALERT signed-item-order-repair'));
      expect(alerts).toHaveLength(1);
      // the job's retries in the same process leave the alerted order out
      expect((await repair.repair({ maxShare: 1, orderIds: [order.id], skipAlerted: true })).looked).toBe(0);
      // decided at a later start: the deferral row goes
      spy.mockImplementation(real);
      const decided = await repair.repair({ maxShare: 1, orderIds: [order.id] });
      expect(decided.matched).toBe(1);
      expect(await deferral()).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});
