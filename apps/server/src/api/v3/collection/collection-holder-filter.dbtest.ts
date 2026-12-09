import { randomUUID } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import {
  Account,
  Asset,
  AssetAsEthAccount,
  Collection,
  Contract,
  Wallet,
} from '@/model/entities';
import { connectTestDb } from '@/test-support/db';
import { CollectionService } from './collection.service';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/**
 * Review 4, U12: `GET collections?holderUsername=` built its filter with the
 * STRING key `'$or'`, which Sequelize (no operator aliases) takes for a
 * column: every request with a known username answered 500 (seen on the
 * e2e stack running the baseline: `GET api/v3/collections?holderUsername=burn_address`
 * -> 500). Now `[Op.or]`; a holder of nothing gets an empty page.
 */
describe('collections?holderUsername= (U12)', () => {
  let sequelize: Sequelize;
  let username: string;
  let walletAddress: string;
  let holdingId: string | undefined;
  let takenOver: { id: string; owner: string } | undefined;
  let held: { assetId: string; contractAddress: string; chainId: number; shortName: string };

  const service = () =>
    Object.assign(Object.create(CollectionService.prototype), {
      logger: { debug: () => 0, error: () => 0, warn: () => 0, log: () => 0 },
      accountRepository: Account,
      assetAsEthAccountRepository: AssetAsEthAccount,
      contractRepository: Contract,
      collectionRepository: Collection,
      libsService: { findChainShortNameByChainId: async () => held.shortName },
      getCacheTotalOwnersByCollectionId: async () => 0,
      getCacheTotalItemsByCollectionId: async () => 0,
    }) as CollectionService;

  beforeAll(async () => {
    sequelize = await connectTestDb();
    void [Asset, Wallet];
    const [account] = (await sequelize.query(
      `SELECT a.username, w.address
         FROM user_accounts a JOIN user_wallets w ON w.account_id = a.id
        WHERE a.username IS NOT NULL AND w.deleted_at IS NULL
        LIMIT 1`,
      { type: QueryTypes.SELECT },
    )) as { username: string; address: string }[];
    username = account.username;
    walletAddress = account.address;
    [held] = (await sequelize.query(
      `SELECT a.id AS "assetId", c.contract_address AS "contractAddress",
              c.chain_id AS "chainId", c.chain_short_name AS "shortName"
         FROM asset a
         JOIN contract ct ON ct.id = a.contract_id
         JOIN collections c ON c.contract_address = lower(convert_from(ct.address, 'utf8'))
          AND c.chain_id = a.chain_id
        WHERE NOT EXISTS (SELECT 1 FROM asset_as_eth_account h
                           WHERE h.asset_id = a.id AND h.owner_address = :owner)
        LIMIT 1`,
      { replacements: { owner: walletAddress }, type: QueryTypes.SELECT },
    )) as typeof held[];
  });
  afterAll(async () => {
    if (takenOver) {
      await sequelize.query(`UPDATE asset_as_eth_account SET owner_address = :owner WHERE id = :id`, {
        replacements: takenOver,
      });
    }
    if (holdingId) {
      await sequelize.query(`DELETE FROM asset_as_eth_account WHERE id = :id`, {
        replacements: { id: holdingId },
      });
    }
    await sequelize.close();
  });

  it('a user holding nothing: an empty page, no error', async () => {
    const before = (await sequelize.query(
      `SELECT count(*)::int AS n FROM asset_as_eth_account WHERE lower(owner_address) = lower(:owner) AND quantity <> '0'`,
      { replacements: { owner: walletAddress }, type: QueryTypes.SELECT },
    )) as { n: number }[];
    if (before[0].n > 0) return; // the fixture user holds something: covered below
    const { rows, count } = await service().getCollectionsByQuery({
      holderUsername: username,
      limit: 10,
      page: 1,
    } as any);
    expect(rows).toEqual([]);
    expect(count).toBe(0);
  });

  it("lists the collection of a token the user holds", async () => {
    // review 9 S3: an ERC-721 asset has at most one owner row (the one-owner
    // index refuses a second): the user takes over the existing row (restored
    // after), otherwise a row is added
    const [owned] = (await sequelize.query(
      `SELECT id, owner_address AS owner FROM asset_as_eth_account WHERE asset_id = :assetId AND erc721`,
      { replacements: { assetId: held.assetId }, type: QueryTypes.SELECT },
    )) as { id: string; owner: string }[];
    if (owned) {
      takenOver = owned;
      await sequelize.query(`UPDATE asset_as_eth_account SET owner_address = :owner WHERE id = :id`, {
        replacements: { id: owned.id, owner: walletAddress },
      });
    } else {
      holdingId = randomUUID();
      await sequelize.query(
        `INSERT INTO asset_as_eth_account (id, asset_id, quantity, owner_address)
         VALUES (:id, :assetId, '1', :owner)`,
        { replacements: { id: holdingId, assetId: held.assetId, owner: walletAddress } },
      );
    }
    const { rows } = await service().getCollectionsByQuery({
      holderUsername: username,
      limit: 30,
      page: 1,
    } as any);
    expect(rows.map((r: any) => r.contractAddress)).toContain(held.contractAddress);
  });
});
