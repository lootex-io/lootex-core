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
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing, sleep } from '@/test-support/db';
import { ChainFacts, OrderState } from './order-state';
import { OrderStateService } from './order-state.service';
import { DecisionReadAt, atBlock, namedBlock } from './read-at';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

const FILLED = { isValidated: true, isCancelled: false, totalFilled: '1', totalSize: '1' };

/**
 * One sale reaches two writers at once: the Seaport poller (`applyFill`) and
 * the NFT poller (`revalidate`, after the transfer). Both write the order row
 * and its item rows, so both must lock them in the same order: the order row
 * first. As found applyFill took the items first, and Postgres ended one of
 * the two with a deadlock (40P01): a dead-letter row for a healthy sale (e2e
 * scenario 28 on CI), or a 503 of PUT orders/sync.
 */
describe('applyFill and revalidate of one sale lock the order in the same order (Postgres)', () => {
  let sequelize: Sequelize;
  let orderState: OrderStateService;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    orderState = new OrderStateService(
      SeaportOrder,
      SeaportOrderAsset,
      SeaportOrderHistory,
      sequelize,
      null,
      new AssetExtraDao(
        Asset,
        AssetAsEthAccount,
        AssetExtra,
        Blockchain,
        Collection,
        SeaportOrder,
        SeaportOrderAsset,
        sequelize,
      ),
      new SeaportOrderHistoryDao(SeaportOrderHistory),
      { delCache: async () => true, setIfAbsent: async () => true, getCache: async () => null } as any,
    );
    orderState.observedBlock = async () => 0;
    orderState.openReadSession = (async (_chainId: number, at: DecisionReadAt) => ({
      block: namedBlock(at),
      blockTimestamp: async () => Math.floor(Date.now() / 1000),
    })) as any;
    orderState.readChainIn = (async (_order: SeaportOrder, session: { block: number }): Promise<ChainFacts> => ({
      status: FILLED,
      counter: '0',
      now: Math.floor(Date.now() / 1000),
      offerItems: [{ itemType: 2, startAmount: '1', ownsToken: false, approved: true }],
      readBlock: session.block,
    })) as any;
    asset = await findUnusedAsset(sequelize);
  });

  afterEach(() => deleteOrders(sequelize, created.splice(0)));
  afterAll(() => sequelize.close());

  it('a re-derivation that starts between two writes of the fill: no deadlock, both end, the order is filled', async () => {
    const order = await insertListing(asset);
    created.push(order.id);

    // after the fill's first write of the order or its items, the
    // re-derivation runs until it has claimed the order row (or waits for it)
    const query = sequelize.query.bind(sequelize) as (...args: any[]) => Promise<any>;
    let rederivation: Promise<unknown> | undefined;
    let claimed: () => void;
    const claim = new Promise<void>((resolve) => (claimed = resolve));
    (sequelize as any).query = async (...args: any[]) => {
      const text = `${args[0]?.query ?? args[0]}`;
      const result = await query(...args);
      if (text.includes('chain_read_block = GREATEST')) claimed();
      else if (!rederivation && /UPDATE seaport_order(_asset)?\s/.test(text)) {
        rederivation = orderState.revalidate(order.id, atBlock(1_000, 'ownership sync'));
        rederivation.catch(() => undefined);
        await Promise.race([claim, sleep(1_000)]);
      }
      return result;
    };
    let outcome: PromiseSettledResult<unknown>[];
    try {
      const fill = orderState.applyFill(order, FILLED, []);
      const [filled] = await Promise.allSettled([fill]);
      outcome = [filled, ...(await Promise.allSettled([rederivation]))];
    } finally {
      (sequelize as any).query = query;
    }

    expect(rederivation).toBeDefined();
    expect(outcome.map((o) => (o.status === 'rejected' ? `${o.reason?.message}` : 'ok'))).toEqual(['ok', 'ok']);
    const row = await SeaportOrder.findOne({ where: { id: order.id }, include: [SeaportOrderAsset] });
    expect(row.status).toBe(OrderState.FILLED);
    expect(row.SeaportOrderAssets.map((item) => `${item.availableAmount}`)).toEqual(['0']);
  });
});
