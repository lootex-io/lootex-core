import { BadRequestException, Injectable, Inject, Logger } from '@nestjs/common';
import { isTraitQuery } from '@/common/validators/query-shapes';
import { sqlParam } from '@/common/utils/sql';
import { literal, Op, QueryTypes } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { AssetTraits, Collection } from '@/model/entities';
import { GetTraitDTO, GetTraitsListDTO, GetTraitsTFDTO } from './trait.dto';
import {
  GetAssetIdsByTrait,
  TraitQuery,
  ThirdPartyAttribute,
} from './trait.interface';
import { groupBy } from 'ramda';
import { Literal } from 'sequelize/types/utils';
import { ProviderTokens } from '@/model/providers';
import { InjectModel } from '@nestjs/sequelize';
import { Promise as promise } from 'bluebird';
import * as _ from 'lodash';
import { TraitDao } from '@/core/dao/trait-dao';
import { decimalOfTextSql } from '@/core/dao/castable';

// X8 (review 6): trait values are token metadata (anybody's data); a value that
// is not a number gives NULL instead of failing the collection's query.
const N17 = { precision: 78, scale: 17 };
const N0 = { precision: 78, scale: 0 };
const VALUE_N17_SQL = decimalOfTextSql('value', N17);
const VALUE_N0_SQL = decimalOfTextSql('value', N0);
const AT_VALUE_N0_SQL = decimalOfTextSql('at.value', N0);
const VALUE_NUMERIC_SQL = decimalOfTextSql('value', 'numeric');
const ATTR_VALUE_N17_SQL = decimalOfTextSql(`(attr->>'value')`, N17);

/**
 * B4 (review 3): a trait filter loads at most this many asset ids per trait
 * group (they become an IN list of the paged asset query); a filter that
 * matches more is cut to these.
 */
export const TRAIT_ASSET_IDS_MAX = 5000;

@Injectable()
export class TraitService {
  protected readonly logger = new Logger(TraitService.name);

  constructor(
    @Inject(ProviderTokens.Sequelize)
    private readonly sequelizeInstance: Sequelize,

    @InjectModel(AssetTraits)
    private readonly assetTraitsRepository: typeof AssetTraits,

    @InjectModel(Collection)
    private readonly collectionRepository: typeof Collection,
  ) {
    // same dependencies; built here so that every module that provides
    // TraitService keeps working without also providing TraitDao
    this.traitDao = new TraitDao(
      sequelizeInstance,
      assetTraitsRepository,
      collectionRepository,
    );
  }

  private readonly traitDao: TraitDao;

  async updateAssetsTraits(
    assets: {
      assetId: string;
      collectionId: string;
      traits: ThirdPartyAttribute[];
    }[],
  ) {
    // review 4, U6 (W3 handoff 7): TraitDao's bounded writer; the copy here
    // had no cap and logged every trait
    return this.traitDao.updateAssetsTraits(assets);
  }

  async getTraitsByCollection(getCollectionTraitsDto: GetTraitsListDTO) {
    if (
      !getCollectionTraitsDto.collectionId &&
      !getCollectionTraitsDto.collectionSlug
    ) {
      return {
        traits: {},
      };
    }

    let collectionId = getCollectionTraitsDto.collectionId;
    if (!collectionId) {
      collectionId = (
        await this.collectionRepository.findOne({
          attributes: ['id'],
          where: {
            slug: getCollectionTraitsDto.collectionSlug,
          },
        })
      )?.id;
    }

    if (!collectionId) {
      return {
        traits: {},
      };
    }

    const strTraitsList = (await this.sequelizeInstance.query(
      `
      SELECT
        "trait_type" AS "traitType",
        "display_type" AS "displayType",
        "rarity_percent" AS "rarityPercent",
        "value", COUNT("value") AS "countValue"
      FROM "asset_traits" AS "AssetTraits"
      WHERE "AssetTraits"."collection_id" = :collectionId
        AND "AssetTraits"."trait_type" != ''
        AND "AssetTraits".display_type NOT IN ('number', 'date')
      GROUP BY "traitType", "displayType", "value", "rarity_percent"
      ORDER BY "traitType" ASC, "countValue" DESC, "AssetTraits"."value" ASC; 
    `,
      {
        replacements: {
          collectionId,
        },
        type: QueryTypes.SELECT,
      },
    )) as any as {
      traitType: string;
      displayType: string;
      rarityPercent: string;
      value: string;
      countValue: string;
    }[];

    const numTraitsList = (await this.sequelizeInstance.query(
      `
      SELECT
        "trait_type" AS "traitType",
        "display_type" AS "displayType",
        MIN(${VALUE_N17_SQL}),
        MAX(${VALUE_N17_SQL})
      FROM "asset_traits" AS "AssetTraits"
      WHERE "AssetTraits"."collection_id" = :collectionId
        AND "AssetTraits"."trait_type" != ''
        AND "AssetTraits".display_type IN ('number', 'date')
      GROUP BY "traitType", "displayType"
      ORDER BY "traitType" ASC;
    `,
      {
        replacements: {
          collectionId,
        },
        type: QueryTypes.SELECT,
      },
    )) as any as {
      traitType: string;
      displayType: string;
      min: string;
      max: string;
    }[];

    const strTraitsGroup = groupBy((traits) => {
      return traits.traitType;
    }, strTraitsList);
    const numTraitsGroup = groupBy((traits) => {
      return traits.traitType;
    }, numTraitsList);

    const traits = {};

    // "Accessories": {
    //     "No": 216,
    //     "Beanie Red": 30,
    //     "Collar": 28,
    //     "Crown": 18...
    // },
    // "BG": {
    //     "Plain Blue": 70,
    //     "Plain Green": 70,
    //     "Plain Grey": 70,
    //     "Plain Light Blue": 70,
    //     "Plain Sand": 70...
    // },
    // "Body": {
    //     "Body 1": 268,
    //     "Body 2": 172,
    //     "Special Body": 50,
    //     "Abominable Snowman": 2,
    //     "Big Cat": 2...
    // },
    for (const [key, value] of Object.entries(strTraitsGroup)) {
      traits[key] = {};
      const tmp = value.map((trait) => {
        return {
          [trait['value']]: {
            count: +trait['countValue'],
            rarityPercent: +trait['rarityPercent'],
          },
        };
      });

      const res = {};
      Object.assign(res, ...tmp);
      Object.assign(traits[key], res);
    }

    for (const [key, value] of Object.entries(numTraitsGroup)) {
      traits[key] = {};
      const tmp = value.map((trait) => {
        return {
          ['min']: +trait['min'],
          ['max']: +trait['max'],
        };
      });

      const res = {};
      Object.assign(res, ...tmp);
      Object.assign(traits[key], res);
    }

    return {
      traits,
    };
  }

  async getTraitsByCollectionUserOwned(
    getCollectionTraitsDto: GetTraitsListDTO,
  ) {
    // review 4 (W8): owner_address rows are lower case; no owner = nothing
    // owned (the query used to run with an unbound replacement: a 500)
    const ownerAddresses = [
      ...new Set(
        (getCollectionTraitsDto.ownerAddresses ?? []).map((address) =>
          `${address}`.toLowerCase(),
        ),
      ),
    ];
    if (
      ownerAddresses.length === 0 ||
      (!getCollectionTraitsDto.collectionId &&
        !getCollectionTraitsDto.collectionSlug)
    ) {
      return {
        traits: {},
      };
    }

    let collectionId = getCollectionTraitsDto.collectionId;
    if (!collectionId) {
      collectionId = (
        await this.collectionRepository.findOne({
          attributes: ['id'],
          where: {
            slug: getCollectionTraitsDto.collectionSlug,
          },
        })
      )?.id;
    }

    if (!collectionId) {
      return {
        traits: {},
      };
    }

    const strTraitsList = (await this.sequelizeInstance.query(
      `
      SELECT
        "trait_type" AS "traitType",
        "display_type" AS "displayType",
        "value",
        "rarity_percent" AS "rarityPercent",
        COUNT("value") AS "countValue"
      FROM "asset_traits" AS "AssetTraits"
      LEFT JOIN "asset_as_eth_account" AS "AssetAsEthAccount" ON "AssetTraits"."asset_id" = "AssetAsEthAccount"."asset_id"
      WHERE "AssetTraits"."collection_id" = :collectionId
        AND "AssetTraits"."trait_type" != ''
        AND "AssetTraits".display_type NOT IN ('number', 'date')
        AND "AssetAsEthAccount"."owner_address" IN (:ownerAddresses)
        AND "AssetAsEthAccount"."quantity" != '0'
      GROUP BY "traitType", "displayType", "value", "rarity_percent"
      ORDER BY "traitType" ASC, "countValue" DESC, "AssetTraits"."value" ASC; 
    `,
      {
        replacements: {
          collectionId,
          ownerAddresses,
        },
        type: QueryTypes.SELECT,
      },
    )) as any as {
      traitType: string;
      displayType: string;
      value: string;
      countValue: string;
    }[];

    const numTraitsList = (await this.sequelizeInstance.query(
      `
      SELECT "trait_type" AS "traitType", "display_type" AS "displayType", MIN(${VALUE_N17_SQL}), MAX(${VALUE_N17_SQL})
      FROM "asset_traits" AS "AssetTraits"
      LEFT JOIN "asset_as_eth_account" AS "AssetAsEthAccount" ON "AssetTraits"."asset_id" = "AssetAsEthAccount"."asset_id"
      WHERE "AssetTraits"."collection_id" = :collectionId
        AND "AssetTraits"."trait_type" != ''
        AND "AssetTraits".display_type IN ('number', 'date')
        AND "AssetAsEthAccount"."owner_address" IN (:ownerAddresses)
        AND "AssetAsEthAccount"."quantity" != '0'
      GROUP BY "traitType", "displayType"
      ORDER BY "traitType" ASC;
    `,
      {
        replacements: {
          collectionId,
          ownerAddresses,
        },
        type: QueryTypes.SELECT,
      },
    )) as any as {
      traitType: string;
      displayType: string;
      min: string;
      max: string;
    }[];

    const strTraitsGroup = groupBy((traits) => {
      return traits.traitType;
    }, strTraitsList);
    const numTraitsGroup = groupBy((traits) => {
      return traits.traitType;
    }, numTraitsList);

    const traits = {};

    // "Accessories": {
    //     "No": 216,
    //     "Beanie Red": 30,
    //     "Collar": 28,
    //     "Crown": 18...
    // },
    // "BG": {
    //     "Plain Blue": 70,
    //     "Plain Green": 70,
    //     "Plain Grey": 70,
    //     "Plain Light Blue": 70,
    //     "Plain Sand": 70...
    // },
    // "Body": {
    //     "Body 1": 268,
    //     "Body 2": 172,
    //     "Special Body": 50,
    //     "Abominable Snowman": 2,
    //     "Big Cat": 2...
    // },
    for (const [key, value] of Object.entries(strTraitsGroup)) {
      traits[key] = {};
      const tmp = value.map((trait) => {
        return {
          [trait['value']]: {
            count: +trait['countValue'],
            rarityPercent: +trait['rarityPercent'],
          },
        };
      });

      const res = {};
      Object.assign(res, ...tmp);
      Object.assign(traits[key], res);
    }

    for (const [key, value] of Object.entries(numTraitsGroup)) {
      traits[key] = {};
      const tmp = value.map((trait) => {
        return {
          ['min']: +trait['min'],
          ['max']: +trait['max'],
        };
      });

      const res = {};
      Object.assign(res, ...tmp);
      Object.assign(traits[key], res);
    }

    return {
      traits,
    };
  }

  /**
   * Get asset ids by traits
   * @param collectionId id or slug must have one
   * @param collectionSlug
   * @param traits traits
   * @returns asset ids
   */
  async getAssetIdsByTraits(query: GetAssetIdsByTrait): Promise<string[]> {
    let collectionId: string = null;
    if (query.collectionId) {
      collectionId = query.collectionId;
    } else if (query.collectionSlug) {
      collectionId = (
        await this.collectionRepository.findOne({
          attributes: ['id'],
          where: {
            slug: query.collectionSlug,
          },
        })
      )?.id;
    }

    const groupedTraits = groupBy((trait) => {
      return trait.traitType;
    }, query.traits);

    const asset2D: string[][] = [];
    const exactMatchTraits: { traitType: string; values: string[] }[] = [];

    await promise.map(
      Object.keys(groupedTraits),
      async (key) => {
        let isRangeQuery = false;
        if (groupedTraits[key].length === 2) {
          const displayType = (await this.sequelizeInstance.query(
            `SELECT DISTINCT(display_type)
            FROM asset_traits
            WHERE collection_id = :collectionId
                AND trait_type = :traitType`,
            {
              replacements: {
                collectionId,
                traitType: groupedTraits[key][0].traitType,
              },
              type: QueryTypes.SELECT,
            },
          )) as any as { display_type: string }[];

          if (
            displayType.length > 0 &&
            displayType[0].display_type === 'number'
          ) {
            isRangeQuery = true;
            const assetIds = (
              (await this.sequelizeInstance.query(
                `
                SELECT asset_id
                FROM asset_traits
                WHERE collection_id = :collectionId
                    AND trait_type = :traitType
                    AND ${VALUE_N0_SQL} >= :minValue
                    AND ${VALUE_N0_SQL} <= :maxValue
                LIMIT :idLimit
                `,
                {
                  replacements: {
                    idLimit: TRAIT_ASSET_IDS_MAX,
                    collectionId,
                    traitType: groupedTraits[key][0].traitType,
                    minValue: groupedTraits[key][0].value,
                    maxValue: groupedTraits[key][1].value,
                  },
                  type: QueryTypes.SELECT,
                },
              )) as any as { asset_id: string }[]
            ).map((asset) => asset.asset_id);
            asset2D.push(assetIds);
          }
        }

        if (!isRangeQuery) {
          exactMatchTraits.push({
            traitType: key,
            values: groupedTraits[key].map((trait) => trait.value),
          });
        }
      },
      { concurrency: 5 },
    );

    if (exactMatchTraits.length > 0) {
      const whereClauses: string[] = [];
      const replacements: any = { collectionId, idLimit: TRAIT_ASSET_IDS_MAX };

      whereClauses.push('"AssetExtra"."collection_id" = :collectionId');

      exactMatchTraits.forEach((traitGroup, index) => {
        const orClauses: string[] = [];
        traitGroup.values.forEach((val, valIndex) => {
          const paramSql = sqlParam('trait_', index, valIndex);
          // Construct JSONB containment query
          // traits @> '[{"trait_type": "Type", "value": "Value"}]'
          const jsonValue = JSON.stringify([
            { trait_type: traitGroup.traitType, value: val },
          ]);
          orClauses.push(`"Asset"."traits" @> :${paramSql}`);
          replacements[paramSql] = jsonValue;
        });
        whereClauses.push(`(${orClauses.join(' OR ')})`);
      });

      const sql = `
        SELECT "Asset"."id"
        FROM "asset" AS "Asset"
        INNER JOIN "asset_extra" AS "AssetExtra" ON "Asset"."id" = "AssetExtra"."asset_id"
        WHERE ${whereClauses.join(' AND ')}
        LIMIT :idLimit
      `;

      const result = (await this.sequelizeInstance.query(sql, {
        replacements,
        type: QueryTypes.SELECT,
      })) as any as { id: string }[];

      asset2D.push(result.map((r) => r.id));
    }

    const assetIds = _.intersection(...asset2D);

    return assetIds;
  }

  /**
   * Refactored method to return SQL conditions for filtering assets by traits.
   * This allows ExploreService to use efficient EXISTS subqueries or JOINs.
   */
  async getTraitsQueryOptions(query: GetAssetIdsByTrait): Promise<{
    whereClauses: string[];
    replacements: any;
    joins: string[];
  }> {
    let collectionId: string = null;
    let collection: Collection = null;

    if (query.collectionId) {
      collectionId = query.collectionId;
      collection = await this.collectionRepository.findByPk(collectionId);
    } else if (query.collectionSlug) {
      collection = await this.collectionRepository.findOne({
        where: {
          slug: query.collectionSlug,
        },
      });
      collectionId = collection?.id;
    }

    if (!collection) {
      return { whereClauses: ['1=0'], replacements: {}, joins: [] };
    }

    // Get contract_id from contract table using address and chainId
    const contract = (await this.sequelizeInstance.query(
      `SELECT id FROM contract WHERE address = :address AND chain_id = :chainId`,
      {
        replacements: {
          address: collection.contractAddress,
          chainId: collection.chainId,
        },
        type: QueryTypes.SELECT,
        plain: true,
      },
    )) as { id: string };

    if (!contract) {
      return { whereClauses: ['1=0'], replacements: {}, joins: [] };
    }

    const contractId = contract.id;
    const groupedTraits = groupBy((trait) => {
      return trait.traitType;
    }, query.traits);

    const whereClauses: string[] = [];
    const replacements: any = { contractId };
    const joins: string[] = [];

    await promise.map(
      Object.keys(groupedTraits),
      async (key, index) => {
        let isRangeQuery = false;
        // Check if Number trait (for range query)
        if (groupedTraits[key].length === 2) {
          const displayType = (await this.sequelizeInstance.query(
            `SELECT DISTINCT(display_type)
            FROM asset_traits
            WHERE collection_id = :collectionId
                AND trait_type = :traitType`,
            {
              replacements: {
                collectionId,
                traitType: groupedTraits[key][0].traitType,
              },
              type: QueryTypes.SELECT,
            },
          )) as any as { display_type: string }[];

          if (
            displayType.length > 0 &&
            displayType[0].display_type === 'number'
          ) {
            isRangeQuery = true;
            const traitTypeSql = sqlParam('traitType_range_', index);
            const minSql = sqlParam('min_', index);
            const maxSql = sqlParam('max_', index);
            replacements[traitTypeSql] = groupedTraits[key][0].traitType;
            replacements[minSql] = groupedTraits[key][0].value;
            replacements[maxSql] = groupedTraits[key][1].value;

            whereClauses.push(`
              EXISTS (
                SELECT 1 FROM asset_traits at
                WHERE at.asset_id = ae.asset_id
                  AND at.collection_id = :traitCollectionId
                  AND at.trait_type = :${traitTypeSql}
                  AND ${AT_VALUE_N0_SQL} >= :${minSql}
                  AND ${AT_VALUE_N0_SQL} <= :${maxSql}
              )
            `);
          }
        }

        if (!isRangeQuery) {
          const traitTypeSql = sqlParam('traitType_exact_', index);
          replacements[traitTypeSql] = groupedTraits[key][0].traitType;

          const orClauses: string[] = [];
          groupedTraits[key].forEach((trait, valIndex) => {
            const paramSql = sqlParam('val_', index, valIndex);
            orClauses.push(`at2.value = :${paramSql}`);
            replacements[paramSql] = trait.value;
          });

          whereClauses.push(`
              EXISTS (
                SELECT 1 FROM asset_traits at2
                WHERE at2.asset_id = ae.asset_id
                  AND at2.collection_id = :traitCollectionId
                  AND at2.trait_type = :${traitTypeSql}
                  AND (${orClauses.join(' OR ')})
              )
            `);
        }
      },
      { concurrency: 5 },
    );

    replacements['traitCollectionId'] = collectionId;

    return { whereClauses, replacements, joins };
  }

  /** TraitDao.normalizeTraits (bounded, U6); this used to be an unbounded copy */
  normalizeTraits(traits: any): ThirdPartyAttribute[] {
    return this.traitDao.normalizeTraits(traits);
  }

  // TODO: no longer use
  async getAssetIdsByTraitsTF(query: GetTraitsTFDTO[]) {
    const traitsGroup = groupBy((trait) => {
      return trait.traitType;
    }, query);

    this.logger.debug(traitsGroup);

    if (query.length == 0) return [];

    const unionSql: string[] = [];
    for (const [key, value] of Object.entries(traitsGroup)) {
      let loop = value.length;
      const tmpSql: string[] = [];
      while (loop) {
        if (value[loop - 1].collectionSlug && value[loop - 1].traitType) {
          // reason: https://dba.stackexchange.com/questions/25138/index-max-row-size-error
          tmpSql.push(
            `SELECT UNNEST(asset_id) AS total FROM traits_tf WHERE collection_Slug = ? AND trait_type = ? AND LEFT(value,500) = ? AND value = ?`,
          );
        } else if (
          !value[loop - 1].collectionSlug &&
          value[loop - 1].traitType
        ) {
          tmpSql.push(
            `SELECT UNNEST(asset_id) AS total FROM traits_tf WHERE trait_type = ? AND LEFT(value,500) = ? AND value = ?`,
          );
        } else if (
          value[loop - 1].collectionSlug &&
          !value[loop - 1].traitType
        ) {
          tmpSql.push(
            `SELECT UNNEST(asset_id) AS total FROM traits_tf WHERE collection_Slug = ?`,
          );
        }
        loop--;
      }

      unionSql.push(`(${tmpSql.join(' UNION ')})`);
    }
    const subSql = unionSql.join(' INTERSECT ');

    this.logger.debug(`subSql: ${subSql}`);

    const params = [];
    query.map((q) => {
      q.collectionSlug && params.push(q.collectionSlug);
      q.traitType && params.push(q.traitType);
      q.traitType && params.push(q.value || '');
      // reason: https://dba.stackexchange.com/questions/25138/index-max-row-size-error
      q.traitType && params.push(q.value || '');
    });

    const wholeSql = `SELECT total FROM (${subSql}) t `;

    this.logger.debug(`wholeSql: ${wholeSql}`);

    const tmp = await this.sequelizeInstance.query(wholeSql, {
      replacements: params,
      model: AssetTraits,
      mapToModel: true,
      type: QueryTypes.SELECT,
    });

    const res = tmp.map((t) => {
      return 'TODO: total';
    });

    return res;
  }

  // TODO: no longer use
  async getAllTraitsCntTF(query: GetTraitsTFDTO) {
    this.logger.debug(`getAllTraitsCntTF param: ${query}`);

    const ownerCollectionSlugs = query.ownerAddress
      ? await this.sequelizeInstance.query(
        `
        SELECT slug AS slug
        FROM collections
        WHERE slug IN (
          SELECT CONCAT(b.short_name, ':', encode(address, 'escape'))
          FROM
          contract c
          INNER JOIN blockchain b ON b.chain_id = c.chain_id
          WHERE c.id IN (
            SELECT DISTINCT(contract_id) FROM asset WHERE asset.id IN (
              SELECT aaea.asset_id
              FROM asset_as_eth_account aaea
              WHERE eth_account_id = (SELECT id FROM eth_account WHERE address = :ownerAddress)
            )
          )
        );
      `,
        {
          replacements: {
            // addresses are stored lowercase (migration 202612080043)
            ownerAddress: `${query.ownerAddress}`.toLowerCase(),
          },
          model: Collection,
          mapToModel: true,
          type: QueryTypes.SELECT,
        },
      )
      : [];

    // ownerSlugs came from DB
    // ownerSlugsQuery came from query
    const ownerSlugs = ownerCollectionSlugs?.map((col) => {
      return col.slug;
    });
    const ownerSlugsQuery = query.ownerAddress ?? [];
    const collectionSlugQuery = query.collectionSlug ?? [];
    const collectionSlug = query.collectionSlug ?? [];

    this.logger.debug(`owner collection_slug: ${ownerSlugs}`);
    this.logger.debug(`collection collection_slug: ${collectionSlugQuery}`);

    let computedSlug = [];
    if (collectionSlugQuery.length != 0 && ownerSlugsQuery.length != 0) {
      computedSlug = ownerSlugs.filter((x) => collectionSlug.includes(x));
    } else if (collectionSlugQuery.length == 0 && ownerSlugsQuery.length != 0) {
      computedSlug = ownerSlugs;
    } else if (collectionSlugQuery.length != 0 && ownerSlugsQuery.length == 0) {
      computedSlug = collectionSlug;
    }

    this.logger.debug(`computedSlug: ${computedSlug}`);

    if (computedSlug.length == 0) return {};

    const stringtype = await this.sequelizeInstance.query(
      `
      SELECT trait_type, display_type, value, array_length(asset_id,1) AS cnt
      FROM traits_tf
      WHERE collection_slug IN (:collectionSlug) AND NOT trait_type = '' AND NOT display_type = ANY('{number,boost_number}')
      `,
      {
        replacements: {
          collectionSlug: computedSlug,
        },
        model: AssetTraits,
        mapToModel: true,
        type: QueryTypes.SELECT,
      },
    );

    this.logger.debug(`stringtype: ${stringtype}`);

    const ret = stringtype.map((row: any) => {
      return {
        traitType: row.traitType,
        displayType: row.displayType || '',
        value: row.value,
        count: row.cnt,
      };
    });

    const stringTypeGroup = groupBy((trait) => {
      return trait.traitType;
    }, ret);

    const s = {};
    for (const [key, value] of Object.entries(stringTypeGroup)) {
      s[key] = {};
      const sd = value.map((trait) => {
        return {
          [trait['value']]: trait['count'],
        };
      });

      const r = {};
      Object.assign(r, ...sd);
      Object.assign(s[key], r);
    }

    const integertype = await this.sequelizeInstance.query(
      `
      SELECT trait_type AS "traitType", MAX(${VALUE_NUMERIC_SQL}) as _max_, MIN(${VALUE_NUMERIC_SQL}) AS _min_
      FROM traits_tf
      WHERE collection_slug IN (:collectionSlug) AND NOT trait_type = '' AND NOT value = '' AND display_type = ANY('{number,boost_number}')
      GROUP BY trait_type
      `,
      {
        replacements: {
          collectionSlug: computedSlug,
        },
        type: QueryTypes.SELECT,
      },
    );

    this.logger.debug(`integertype: ${stringtype}`);

    const ret2 = integertype.map((row: any) => {
      return {
        traitType: row.traitType,
        max: row.max,
        min: row.min,
      };
    });

    const integerTypeGroup = groupBy((trait) => {
      return trait.traitType;
    }, ret2);

    const t = {};
    for (const [key, value] of Object.entries(integerTypeGroup)) {
      this.logger.debug(`${key}: ${value}`);
      t[key] = {};
      const to = value.map((trait) => {
        return {
          ['max']: trait['max'],
          ['min']: trait['min'],
        };
      });

      const ato = {};
      Object.assign(ato, ...to);
      Object.assign(t[key], ato);
    }

    return { ...s, ...t };
  }

  // TODO: no longer use
  async getTrait(query: GetTraitDTO) {
    type StringTraitRow = {
      traitType: string;
      displayType?: string;
      value: string;
      valueCount: number;
    };
    type NumberTraitRow = {
      traitType: string;
      displayType?: string;
      valueMin: number;
      valueMax: number;
      valueCount: number;
    };

    const [stringTraitRaw, numberTraitRaw] = (await Promise.all([
      this.sequelizeInstance.query(
        `
          SELECT
          attr->>'traitType' AS "traitType",
          attr->>'displayType' AS "displayType",
          attr->>'value' AS "value",
          COUNT(attr->>'value') AS "valueCount"
          FROM asset a
          CROSS JOIN jsonb_array_elements(a.traits || a.x_traits) AS attr
          INNER JOIN contract c on c.id = a.contract_id
          WHERE a.chain_id = :chainId
          AND c.address = :contractAddress
          AND NOT (attr->>'displayType')::text = ANY('{number,boost_number}')
          GROUP BY
          attr->>'displayType',
          attr->>'traitType',
          attr->>'value'
        `,
        {
          replacements: {
            chainId: query.chainId,
            ...(query.collectionAddress && {
              contractAddress: query.collectionAddress,
            }),
          },
          type: QueryTypes.SELECT,
        },
      ),
      this.sequelizeInstance.query(
        `
          SELECT
          attr->>'traitType' AS "traitType",
          attr->>'displayType' AS "displayType",
          MIN(${ATTR_VALUE_N17_SQL}) AS "valueMin",
          MAX(${ATTR_VALUE_N17_SQL}) AS "valueMax",
          COUNT(attr->>'value') AS "valueCount"
          FROM asset a
          CROSS JOIN jsonb_array_elements(a.traits || a.x_traits) AS attr
          INNER JOIN contract c on c.id = a.contract_id
          WHERE a.chain_id = :chainId
          AND c.address = :contractAddress
          AND (attr->>'displayType')::text = ANY('{number,boost_number}')
          AND (attr ->> 'value') = '' IS NOT TRUE
          GROUP BY
          attr->>'displayType',
          attr->>'traitType'
        `,
        {
          replacements: {
            chainId: query.chainId,
            ...(query.collectionAddress && {
              contractAddress: query.collectionAddress,
            }),
          },
          type: QueryTypes.SELECT,
        },
      ),
    ])) as [StringTraitRow[], NumberTraitRow[]];

    const stringTraitGroup = groupBy((trait) => {
      return trait.traitType;
    }, stringTraitRaw);

    // {
    //   "Attribute": [
    //     {
    //       "valueCount": 227,
    //       "traitType": "Attribute",
    //       "displayType": "",
    //       "value": "Horned Rim Glasses"
    //     },
    //     {
    //       "valueCount": 226,
    //       "traitType": "Attribute",
    //       "displayType": "",
    //       "value": "Classic Shades"
    //     }
    //   ],
    //   "Type": [
    //     {
    //       "valueCount": 1650,
    //       "traitType": "Type",
    //       "displayType": "",
    //       "value": "Female"
    //     },
    //     {
    //       "valueCount": 2621,
    //       "traitType": "Type",
    //       "displayType": "",
    //       "value": "Male"
    //     }
    //   ]
    // }
    // =>
    // {
    //   "Attribute": {
    //       "Horned Rim Glasses": 227,
    //       "Classic Shades": 226,

    //   },
    //   "Type": {
    //       "Female": 1650,
    //       "Male": 2621,
    //   },
    // }
    const stringTrait = Object.keys(stringTraitGroup)
      .map((key) => {
        return {
          [`${key}`]: stringTraitGroup[key]
            .map((value) => {
              return { [`${value.value}`]: value.valueCount };
            })
            .reduce((acc, current) => {
              return Object.assign(acc, current);
            }),
        };
      })
      .reduce((acc, current) => {
        return Object.assign(acc, current);
      });

    const numberTraitGroup = groupBy((trait) => {
      return trait.traitType;
    }, numberTraitRaw);

    // {
    //   "MaticPunk ID": [
    //     {
    //       "valueMin": 1,
    //       "valueMax": 9999,
    //       "valueCount": 4315,
    //       "traitType": "MaticPunk ID",
    //       "displayType": "number"
    //     }
    //   ],
    //   "Punk": [
    //     {
    //       "valueMin": 298,
    //       "valueMax": 9751,
    //       "valueCount": 26,
    //       "traitType": "Punk",
    //       "displayType": "number"
    //     }
    //   ],
    // }
    // =>
    // {
    //   "MaticPunk ID": {
    //       "count": 4315,
    //       "min": 1,
    //       "max": 9999
    //   },
    //   "Punk": {
    //       "count": 26,
    //       "min": 298,
    //       "max": 9751
    //   }
    // }
    const numberTrait = Object.keys(numberTraitGroup)
      .map((key) => {
        return {
          [`${key}`]: numberTraitGroup[key]
            .map((value) => {
              return {
                count: value.valueCount,
                min: value.valueMin,
                max: value.valueMax,
              };
            })
            .reduce((acc, current) => {
              return Object.assign(acc, current);
            }),
        };
      })
      .reduce((acc, current) => {
        return Object.assign(acc, current);
      });

    return { stringTrait, numberTrait };
  }

  // TODO: no longer use
  getParameter(query: TraitQuery): Record<string, string[]> {
    if (!query) return {};
    assertTraitQuery(query);

    let stringTraitLength = 0;
    const stringParamArray = query.stringTraits
      ? Object.keys(query.stringTraits).map((key) => {
        const param = {
          [`stringTraitKey${stringTraitLength}`]: key,
          [`stringTraitValue${stringTraitLength}`]: query.stringTraits[key],
        };
        stringTraitLength++;

        return param;
      })
      : [];

    let numberTraitLength = 0;
    const numberParamArray = query.numberTraits
      ? Object.keys(query.numberTraits).map((key) => {
        const [min, max] = query.numberTraits[key];
        const param = {
          [`numberTraitKey${numberTraitLength}`]: key,
          [`numberTraitMin${numberTraitLength}`]: min,
          [`numberTraitMax${numberTraitLength}`]: max,
        };
        numberTraitLength++;

        return param;
      })
      : [];

    // Array to Object
    // [
    //   {
    //     "stringTraitKey0": "Attribute",
    //     "stringTraitValue0": [
    //       "Purple Hair",
    //       "Eye Patch"
    //     ]
    //   },
    //   {
    //     "stringTraitKey1": "Type",
    //     "stringTraitValue1": "Male"
    //   }
    // ]
    // =>
    // {
    //   stringTraitKey0: 'Attribute',
    //   stringTraitValue0: [ 'Purple Hair', 'Eye Patch' ],
    //   stringTraitKey1: 'Type',
    //   stringTraitValue1: 'Male'
    // }

    const param: Record<string, string[]> = Object.assign(
      {},
      ...stringParamArray,
      ...numberParamArray,
    );

    return param;
  }

  // TODO: no longer use
  getTraitLiteral(query: TraitQuery): Literal {
    if (!query) return literal('');
    assertTraitQuery(query);

    // select id from string_traits
    // where traitType = :stringTraitKey0
    // and value in (:stringTraitValue0)
    // intersect
    // select id from number_traits
    // where traitType = :numberTraitKey0
    // and value between :numberTraitMin0 and :numberTraitMax0
    // (the values are bound by getParameter under the same names)
    const traitClauses: string[] = [];
    Object.keys(query.stringTraits ?? {}).forEach((_, n) => {
      traitClauses.push(`
            select id from string_traits
            where traitType = :${sqlParam('stringTraitKey', n)}
            and value in (:${sqlParam('stringTraitValue', n)})`);
    });
    Object.keys(query.numberTraits ?? {}).forEach((_, n) => {
      traitClauses.push(`
            select id from number_traits
            where traitType = :${sqlParam('numberTraitKey', n)}
            and value between :${sqlParam('numberTraitMin', n)} and :${sqlParam('numberTraitMax', n)}`);
    });
    const traitsSql = traitClauses.join(' intersect');

    return literal(`
      (
        with asset_trait as (
          select a.id,
          attr->>'traitType' as traitType,
          attr->>'displayType' as displayType,
          attr->>'value' as value
          from asset a
          cross join jsonb_array_elements(traits) as attr
          join contract c on a.contract_id = c.id
          where c.address = :contractAddress
          and c.chain_id = :chainId
        ), number_traits as (
          select id, traitType, displayType, ${VALUE_NUMERIC_SQL} AS value
          from asset_trait
          where displayType = ANY('{number,boost_number}')
        ), string_traits as (
          select * from asset_trait
          where NOT displayType = ANY('{number,boost_number}')
        )
        ${traitsSql}
      )
      `);
  }
}

/**
 * Review 8 (Z8): the SQL above is valid only for a filter of the validated
 * shape (a non-empty filter, non-empty value lists for `IN (...)`, exactly
 * [min, max] for `BETWEEN`). The DTO validates it (IsTraitQuery); a caller
 * that skipped the DTO gets a 400 here, never invalid SQL (a 500).
 */
const assertTraitQuery = (query: TraitQuery) => {
  if (!isTraitQuery(query)) {
    throw new BadRequestException('traits must be a non-empty trait filter');
  }
};
