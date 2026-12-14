import { randomUUID } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { AssetAsEthAccount } from '@/model/entities';
import { connectTestDb } from '@/test-support/db';
import { AssetDao } from './asset-dao';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any, afterEach: any;

/**
 * Review 9 S3 (class C) against Postgres: the owner row of an ERC-721 token.
 * As found the whitelist range sync (find, then insert) and the transfer
 * poller (find, then insert) could both find no row and both insert one -
 * two owner rows for good (unique key only (asset_id, owner_address)); a
 * later transfer back to the ghost owner then failed with a unique violation
 * and was parked. Now the database allows one owner row per ERC-721 asset
 * (migration 202612090010) and every writer replaces the owner in one
 * statement, only with a read at least as new (AssetDao.replaceErc721Owner).
 * Model: specs/AssetOwnership.tla.
 */
describe('review 9 S3: one owner row per ERC-721 token (Postgres)', () => {
  let sequelize: Sequelize;
  let dao: AssetDao;
  let assetId: string;
  let contractId: string;
  let saved: Record<string, unknown>[] = [];
  const A = `0x${'a1'.repeat(20)}`;
  const B = `0x${'b2'.repeat(20)}`;

  const ownerRows = async () =>
    (await sequelize.query(
      `SELECT owner_address AS owner FROM asset_as_eth_account WHERE asset_id = :assetId ORDER BY owner_address`,
      { replacements: { assetId }, type: QueryTypes.SELECT },
    )) as { owner: string }[];
  /** one step of an as-found writer: find the asset's row ... */
  const findRow = () => AssetAsEthAccount.findOne({ where: { assetId } });
  /** ... then insert one (as the range sync and updateOrCreateAssetEthAccount did) */
  const insertRow = (ownerAddress: string) =>
    AssetAsEthAccount.create({ id: randomUUID(), assetId, ownerAddress, quantity: '1', contractId });

  beforeAll(async () => {
    sequelize = await connectTestDb();
    // only the owner-row writer is used: the DAO without its other dependencies
    dao = Object.create(AssetDao.prototype) as AssetDao;
    (dao as any).assetAsEthAccountRepository = AssetAsEthAccount;
    (dao as any).logger = { debug: () => undefined, log: () => undefined, warn: () => undefined, error: () => undefined };
    const [asset] = (await sequelize.query(
      `SELECT a.id, a.contract_id AS "contractId" FROM asset a JOIN contract c ON c.id = a.contract_id
        WHERE upper(c.schema_name) = 'ERC721'
          AND NOT EXISTS (SELECT 1 FROM seaport_order_asset soa WHERE soa.asset_id = a.id)
        ORDER BY a.token_id DESC LIMIT 1`,
      { type: QueryTypes.SELECT },
    )) as { id: string; contractId: string }[];
    if (!asset) throw new Error('no ERC-721 asset without orders (run against the e2e stack)');
    assetId = asset.id;
    contractId = asset.contractId;
    saved = (await sequelize.query(`SELECT * FROM asset_as_eth_account WHERE asset_id = :assetId`, {
      replacements: { assetId },
      type: QueryTypes.SELECT,
    })) as Record<string, unknown>[];
  });

  afterEach(async () => {
    await sequelize.query(`DELETE FROM asset_as_eth_account WHERE asset_id = :assetId`, { replacements: { assetId } });
  });

  afterAll(async () => {
    for (const row of saved) {
      await sequelize.query(
        `INSERT INTO asset_as_eth_account (id, asset_id, quantity, owner_address, contract_id, created_at, updated_at)
         VALUES (:id, :asset_id, :quantity, :owner_address, :contract_id, :created_at, :updated_at)`,
        { replacements: row },
      );
    }
    await sequelize.close();
  });

  it('two writers that both found no row (range sync read A, poller read B): at most one owner row', async () => {
    await sequelize.query(`DELETE FROM asset_as_eth_account WHERE asset_id = :assetId`, { replacements: { assetId } });
    // the deterministic interleaving of the review: both look first ...
    expect(await findRow()).toBeNull();
    expect(await findRow()).toBeNull();
    // ... the poller inserts the new owner, then the range sync its older read
    await insertRow(B);
    const second = await insertRow(A).then(
      () => 'inserted',
      (error) => `${error?.parent?.code ?? error?.name}`,
    );
    const rows = await ownerRows();
    console.log(`S3 interleaving: second insert -> ${second}; owner rows: ${rows.map((r) => r.owner).join(', ')}`);
    // the database itself refuses a second owner row of an ERC-721 token
    expect(second).toBe('23505');
    expect(rows).toEqual([{ owner: B }]);
  });

  it('a matching range read protects an unversioned owner against stale imports', async () => {
    await insertRow(A);
    expect(await dao.erc721OwnerReadBlock(assetId)).toBeNull();
    expect(await dao.replaceErc721Owner(assetId, A, contractId, 123)).toBe(true);
    expect(await dao.erc721OwnerReadBlock(assetId)).toBe(123);
    expect(await dao.replaceErc721Owner(assetId, B, contractId, null)).toBe(false);
    expect(await dao.replaceErc721Owner(assetId, B, contractId, 122)).toBe(false);
    expect(await ownerRows()).toEqual([{ owner: A }]);
  });

  it('the one writer: the newer read wins whatever the order of the writes; never a second row', async () => {
    // the poller writes B read at 101, then the range sync its read of A at 100: kept B
    expect(await dao.replaceErc721Owner(assetId, B, contractId, 101)).toBe(true);
    expect(await dao.replaceErc721Owner(assetId, A, contractId, 100)).toBe(false);
    expect(await ownerRows()).toEqual([{ owner: B }]);
    // a transfer back to A, read at 102: replaced in place (as found: a unique violation, parked)
    expect(await dao.replaceErc721Owner(assetId, A, contractId, 102)).toBe(true);
    expect(await ownerRows()).toEqual([{ owner: A }]);
    // a write that does not know its block (a provider answer) never replaces a chain read
    expect(await dao.replaceErc721Owner(assetId, B, contractId, null)).toBe(false);
    expect(await ownerRows()).toEqual([{ owner: A }]);
  });

  it('a row of unknown age (written before the migration) is replaced by any chain read', async () => {
    await insertRow(A);
    expect(await dao.replaceErc721Owner(assetId, B, contractId, 5)).toBe(true);
    expect(await ownerRows()).toEqual([{ owner: B }]);
  });

  it('two concurrent writers: one row, the newer read', async () => {
    await Promise.all([
      dao.replaceErc721Owner(assetId, A, contractId, 200),
      dao.replaceErc721Owner(assetId, B, contractId, 201),
      dao.replaceErc721Owner(assetId, A, contractId, 199),
    ]);
    expect(await ownerRows()).toEqual([{ owner: B }]);
  });
});
