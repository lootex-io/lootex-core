/**
 * own-W8-6 (review 4, W8 handoff H1): the public activity feed
 * (`GET orders/history`, OrderService.getOrderHistory) filtered blocked rows
 * with `collections.block != 'Blocked' OR asset_extra.block != 'Blocked'`:
 *   - a blocked collection with a normal asset was shown,
 *   - a normal collection with a spam-blocked asset was shown,
 *   - a contract without a collections row (LEFT JOIN miss → NULL) was hidden.
 * Now: hidden when either is blocked; a missing row is not "blocked".
 */
import { randomBytes, randomUUID } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { connectTestDb, findUnusedAsset } from '@/test-support/db';
import { OrderService } from './order.service';

const hexAddress = () => `0x${randomBytes(20).toString('hex')}`;

describe('GET orders/history hides blocked collections and assets (own-W8-6)', () => {
  let sequelize: Sequelize;
  let service: OrderService;
  let asset: Awaited<ReturnType<typeof findUnusedAsset>>;
  const histories: string[] = [];
  const collections: string[] = [];
  let assetBlockBefore: string | null = null;

  beforeAll(async () => {
    sequelize = await connectTestDb();
    asset = await findUnusedAsset(sequelize);
    const [row] = (await sequelize.query(
      `SELECT block::text AS block FROM asset_extra WHERE asset_id = :id`,
      { replacements: { id: asset.assetId }, type: QueryTypes.SELECT },
    )) as { block: string | null }[];
    assetBlockBefore = row?.block ?? null;
    service = Object.assign(Object.create(OrderService.prototype), {
      logger: { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      sequelizeInstance: sequelize,
      cacheService: { getCache: jest.fn(async () => 0), setCache: jest.fn(async () => undefined) },
    }) as OrderService;
  });

  afterAll(async () => {
    await sequelize.query(`UPDATE asset_extra SET block = :block WHERE asset_id = :id`, {
      replacements: { block: assetBlockBefore, id: asset.assetId },
    });
    if (histories.length) {
      await sequelize.query(`DELETE FROM seaport_order_history WHERE id IN (:ids)`, {
        replacements: { ids: histories },
      });
    }
    if (collections.length) {
      await sequelize.query(`DELETE FROM collections WHERE id IN (:ids)`, {
        replacements: { ids: collections },
      });
    }
    await sequelize.close();
  });

  const history = async (contract: string, tokenId: string) => {
    const id = randomUUID();
    histories.push(id);
    await sequelize.query(
      `INSERT INTO seaport_order_history
         (id, contract_address, token_id, chain_id, category, start_time, from_address, hash, tx_hash, amount, price)
       VALUES (:id, convert_to(:contract, 'utf8'), :tokenId, :chainId, 'sale', now(),
               convert_to(:from, 'utf8'), convert_to(:hash, 'utf8'), convert_to(:tx, 'utf8'), 1, 1)`,
      {
        replacements: {
          id,
          contract,
          tokenId,
          chainId: asset.chainId,
          from: hexAddress(),
          hash: `0x${randomBytes(32).toString('hex')}`,
          tx: `0x${randomBytes(32).toString('hex')}`,
        },
      },
    );
    return id;
  };
  const collection = async (contract: string, block: string) => {
    const [row] = (await sequelize.query(
      `INSERT INTO collections (id, contract_address, chain_id, name, slug, block)
       VALUES (:id, :contract, :chainId, 'w8-6', :slug, :block)
       ON CONFLICT (contract_address, chain_id) DO NOTHING RETURNING id`,
      {
        replacements: { id: randomUUID(), contract, chainId: asset.chainId, slug: `w8-6-${contract}`, block },
        type: QueryTypes.SELECT,
      },
    )) as { id: string }[];
    if (row) collections.push(row.id);
    return row?.id;
  };
  const shown = async (contract: string) =>
    (
      await service.getOrderHistory({ contractAddress: contract, limit: 20, page: 1 } as any)
    ).ordersHistory.map((h: any) => h.id);

  it('a blocked collection (asset not blocked / no asset) is hidden', async () => {
    const contract = hexAddress();
    await collection(contract, 'Blocked');
    const id = await history(contract, '1');
    expect(await shown(contract)).not.toContain(id);
  });

  it('a spam-blocked asset of a normal collection is hidden', async () => {
    const inserted = await collection(asset.contractAddress, 'Normal');
    const [{ block }] = (await sequelize.query(
      `SELECT block::text AS block FROM collections WHERE contract_address = :c AND chain_id = :chainId`,
      { replacements: { c: asset.contractAddress, chainId: asset.chainId }, type: QueryTypes.SELECT },
    )) as { block: string }[];
    // only meaningful when the asset's collection itself is not blocked
    expect(inserted ? 'Normal' : block).not.toBe('Blocked');
    await sequelize.query(`UPDATE asset_extra SET block = 'Blocked' WHERE asset_id = :id`, {
      replacements: { id: asset.assetId },
    });
    const id = await history(asset.contractAddress, asset.tokenId);
    expect(await shown(asset.contractAddress)).not.toContain(id);
  });

  it('a contract without a collections row is shown', async () => {
    const contract = hexAddress();
    const id = await history(contract, '1');
    expect(await shown(contract)).toContain(id);
  });

  it('a blocked collection with a NOT blocked asset is hidden', async () => {
    await collection(asset.contractAddress, 'Normal');
    const [{ block: before }] = (await sequelize.query(
      `SELECT block::text AS block FROM collections WHERE contract_address = :c AND chain_id = :chainId`,
      { replacements: { c: asset.contractAddress, chainId: asset.chainId }, type: QueryTypes.SELECT },
    )) as { block: string | null }[];
    const setCollectionBlock = (block: string | null) =>
      sequelize.query(
        `UPDATE collections SET block = :block WHERE contract_address = :c AND chain_id = :chainId`,
        { replacements: { block, c: asset.contractAddress, chainId: asset.chainId } },
      );
    try {
      await sequelize.query(`UPDATE asset_extra SET block = 'Normal' WHERE asset_id = :id`, {
        replacements: { id: asset.assetId },
      });
      await setCollectionBlock('Blocked');
      const id = await history(asset.contractAddress, asset.tokenId);
      expect(await shown(asset.contractAddress)).not.toContain(id);
    } finally {
      await setCollectionBlock(before);
    }
  });

  it('a normal collection is shown', async () => {
    const contract = hexAddress();
    await collection(contract, 'Normal');
    const id = await history(contract, '1');
    expect(await shown(contract)).toContain(id);
  });
});
