/**
 * Review 6, X8 (trait.service, coordinator-applied handoff H5): NFT trait
 * values are token metadata - anybody who deploys a contract writes them. A
 * trait whose display type says `number` but whose value is `abc` made the
 * collection's numeric range filter fail (a 500 on the asset list filtered by
 * that trait). Red: the FORMER statement (kept verbatim) raises on such a
 * row. Green: TraitService.getAssetIdsByTraits (now through
 * core/dao/castable.ts decimalOfTextSql) answers the assets in range and
 * leaves the junk value out.
 */
import { randomBytes, randomUUID } from 'crypto';
import { QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { connectTestDb, findUnusedAsset } from '@/test-support/db';
import { TraitService } from '@/api/v3/trait/trait.service';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

describe("X8: a `number` trait whose value is 'abc'", () => {
  let sequelize: Sequelize;
  let assetId: string;
  let collectionId: string;
  const traitType = `X8Level-${randomBytes(4).toString('hex')}`;

  beforeAll(async () => {
    sequelize = await connectTestDb();
    const asset = await findUnusedAsset(sequelize);
    assetId = asset.assetId;
    const [row] = (await sequelize.query(
      `SELECT collection_id AS "collectionId" FROM asset_extra WHERE asset_id = :assetId`,
      { replacements: { assetId }, type: QueryTypes.SELECT },
    )) as { collectionId: string }[];
    collectionId = row.collectionId;
    for (const value of ['5', 'abc']) {
      await sequelize.query(
        `INSERT INTO asset_traits (id, asset_id, collection_id, trait_type, display_type, value)
         VALUES (:id, :assetId, :collectionId, :traitType, 'number', :value)`,
        { replacements: { id: randomUUID(), assetId, collectionId, traitType, value } },
      );
    }
  });

  afterAll(async () => {
    await sequelize.query(`DELETE FROM asset_traits WHERE trait_type = :traitType`, {
      replacements: { traitType },
    });
    await sequelize.close();
  });

  it('the former range statement raises on it', async () => {
    const former = `
                SELECT asset_id
                FROM asset_traits
                WHERE collection_id = :collectionId
                    AND trait_type = :traitType
                    AND value::NUMERIC(78) >= :minValue
                    AND value::NUMERIC(78) <= :maxValue
                LIMIT 10`;
    let error = '';
    try {
      await sequelize.query(former, {
        replacements: { collectionId, traitType, minValue: '1', maxValue: '10' },
        type: QueryTypes.SELECT,
      });
    } catch (e) {
      error = `${(e as Error).message}`;
    }
    expect(error).toMatch(/invalid input syntax for type numeric/);
  });

  it('getAssetIdsByTraits answers the asset in range, without an error', async () => {
    const service = Object.assign(Object.create(TraitService.prototype), {
      logger: { debug: () => 0, error: () => 0, warn: () => 0, log: () => 0 },
      sequelizeInstance: sequelize,
    }) as TraitService;
    const ids = await service.getAssetIdsByTraits({
      collectionId,
      traits: [
        { traitType, value: '1' },
        { traitType, value: '10' },
      ],
    } as never);
    expect(ids).toContain(assetId);
  });
});
