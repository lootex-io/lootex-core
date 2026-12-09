/**
 * W5 handoff H3 (review 4): `GET orders` pages with LIMIT/OFFSET, and its
 * ORDER BY had no unique last key (none at all without `sortBy`): rows tied on
 * the sort key (orders of one bulk post share `created_at` and price) could
 * appear on two pages or on none. Every sort now ends with `id ASC`.
 */
import { Sequelize } from 'sequelize-typescript';
import { SeaportOrder } from '@/model/entities';
import { connectTestDb, deleteOrders, findUnusedAsset, insertListing } from '@/test-support/db';
import { Category } from './order.interface';
import { OrderService } from './order.service';

describe('GET orders pages are disjoint and complete with tied sort keys (W5 H3)', () => {
  let sequelize: Sequelize;
  let service: OrderService;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const created: string[] = [];

  beforeAll(async () => {
    sequelize = await connectTestDb();
    asset = await findUnusedAsset(sequelize);
    service = Object.assign(Object.create(OrderService.prototype), {
      logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      sequelizeInstance: sequelize,
      seaportOrderRepository: SeaportOrder,
      orderStateService: { revalidateThrottled: jest.fn(async () => null) },
      parseOrderResponse: async (order: SeaportOrder) => ({ id: order.id }),
    });
    for (let i = 0; i < 150; i++) {
      const order = await insertListing(asset, { perPrice: 1 });
      created.push(order.id);
    }
    // one bulk post: the same created_at for all
    await sequelize.query(
      `UPDATE seaport_order SET created_at = '2026-12-01T00:00:00Z' WHERE id IN (:ids)`,
      { replacements: { ids: created } },
    );
  }, 60_000);

  afterAll(async () => {
    await deleteOrders(sequelize, created);
    await sequelize.close();
  });

  const page = async (n: number, sortBy?: string) =>
    (
      await service.getOrder({
        contractAddress: asset.contractAddress,
        tokenId: asset.tokenId,
        category: Category.LISTING,
        limit: 100,
        page: n,
        ...(sortBy ? { sortBy: [sortBy] } : {}),
      } as any)
    ).orders.map((o: any) => o.id as string);

  it.each([[undefined], ['createdAt:ASC'], ['createdAt:DESC'], ['price:ASC'], ['perPrice:DESC']])(
    'sortBy %s: pages 1 and 2 of 100 are disjoint and cover all 150',
    async (sortBy) => {
      const first = await page(1, sortBy);
      const second = await page(2, sortBy);
      expect(first).toHaveLength(100);
      expect(second).toHaveLength(50);
      expect(first.filter((id) => second.includes(id))).toEqual([]);
      expect(new Set([...first, ...second])).toEqual(new Set(created));
    },
  );
});
