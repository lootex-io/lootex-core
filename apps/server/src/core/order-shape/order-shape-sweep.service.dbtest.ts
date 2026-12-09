import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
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
import {
  connectTestDb,
  deleteOrders,
  findUnusedAsset,
  insertListing,
  storedBestListingId,
} from '@/test-support/db';
import { OFFERABLE_SO_SQL } from '@/core/dao/offerable-order';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { ZERO_ADDRESS, ZERO_BYTES32 } from './order-shape';
import { OrderShapeSweepService } from './order-shape-sweep.service';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;

describe('OrderShapeSweepService against Postgres', () => {
  let sequelize: Sequelize;
  let sweep: OrderShapeSweepService;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];

  const status = async (id: string) =>
    (
      (await sequelize.query(`SELECT status FROM seaport_order WHERE id = :id`, {
        replacements: { id },
        type: QueryTypes.SELECT,
      })) as { status: string }[]
    )[0].status;

  /** A listing exactly as the client builds it: one NFT for native currency to the maker. */
  const wellFormedListing = async () => {
    const now = Math.floor(Date.now() / 1000);
    const offerer = hex(20);
    const order = await SeaportOrder.create({
      id: randomUUID(),
      offerer,
      signature: hex(65),
      hash: hex(32),
      category: 'listing',
      orderType: 1,
      startTime: now - 60,
      endTime: now + 3600,
      status: 'active',
      isFillable: true,
      isCancelled: false,
      isExpired: false,
      isValidated: false,
      totalOriginalConsiderationItems: 1,
      zone: ZERO_ADDRESS,
      zoneHash: ZERO_BYTES32,
      counter: '0',
      conduitKey: ZERO_BYTES32,
      salt: hex(32),
      exchangeAddress: hex(20),
      chainId: asset.chainId,
      price: 1,
      perPrice: 1,
    });
    await SeaportOrderAsset.bulkCreate([
      {
        id: randomUUID(),
        seaportOrderId: order.id,
        side: 0,
        itemIndex: 0,
        itemType: 2,
        assetId: asset.assetId,
        token: asset.contractAddress,
        identifierOrCriteria: asset.tokenId,
        startAmount: '1',
        endAmount: '1',
        availableAmount: '1',
      },
      {
        id: randomUUID(),
        seaportOrderId: order.id,
        side: 1,
        itemIndex: 0,
        itemType: 0,
        token: ZERO_ADDRESS,
        identifierOrCriteria: '0',
        startAmount: '1000',
        endAmount: '1000',
        recipient: offerer,
      },
    ]);
    created.push(order.id);
    return order;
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
    asset = await findUnusedAsset(sequelize);
    // T17: the column of migration 202612080021 (additive and idempotent;
    // a database migrated by goose already has it)
    await sequelize.query(
      readFileSync(
        join(__dirname, '../../../../../db/migrations/202612080021_order_shape_failing.sql'),
        'utf8',
      ).split('-- +goose Down')[0],
    );
  });

  afterAll(async () => {
    await deleteOrders(sequelize, created);
    await sequelize.close();
  });

  it('invalidates a stored open order the shape check refuses, keeps a good one, and is idempotent', async () => {
    // insertListing writes a random zone / conduit key and no consideration:
    // a shape the client never creates
    const bad = await insertListing(asset);
    created.push(bad.id);
    const unfundedBad = await insertListing(asset);
    created.push(unfundedBad.id);
    await sequelize.query(
      `UPDATE seaport_order SET status = 'unfunded', is_fillable = false WHERE id = :id`,
      { replacements: { id: unfundedBad.id } },
    );
    const good = await wellFormedListing();

    // S7: enforcement is an operator's choice (ORDER_SHAPE_SWEEP=enforce);
    // scoped to this test's rows so that the share threshold and the rest of
    // the shared database do not matter here
    const scope = { mode: 'enforce' as const, maxShare: 1, orderIds: [bad.id, unfundedBad.id, good.id] };
    const first = (await sweep.sweep(scope)).invalidated;
    expect(first).toEqual(expect.arrayContaining([bad.id, unfundedBad.id]));
    expect(first).not.toContain(good.id);
    expect(await status(bad.id)).toBe('invalidated');
    expect(await status(unfundedBad.id)).toBe('invalidated');
    expect(await status(good.id)).toBe('active');

    // a second run finds nothing more to do with these rows
    const second = (await sweep.sweep(scope)).invalidated;
    expect(second).not.toContain(bad.id);
    expect(second).not.toContain(good.id);
    expect(await status(good.id)).toBe('active');
  });

  // ---- S7 (review 2): safe by default -------------------------------------

  /** An ERC-1155 listing of 2 units whose price (1001) is not a multiple of 2. */
  const oddErc1155Listing = async (withItemIndex: boolean) => {
    const order = await wellFormedListing();
    await sequelize.query(
      `UPDATE seaport_order_asset
          SET item_type = 3, start_amount = convert_to('2', 'utf8'), end_amount = convert_to('2', 'utf8'),
              available_amount = convert_to('2', 'utf8')
        WHERE seaport_order_id = :id AND side = 0`,
      { replacements: { id: order.id } },
    );
    await sequelize.query(
      `UPDATE seaport_order_asset
          SET start_amount = convert_to('1001', 'utf8'), end_amount = convert_to('1001', 'utf8')
        WHERE seaport_order_id = :id AND side = 1`,
      { replacements: { id: order.id } },
    );
    if (!withItemIndex) {
      // stored before the validator existed; review 6 (X7): the start-up
      // repair recovered its signed item order from the order hash and
      // logged it (order_signed_item_repair is the legacy marker now)
      await sequelize.query(
        `INSERT INTO order_signed_item_repair (order_id, outcome, status) VALUES (:id, 'matched', 'active')`,
        { replacements: { id: order.id } },
      );
    }
    return order;
  };

  it('dry-run (the default) changes nothing and reports what it would invalidate', async () => {
    const bad = await insertListing(asset);
    created.push(bad.id);
    const good = await wellFormedListing();

    const report: any = await sweep.sweep({ maxShare: 1, orderIds: [bad.id, good.id] });
    expect(report.mode).toBe('dry-run');
    expect(report.open).toBe(2);
    expect(report.failing.map((f: any) => f.id)).toEqual([bad.id]);
    expect(report.failing[0]).toMatchObject({ hash: bad.hash, rule: 'zone' });
    expect(report.invalidated).toEqual([]);
    expect(await status(bad.id)).toBe('active');
  });

  it('aborts without changes when no supported currency is configured', async () => {
    const good = await wellFormedListing();
    const emptyCurrencies = new OrderShapeSweepService(
      SeaportOrder,
      { findAll: async () => [] } as any,
      sweep['orderStateService'],
    );

    const report: any = await emptyCurrencies.sweep({ mode: 'enforce', maxShare: 1, orderIds: [good.id] });
    expect(report.aborted).toMatch(/currency/);
    expect(report.invalidated).toEqual([]);
    expect(await status(good.id)).toBe('active');
  });

  it('aborts without changes when more than the allowed share would be invalidated', async () => {
    const bad = await insertListing(asset);
    created.push(bad.id);
    const good = await wellFormedListing();

    // 1 of 2 = 50 % > 5 %
    const report: any = await sweep.sweep({ mode: 'enforce', maxShare: 0.05, orderIds: [bad.id, good.id] });
    expect(report.aborted).toMatch(/share/);
    expect(report.failing.map((f: any) => f.id)).toEqual([bad.id]);
    expect(report.invalidated).toEqual([]);
    expect(await status(bad.id)).toBe('active');
  });

  it('X7 (review 6): an open order whose items still have no signed position fails `signed-order` (the repair found no item order matching its hash)', async () => {
    const order = await wellFormedListing();
    await sequelize.query(`UPDATE seaport_order_asset SET item_index = NULL WHERE seaport_order_id = :id`, {
      replacements: { id: order.id },
    });
    const report: any = await sweep.sweep({ maxShare: 1, orderIds: [order.id] });
    expect(report.failing.map((f: any) => [f.id, f.rule])).toEqual([[order.id, 'signed-order']]);
    expect(await status(order.id)).toBe('active'); // dry-run: hidden, not invalidated
  });

  it('a legacy row (recovered by the start-up repair) is checked only by the fulfiller-protecting rules', async () => {
    const legacy = await oddErc1155Listing(false);
    const current = await oddErc1155Listing(true);

    const report: any = await sweep.sweep({
      mode: 'enforce',
      maxShare: 1,
      orderIds: [legacy.id, current.id],
    });
    // amounts not a multiple of the quantity: a rounding rule, not one that
    // protects the buyer of a pre-validator listing
    expect(report.failing.map((f: any) => [f.id, f.rule, f.legacy])).toEqual([
      [current.id, 'quantity-multiple', false],
    ]);
    expect(await status(legacy.id)).toBe('active');
    expect(await status(current.id)).toBe('invalidated');
  });

  // ---- T17 (review 3): dry-run leaves failing orders active, unranked ------

  const shapeFailing = async (id: string) =>
    (
      (await sequelize.query(`SELECT shape_failing AS f FROM seaport_order WHERE id = :id`, {
        replacements: { id },
        type: QueryTypes.SELECT,
      })) as { f: boolean }[]
    )[0].f;

  it('T17: dry-run marks a failing order (state unchanged), unmarks a passing one, every run', async () => {
    const bad = await insertListing(asset);
    created.push(bad.id);
    const good = await wellFormedListing();
    // marked by an earlier run, passes now (e.g. a currency was added)
    await sequelize.query(
      `UPDATE seaport_order SET shape_failing = true WHERE id = :id`,
      { replacements: { id: good.id } },
    );

    const report: any = await sweep.sweep({ maxShare: 1, orderIds: [bad.id, good.id] });

    expect(report.mode).toBe('dry-run');
    expect(await status(bad.id)).toBe('active');
    expect(await shapeFailing(bad.id)).toBe(true);
    expect(await shapeFailing(good.id)).toBe(false);
    expect(report.marked).toEqual(expect.arrayContaining([bad.id, good.id]));

    // the next run changes no mark
    expect((await sweep.sweep({ maxShare: 1, orderIds: [bad.id, good.id] })).marked).toEqual([]);
  });

  // ---- U3 / B9 (review 4): compute, decide, act ----------------------------
  // The sweep marked shape_failing BEFORE the max-share abort and in dry-run:
  // a configuration mistake hid most of the order book while the log said
  // "nothing changed". An abort now changes nothing at all, in every mode.

  /** a failing and a passing order; `good` carries a stale mark of an earlier run */
  const abortScene = async () => {
    const bad = await insertListing(asset);
    created.push(bad.id);
    const good = await wellFormedListing();
    await sequelize.query(`UPDATE seaport_order SET shape_failing = true WHERE id = :id`, {
      replacements: { id: good.id },
    });
    return { bad, good };
  };
  const logged = () => {
    const lines: string[] = [];
    const logger = sweep['logger'];
    const spies = (['log', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(logger, level).mockImplementation((m: any) => {
        lines.push(`${level}: ${m}`);
      }),
    );
    return { lines, restore: () => spies.forEach((s) => s.mockRestore()) };
  };

  it.each(['enforce', 'dry-run'] as const)(
    'U3: %s above the max share marks nothing, changes nothing, and says so',
    async (mode) => {
      const { bad, good } = await abortScene();
      const log = logged();
      let report: any;
      try {
        // 1 of 2 = 50 % > 5 %
        report = await sweep.sweep({ mode, maxShare: 0.05, orderIds: [bad.id, good.id] });
      } finally {
        log.restore();
      }
      expect(report.aborted).toMatch(/share/);
      expect(report.marked).toBeUndefined();
      expect(report.invalidated).toEqual([]);
      expect(await shapeFailing(bad.id)).toBe(false);
      expect(await shapeFailing(good.id)).toBe(true);
      expect(await status(bad.id)).toBe('active');
      expect(log.lines.join('\n')).toMatch(/^error: order shape sweep ABORTED: .*nothing marked shape_failing, nothing invalidated/m);
    },
  );

  it.each(['enforce', 'dry-run'] as const)(
    'U3: %s with an empty currency list marks nothing and changes nothing',
    async (mode) => {
      const { bad, good } = await abortScene();
      const emptyCurrencies = new OrderShapeSweepService(
        SeaportOrder,
        { findAll: async () => [] } as any,
        sweep['orderStateService'],
      );
      const report: any = await emptyCurrencies.sweep({ mode, maxShare: 1, orderIds: [bad.id, good.id] });
      expect(report.aborted).toMatch(/currency/);
      expect(report.marked).toBeUndefined();
      expect(await shapeFailing(bad.id)).toBe(false);
      expect(await shapeFailing(good.id)).toBe(true);
      expect(await status(bad.id)).toBe('active');
    },
  );

  it('U3: dry-run under the max share marks (state unchanged) and its log says it marked', async () => {
    const { bad, good } = await abortScene();
    const log = logged();
    let report: any;
    try {
      report = await sweep.sweep({ mode: 'dry-run', maxShare: 0.6, orderIds: [bad.id, good.id] });
    } finally {
      log.restore();
    }
    expect(report.aborted).toBeUndefined();
    expect(report.marked).toEqual(expect.arrayContaining([bad.id, good.id]));
    expect(await shapeFailing(bad.id)).toBe(true);
    expect(await shapeFailing(good.id)).toBe(false);
    expect(await status(bad.id)).toBe('active');
    const text = log.lines.join('\n');
    expect(text).toMatch(/DRY-RUN: .*marked shape_failing .*2 shape_failing mark\(s\) changed.*none invalidated/);
    expect(text).not.toMatch(/nothing changed/);
  });

  it('U3: enforce under the max share marks and invalidates, and its log counts both', async () => {
    const { bad, good } = await abortScene();
    const log = logged();
    let report: any;
    try {
      report = await sweep.sweep({ mode: 'enforce', maxShare: 0.6, orderIds: [bad.id, good.id] });
    } finally {
      log.restore();
    }
    expect(report.invalidated).toEqual([bad.id]);
    expect(await status(bad.id)).toBe('invalidated');
    expect(await shapeFailing(good.id)).toBe(false);
    expect(log.lines.join('\n')).toMatch(/\(enforce\): .*mark\(s\) changed; 1 order\(s\) invalidated/);
  });

  it('T17: an order marked by the dry-run is not the asset best listing (floor) and not offered as fillable', async () => {
    // the cheaper listing is the one with the refused shape
    const bad = await insertListing(asset, { perPrice: 0.0001 });
    created.push(bad.id);
    const good = await wellFormedListing();
    await sweep['orderStateService'].refreshDerived([bad.id, good.id]);

    await sweep.sweep({ maxShare: 1, orderIds: [bad.id, good.id] });

    // other tests of this file leave equally priced, older listings of the
    // same asset: the best one is one of those or `good`, never `bad`
    const best = await storedBestListingId(sequelize, asset.assetId);
    expect(best).not.toBeNull();
    expect(best).not.toBe(bad.id);
    expect(await shapeFailing(best)).toBe(false);
    expect(await status(best)).toBe('active');
    const fillable = (await sequelize.query(
      `SELECT so.id FROM seaport_order so
        WHERE so.id IN (:ids) AND ${OFFERABLE_SO_SQL}`,
      { replacements: { ids: [bad.id, good.id] }, type: QueryTypes.SELECT },
    )) as { id: string }[];
    expect(fillable.map((r) => r.id)).toEqual([good.id]);
  });
  // ---- decision 5 (product owner 2026-12-08) ---------------------------------

  /** an open collection offer (item type 4) on `token` */
  const collectionOffer = async (token: string) => {
    const order = await insertListing(asset);
    created.push(order.id);
    await sequelize.query(
      `UPDATE seaport_order SET category = 'offer', offer_type = 'Collection' WHERE id = :id;
       UPDATE seaport_order_asset SET side = 1, item_type = 4, asset_id = NULL,
              token = convert_to(:token, 'utf8')
        WHERE seaport_order_id = :id`,
      { replacements: { id: order.id, token } },
    );
    return order;
  };

  it('decision 5: a collection offer on a contract that is no importable NFT collection is invalidated once, through the statechart', async () => {
    const outside = `0x${randomBytes(20).toString('hex')}`; // not on the whitelist
    const nft = `0x${randomBytes(20).toString('hex')}`;
    const erc20 = `0x${randomBytes(20).toString('hex')}`;
    const silent = `0x${randomBytes(20).toString('hex')}`; // the chain does not answer
    const saved = process.env;
    process.env = {
      ...saved,
      [`NFT_POLLER_WHITELIST_${ActiveChainConfig.name.toUpperCase()}`]: [nft, erc20, silent].join(','),
    };
    const orderState = sweep['orderStateService'];
    const standardOf = orderState.getNftStandardOnChain;
    orderState.getNftStandardOnChain = async (_chainId: number, token: string) => {
      if (token === silent) throw new Error('node down');
      return token === nft ? 'ERC721' : null;
    };
    try {
      const offers = {
        outside: await collectionOffer(outside),
        nft: await collectionOffer(nft),
        erc20: await collectionOffer(erc20),
        silent: await collectionOffer(silent),
      };
      const ids = Object.values(offers).map((o) => o.id);

      const first = await sweep.invalidateCollectionOffersWithoutNftTarget({ orderIds: ids });
      expect(first.invalidated.sort()).toEqual([offers.outside.id, offers.erc20.id].sort());
      expect(first.unknown).toEqual([offers.silent.id]);
      expect(await status(offers.outside.id)).toBe('invalidated');
      expect(await status(offers.erc20.id)).toBe('invalidated');
      expect(await status(offers.nft.id)).toBe('active');
      expect(await status(offers.silent.id)).toBe('active');

      // idempotent: nothing more to do
      const second = await sweep.invalidateCollectionOffersWithoutNftTarget({ orderIds: ids });
      expect(second.invalidated).toEqual([]);
    } finally {
      process.env = saved;
      orderState.getNftStandardOnChain = standardOf;
    }
  });
});
