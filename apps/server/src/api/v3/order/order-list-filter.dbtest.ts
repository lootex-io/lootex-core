/**
 * `GET orders` against Postgres (review 3):
 *   B4  the contract / token / currency filters are sub-selects evaluated with
 *       the page (they used to load the id of every order of the collection
 *       into memory on every public request);
 *   T17 an order the shape sweep marked is not listed as fillable.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { getAddress } from 'ethers/lib/utils';
import { Sequelize } from 'sequelize-typescript';
import { SeaportOrder } from '@/model/entities';
import {
  connectTestDb,
  deleteOrders,
  findUnusedAsset,
  insertListing,
} from '@/test-support/db';
import { Category } from './order.interface';
import { OrderService } from './order.service';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, jest: any;

describe('GET orders filters against Postgres', () => {
  let sequelize: Sequelize;
  let service: OrderService;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    // the column of migration 202612080021 (additive, idempotent)
    await sequelize.query(
      readFileSync(
        join(__dirname, '../../../../../../db/migrations/202612080021_order_shape_failing.sql'),
        'utf8',
      ).split('-- +goose Down')[0],
    );
    asset = await findUnusedAsset(sequelize);
    service = Object.assign(Object.create(OrderService.prototype), {
      logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      sequelizeInstance: sequelize,
      seaportOrderRepository: SeaportOrder,
      orderStateService: { revalidateThrottled: jest.fn(async () => null) },
      parseOrderResponse: async (order: SeaportOrder) => ({ id: order.id }),
    });
  });

  afterAll(async () => {
    await deleteOrders(sequelize, created);
    await sequelize.close();
  });

  const list = (options: Record<string, unknown>) =>
    service.getOrder({ limit: 20, page: 1, ...options } as any);

  it('the token filter finds the listings of that token only, and leaves out a marked one', async () => {
    const shown = await insertListing(asset);
    const marked = await insertListing(asset);
    created.push(shown.id, marked.id);
    // stored as POST orders stores it since review 4: the canonical lower-case
    // address (CHECK seaport_order_asset_token_canonical, migration
    // 202612080043; it used to be the checksummed form)
    await sequelize.query(
      `UPDATE seaport_order_asset SET token = convert_to(:token, 'utf8') WHERE seaport_order_id IN (:ids)`,
      { replacements: { token: asset.contractAddress.toLowerCase(), ids: [shown.id, marked.id] } },
    );
    await sequelize.query(`UPDATE seaport_order SET shape_failing = true WHERE id = :id`, {
      replacements: { id: marked.id },
    });

    // the filter takes the address in any case (here: checksummed)
    const { orders, count } = await list({
      contractAddress: getAddress(asset.contractAddress),
      tokenId: asset.tokenId,
      category: Category.LISTING,
    });
    const ids = orders.map((o: any) => o.id);
    expect(ids).toContain(shown.id);
    expect(ids).not.toContain(marked.id);
    expect(count).toBe(ids.length);

    // another token id of the same contract: not these orders
    const other = await list({
      contractAddress: asset.contractAddress,
      tokenId: `${asset.tokenId}9`,
      category: Category.LISTING,
    });
    expect(other.orders.map((o: any) => o.id)).not.toContain(shown.id);
  });

  it('a value that is not an address or number is data, never SQL', async () => {
    const { orders } = await list({
      contractAddress: asset.contractAddress,
      tokenId: `1') OR true --`,
      category: Category.LISTING,
    });
    expect(orders).toEqual([]);
    const bySymbol = await list({ currencySymbol: `ETH' OR '1'='1` });
    expect(bySymbol.orders).toEqual([]);
  });
});
