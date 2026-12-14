import { curatedProjects } from '@/common/utils/curated-projects';
import { ConfigService } from '@nestjs/config';
import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import {
  Account,
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  Collection,
  Contract,
  Currency,
  Wallet,
  ACTIVE_USER_WALLETS_SQL, // review 9 S2: raw SQL reads user_wallets only through it
} from '@/model/entities';
import { Op, QueryTypes, where, fn, col, QueryOptions } from 'sequelize';
import { Category } from '@/api/v3/order/order.interface';
import { ProviderTokens } from '@/model/providers';
import * as _ from 'lodash';
import { TraitService } from '@/api/v3/trait/trait.service';
import { ExploreCollectionsByOpt } from '@/api/v3/collection/collection.interface';
import {
  keywordsBaseQueryDTO,
  keywordsAssetsQueryDTO,
} from '@/api/v3/explore/explore.dto';
import { CollectionService } from '@/api/v3/collection/collection.service';
import { Sequelize } from 'sequelize-typescript';
import { InjectModel } from '@nestjs/sequelize';

import sequelize from 'sequelize';
import { BlockStatus } from '@/model/entities/constant-model';
import { Cacheable, getCacheKey } from '@/common/decorator/cacheable.decorator';
import { OrderService } from '../order/order.service';
import { TestnetChainIds } from '@/common/libs/libs.service';
import { ExploreCoreService } from '@/api/v3/explore/explore-core.service';
import { ResponseCacheService } from '@/common/cache/response-cache.service';
import { ethers } from 'ethers';
import { likeLiteral } from '@/api/v3/collection/collection-keyword-search';
import { offerableSql } from '@/core/dao/offerable-order';

/** U4: the collection's stored best collection offer, while offerable */
const collectionOfferOfferableSql = offerableSql('collection_offer_so');

/**
 * Review 6, X23: the stored best-order pointer `column` names no offerable
 * order (NULL, or an order that was closed / quarantined since). The other
 * half of a "sorted by that order's price" union, whose join requires the
 * order to be offerable.
 */
const BEST_SO_OFFERABLE_SQL = offerableSql('best_so');
const withoutOfferableSql = (columnSql: string): string =>
  `NOT EXISTS (SELECT 1 FROM seaport_order best_so WHERE best_so.id = ${columnSql} AND ${BEST_SO_OFFERABLE_SQL})`;
const WITHOUT_BEST_LISTING_SQL = withoutOfferableSql('ae.best_listing_order_id');
const WITHOUT_BEST_OFFER_SQL = withoutOfferableSql('ae.best_offer_order_id');
const BEST_LISTING_OFFERABLE_SQL = offerableSql('l_so');
const BEST_OFFER_OFFERABLE_SQL = offerableSql('o_so');

/** the collection of `ae` has no offerable best collection offer (X23) */
const WITHOUT_COLLECTION_OFFER_SQL = `NOT EXISTS (SELECT 1 FROM collections best_c
  JOIN seaport_order best_so ON best_so.id = best_c.best_collection_offer_order_id
  WHERE best_c.id = ae.collection_id AND ${BEST_SO_OFFERABLE_SQL})`;

/**
 * Review 8 (browser flake of collection-controls step 7): every page of an
 * asset list is read with LIMIT / OFFSET, and the sort keys (price, created
 * at, view count) tie — 50 assets of the e2e collection have 44 distinct
 * `asset_created_at`. Postgres orders tied rows arbitrarily and differently
 * per LIMIT / OFFSET (top-N heapsort), so page 2 repeated a row of page 1
 * and dropped another. The asset id ends every ORDER BY of a paged query:
 * the order is total, pages are disjoint and cover the list.
 */
const ASSET_ID_TIE_BREAK = 'ae.asset_id asc';
export const pagedOrderSql = (sortSql: string[]): string[] =>
  sortSql.some((key) => /^ae\.asset_id\b/i.test(key.trim()))
    ? sortSql
    : [...sortSql, ASSET_ID_TIE_BREAK];
const tieBrokenSql = (sortSql: string[], option: { paging: boolean; counting: boolean }) =>
  option.counting ? sortSql : option.paging || sortSql.length > 0 ? pagedOrderSql(sortSql) : sortSql;

@Injectable()
export class ExploreService {
  protected logger = new Logger(ExploreService.name);

  constructor(
    @InjectModel(Asset)
    private assetRepository: typeof Asset,
    @InjectModel(AssetExtra)
    private assetExtraRepository: typeof AssetExtra,
    @InjectModel(Currency)
    private currencyRepository: typeof Currency,
    @InjectModel(AssetAsEthAccount)
    private assetAsEthAccountRepository: typeof AssetAsEthAccount,
    @InjectModel(Collection)
    private collectionRepository: typeof Collection,
    @InjectModel(Contract)
    private contractRepository: typeof Contract,
    @InjectModel(Account)
    private readonly accountRepository: typeof Account,
    @InjectModel(Wallet)
    private readonly walletRepository: typeof Wallet,

    private exploreCoreService: ExploreCoreService,
    private traitService: TraitService,
    private collectionService: CollectionService,
    private orderService: OrderService,
    private configService: ConfigService,

    @Inject(ProviderTokens.Sequelize)
    private readonly sequelizeInstance: Sequelize,
    // review 7, Y1: counts per query are derived values keyed by request
    // input: the evictable cache store; absent (tests) = cache off
    private readonly responseCache?: ResponseCacheService,
  ) { }

  /**
   * U12: the contract a `0x…` keyword names, or none. Only a well-formed
   * address is looked up (`0x\` cast to bytea was a 500), as bytes of its
   * lowercase or checksummed text (the forms stored in `contract.address`).
   */
  private async contractByKeyword(
    keywords: string,
  ): Promise<{ id: string } | undefined> {
    if (!/^0x[0-9a-f]{40}$/.test(keywords)) {
      return undefined;
    }
    const [contract] = (await this.sequelizeInstance.query(
      `SELECT id FROM contract
        WHERE address IN (convert_to(:lower, 'utf8'), convert_to(:checksum, 'utf8'))
        LIMIT 1`,
      {
        replacements: {
          lower: keywords,
          checksum: ethers.utils.getAddress(keywords),
        },
        type: QueryTypes.SELECT,
      },
    )) as { id: string }[];
    return contract;
  }

  async assets(filter: keywordsAssetsQueryDTO) {
    try {
      const chainId = parseInt(filter.chainId);
      const limit = filter.limit;
      const offset = (filter.page - 1) * filter.limit;

      const idsSql: string[] = [];
      const whereSql: string[] = [];
      const replacements: any = {
        chainId: chainId,
        blockStatus: BlockStatus.BLOCKED,
        limit: limit,
        offset: offset,
        priceMin: filter.priceMin ? Number(filter.priceMin) : undefined,
        priceMax: filter.priceMax ? Number(filter.priceMax) : undefined,
        platformType: filter.platformType,
        walletAddress: filter.walletAddress?.toLowerCase(),
        username: filter.username,
        excludeUsername: filter.excludeUsername,
      };

      // 1. Collection Filter (remain assuming small list, but usually converted to IDs)
      let collectionIds: string[] = [];
      if (filter.collectionSlugs && filter.collectionSlugs.length > 0) {
        const collections = await this.collectionRepository.findAll({
          attributes: ['id', 'contractAddress'],
          where: { slug: filter.collectionSlugs },
        });
        collectionIds = collections.map((e) => e.id);
        if (collectionIds.length === 0) return { rows: [], count: 0 };
        replacements.collectionIds = collectionIds;
      }

      // 2. Traits Filter (Refactored to Subquery with TraitService migration)
      if (
        filter.traits &&
        filter.traits.length > 0 &&
        filter.collectionSlugs?.length === 1
      ) {
        const traitOptions = await this.traitService.getTraitsQueryOptions({
          collectionSlug: filter.collectionSlugs[0],
          traits: filter.traits,
        });

        if (traitOptions.whereClauses.length > 0) {
          // All trait conditions must be met (AND)
          whereSql.push(`(${traitOptions.whereClauses.join(' AND ')})`);
          Object.assign(replacements, traitOptions.replacements);
        } else {
          // Trait options returned empty/invalid (e.g. collection not found), should return empty result
          // But getTraitsQueryOptions currently returns ['1=0'] on failure, so it's safe.
        }
      }

      // 3. Keywords Filter (Refactored to Subquery)
      if (filter.keywords && filter.keywords.length > 0) {
        const keywords = filter.keywords.join(' ').toLowerCase();
        if (keywords.length >= 3 && keywords.startsWith('0x')) {
          const contract = await this.contractByKeyword(keywords);

          if (contract) {
            const contractId = contract.id;
            // Use CTE to leverage "asset" table index (contract_id) instead of scanning asset_extra
            idsSql.push(`select id from asset where contract_id = :keywordContractId`);
            replacements.keywordContractId = contractId;
          } else {
            return { rows: [], count: 0 };
          }
        } else {
          // Prevention: Block short keywords that bypass GIN Index (causing Seq Scan)
          // 保留中文搜尋支援 (中文通常 1-2 字就有意義且選擇性高)
          // 英文/數字若小於 3 字元，LIKE '%xx%' 無法有效利用 Trigram Index
          if (!/[\u4e00-\u9fa5]/.test(keywords) && keywords.length < 3) {
            return { rows: [], count: 0 };
          }

          // Optimize: Use CTE instead of EXISTS for keyword search
          idsSql.push(
            `select id from asset where lower(name) like :keywordsLike`,
          );
          // U20: `%`, `_` and `\` in a keyword are matched literally
          replacements.keywordsLike = `%${likeLiteral(keywords)}%`;
        }
      }

      // 4. Base Filters
      if (chainId) whereSql.push('ae.chain_id = :chainId');
      if (collectionIds.length > 0)
        whereSql.push('ae.collection_id in (:collectionIds)');

      // Removed: if (assetIds.length > 0) whereSql.push('ae.asset_id in (:assetIds)');

      whereSql.push('ae.block != :blockStatus');

      // Optimize: Use CTE instead of EXISTS for walletAddress, username, excludeUsername
      // This leverages the index on asset_as_eth_account(owner_address) where quantity != '0'
      if (filter.walletAddress) {
        idsSql.push(
          `select asset_id as id from asset_as_eth_account where owner_address = :walletAddress and quantity != '0'`,
        );
      }
      if (filter.username) {
        idsSql.push(
          `select aea.asset_id as id from asset_as_eth_account aea 
           inner join ${ACTIVE_USER_WALLETS_SQL} uw on aea.owner_address = uw.address 
           inner join user_accounts ua on uw.account_id = ua.id 
           where ua.username = :username and aea.quantity != '0'`,
        );
      }
      if (filter.excludeUsername) {
        // For exclusion, we still use NOT EXISTS in WHERE clause, but can optimize if needed.
        // Current implementation uses WHERE EXISTS which is correct for "excludeUsername".
        // Wait, the original code used logic: AND EXISTS (... ua.username != :excludeUsername)
        // That logic means "include asset IF it is owned by someone who is NOT excludeUsername".
        // This seems weird if an asset has multiple owners.
        // Assuming the intention is "Exclude assets owned ONLY by excludeUsername" or "Exclude assets owned AT ALL by excludeUsername"?
        // The original SQL was:
        /*
          EXISTS (
            SELECT 1 FROM asset_as_eth_account aaea ... WHERE ... AND ua.username != :excludeUsername
          )
        */
        // This effectively means "Include this asset if it is owned by ANYONE who is NOT the excluded user".
        // If an asset is co-owned by UserA and ExcludedUser, it WILL BE INCLUDED (because of UserA).
        // This logic seems fine to keep as WHERE clause if it's not the main bottleneck.
        // But let's stick to the plan: reduce scanning.

        // Actually, for "exclude", we usually want to filter out assets blocked or from specific bad actors.
        // If the original high latency came from "username=" or "walletAddress=", we focus on those.
        // "excludeUsername" involves a negative filter which is hard to optimize with "idsSql" (intersection).
        // We will keep it as a WHERE clause but optimized if possible.

        whereSql.push(`
          NOT EXISTS (
            SELECT 1
            FROM asset_as_eth_account aaea
            INNER JOIN ${ACTIVE_USER_WALLETS_SQL} uw ON aaea.owner_address = uw.address
            INNER JOIN user_accounts ua ON uw.account_id = ua.id
            WHERE aaea.asset_id = ae.asset_id
              AND ua.username = :excludeUsername
              AND aaea.quantity != '0'
          )
        `);
      }

      if (filter.orderStatus) {
        // LISTING
        if (filter.orderStatus.includes(Category.LISTING)) {
          whereSql.push('ae.best_listing_order_id is not null');
          if (filter.platformType) {
            whereSql.push('ae.best_listing_platform_type = :platformType');
          }
        }

        // BID
        if (filter.orderStatus.includes(Category.OFFER)) {
          whereSql.push('ae.best_offer_order_id is not null');
          if (filter.platformType) {
            whereSql.push('ae.best_offer_platform_type = :platformType');
          }
        }
      }

      if (filter.isVerified) {
        whereSql.push(`c.is_verified = :isVerified`);
        replacements.isVerified = !!filter.isVerified;
      }
      whereSql.push(
        `c.block != :blockStatus`, // 確保 collection 沒有被封鎖
      );

      // 排序
      const orderBySql: string[] = [];
      // Only the curated collection grid prefers existing artwork within
      // a price tie. Keep price primary and the unique id last across pages.
      const preferImages = collectionIds.length === 1 && !filter.walletAddress &&
        filter.sortBy?.[0] === 'bestListPrice' && curatedProjects().length > 0;
      const defaultOrderSql = 'ae.asset_created_at desc';
      if (filter.sortBy && filter.sortBy.length > 0) {
        const sortBy = filter.sortBy[0];
        if (sortBy === 'bestListPrice' || sortBy === '-bestListPrice') {
          // TODO: 改用 asset_extra.best_listing_per_price
          const isDesc = sortBy.startsWith('-');
          // join seaport_order，排序用 o.price，最後補 asset_created_at DESC
          orderBySql.push(
            `ae.best_listing_per_price ${isDesc ? 'DESC' : 'ASC'} NULLS LAST`,
          );
          if (preferImages) orderBySql.push("(nullif(media.image_url, '') is not null) desc");
          orderBySql.push('ae.asset_created_at DESC');
          // 加入價格過濾條件（只對有 listing 的資產有效）
          if (filter.priceMin) {
            whereSql.push('(ae.best_listing_per_price >= :priceMin)');
          }
          if (filter.priceMax) {
            whereSql.push('(ae.best_listing_per_price <= :priceMax)');
          }
        } else if (
          sortBy === 'bestOfferPrice' ||
          sortBy === '-bestOfferPrice'
        ) {
          // TODO: 改用 asset_extra.best_offer_per_price
          const isDesc = sortBy.startsWith('-');
          // 修正：join seaport_order，排序用 o.price
          // 只查詢有 offer 的資產，利用部分索引
          whereSql.push('ae.best_offer_order_id IS NOT NULL');
          orderBySql.push(
            `ae.best_offer_per_price ${isDesc ? 'DESC' : 'ASC'} NULLS LAST`,
          );
          orderBySql.push('ae.asset_created_at DESC');
        } else if (sortBy === 'lastCreatedListingAt')
          orderBySql.push('ae.last_created_listing_at DESC NULLS LAST');
        else if (sortBy === 'viewCount') orderBySql.push('ae.view_count desc');
        else if (sortBy === 'createdAt')
          orderBySql.push('ae.asset_created_at desc');
        else orderBySql.push(defaultOrderSql);
      } else {
        orderBySql.push(defaultOrderSql);
      }

      // 如果排序用 o.price，SQL 需 join seaport_order
      // 改用 asset_extra.best_listing_per_price 跟 asset_extra.best_offer_per_price，就不需要 join
      let joinSql = '';
      let cteSql = '';
      if (idsSql.length > 0) {
        cteSql = `with ids as (${idsSql.join(' intersect ')}) `;
        joinSql += ` inner join ids on ids.id = ae.asset_id `;
      }

      joinSql += ` inner join collections c on c.id = ae.collection_id`; // 為了 collections.block

      let mediaJoinSql = '';
      if (preferImages) mediaJoinSql = 'left join asset media on media.id = ae.asset_id';
      const orderByListSql = pagedOrderSql(orderBySql);
      const sql = `${cteSql}select ae.asset_id as id from asset_extra ae ${joinSql} ${mediaJoinSql} where ${whereSql.join(' and ')} order by ${orderByListSql.join(',')} limit :limit offset :offset`;

      const sqlOption = {
        replacements: replacements,
        type: QueryTypes.SELECT,
      };

      const assetIdsRes = await this.sequelizeInstance.query(sql, sqlOption);
      const ids = (assetIdsRes as any[]).map((e) => e.id);
      if (ids.length === 0) return { rows: [], count: 0 };

      // 3. 批次查詢詳細資料
      const rows = await this.exploreCoreService.findAssetsByIds(ids);
      // count
      let count = 10000;
      if (
        !!filter.isCount &&
        (filter.username ||
          filter.walletAddress ||
          filter.collectionSlugs?.length > 0 ||
          (filter.keywords && filter.keywords.length > 0))
      ) {
        const countSql = `${cteSql}select count(*) as count from asset_extra ae ${joinSql} where ${whereSql.join(' and ')}`;
        const countRes = await this.sequelizeInstance.query(
          countSql,
          sqlOption,
        );
        count = parseInt((countRes as any)[0].count, 10);
      }
      return { rows, count };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  async assetsTest(filter: keywordsAssetsQueryDTO) {
    try {
      const chainId = parseInt(filter.chainId);
      const limit = filter.limit;
      const offset = (filter.page - 1) * filter.limit;

      const idsSql: string[] = [];
      const joinsSql: string[] = [];
      const whereSql: string[] = [];
      if (chainId) whereSql.push('ae.chain_id = :chainId');
      // production block Mumbai testnet
      if (this.configService.get('NODE_ENV') == 'production') {
        whereSql.push(`NOT (ae.chain_id = ANY (ARRAY[:testnetChainIds]::int[]))`);
      }
      const assetIds: string[] = [];
      const collectionIds: string[] = [];
      const contractIds: string[] = [];

      // order
      const orderJoinsSql: string[] = [];
      const orderWhereSql: string[] = [];
      let orderStatusListing = false;
      let orderStatusOffer = false;
      let orderStatusCollectionOffer = false;

      const emptyRes = { rows: [], count: 0 };
      let keywordContractId: string | undefined;

      if (filter.orderStatus) {
        const orderStatus = filter.orderStatus.toString();

        // LISTING
        if (filter.orderStatus.includes(Category.LISTING)) {
          orderStatusListing = true;

          if (filter.priceSymbol) {
            orderWhereSql.push(`ae.best_listing_symbol = :priceSymbol`);
          }
          if (filter.platformType) {
            orderWhereSql.push('ae.best_listing_platform_type = :platformType');
          }

          if (filter.priceMin && filter.priceMax) {
            orderWhereSql.push('ae.best_listing_per_price >= :priceMin');
            orderWhereSql.push('ae.best_listing_per_price <= :priceMax');
          } else if (filter.priceMin) {
            orderWhereSql.push('ae.best_listing_per_price >= :priceMin');
          } else if (filter.priceMax) {
            orderWhereSql.push('ae.best_listing_per_price <= :priceMax');
          }
        }

        // OFFER
        if (filter.orderStatus.includes(Category.OFFER)) {
          orderStatusOffer = true;

          if (filter.priceSymbol) {
            orderWhereSql.push(`ae.best_offer_symbol = :priceSymbol`);
          }
          if (filter.platformType) {
            orderWhereSql.push('ae.best_offer_platform_type = :platformType');
          }

          if (filter.priceMin && filter.priceMax) {
            orderWhereSql.push('ae.best_offer_per_price >= :priceMin');
            orderWhereSql.push('ae.best_offer_per_price <= :priceMax');
          } else if (filter.priceMin) {
            orderWhereSql.push('ae.best_offer_per_price >= :priceMin');
          } else if (filter.priceMax) {
            orderWhereSql.push('ae.best_offer_per_price <= :priceMax');
          }
        }

        // COLLECTION_OFFER
        if (filter.orderStatus.includes(Category.COLLECTION_OFFER)) {
          orderStatusCollectionOffer = true;

          // 確保 collections 也在 Join，因為要用 collections.best_collection_offer_order_id
          orderJoinsSql.push(
            `inner join collections collection_offer_collection on collection_offer_collection.id = ae.collection_id`,
          );
          orderJoinsSql.push(
            `inner join seaport_order collection_offer_so on collection_offer_so.id = collection_offer_collection.best_collection_offer_order_id`,
          );

          // 確保有 best_collection_offer_order_id
          // orderWhereSql.push(
          //   `collection_offer_collection.best_collection_offer_order_id IS NOT NULL`,
          // );
          // U4: the one offerable definition (was is_fillable only)
          orderWhereSql.push(collectionOfferOfferableSql);
        }
      }

      if (filter.collectionSlugs && filter.collectionSlugs?.length > 0) {
        const collections = await this.collectionRepository.findAll({
          attributes: ['id', 'contractAddress'],
          where: {
            slug: filter.collectionSlugs,
          },
        });
        collectionIds.push(...collections.map((e) => e.id));

        const contracts = await this.contractRepository.findAll({
          attributes: ['id'],
          where: {
            address: collections.map((e) => e.contractAddress),
          },
        });
        contractIds.push(...contracts.map((e) => e.id));

        if (collections.length === 0) {
          return emptyRes;
        }
      }

      if (filter.keywords && filter.keywords.length > 0) {
        const keywords = filter.keywords?.join(' ')?.toLowerCase();
        const unionSubSql = [];
        // let assetWhere = [];
        if (keywords.startsWith('0x')) {
          // contract address
          const contract = await this.contractByKeyword(keywords);
          if (contract) {
            whereSql.push(`ae.contract_id = :keywordContractId`);
            keywordContractId = contract.id;
          } else {
            return { rows: [], count: 0 };
          }
        } else {
          // review 3 (e2e 21): asset_extra has no asset_name column (every
          // keyword search was a 500); match the asset's name as
          // GET explore/assets does
          idsSql.push(`select id from asset where lower(name) like :keywordsLike`);
        }

        // if (contractIds.length > 0) {
        //   assetWhere.push('asset.contract_id in (:contractIds)');
        //   const tokenId = parseInt(filter.keywords.join('').trim());
        //   if (!isNaN(tokenId)) {
        //     assetWhere = [];
        //     assetWhere.push('asset.contract_id in (:contractIds)');
        //     // assetWhere.push(`asset.token_id='${tokenId}'`);
        //     whereSql.push(`ae.token_id='${tokenId}'`);
        //   }
        // } else {
        // const keywords = filter.keywords.join('');
        // if (
        //   !/[\u4e00-\u9fa5]/.test(keywords) &&
        //   filter.keywords.join(' ').length < 3
        // ) {
        //   // 如果不包含中文，且字符長度小於3，直接返回空數據
        //   return emptyRes;
        // }
        // }

        // if (chainId) {
        //   whereSql.push('ae.chain_id=:chainId');
        // }

        // unionSubSql.push(
        //   `select asset.id from asset inner join contract on asset.contract_id = contract.id where ${assetWhere.join(' and ')}`,
        // );
        // idsSql.push(`(${unionSubSql.map((e) => `(${e})`).join(' union ')})`);
      }

      if (filter.walletAddress) {
        idsSql.push(
          `select asset_id as id from asset_as_eth_account where owner_address = :walletAddress and quantity != '0'`,
        );
      }
      if (filter.username) {
        idsSql.push(
          `select aea.asset_id as id from asset_as_eth_account aea inner join ${ACTIVE_USER_WALLETS_SQL} uw on aea.owner_address = uw.address inner join user_accounts ua on uw.account_id = ua.id where ua.username = :username and aea.quantity != '0'`,
        );
      }

      if (filter.excludeUsername) {
        idsSql.push(
          `select aea.asset_id as id from asset_as_eth_account aea inner join ${ACTIVE_USER_WALLETS_SQL} uw on aea.owner_address = uw.address inner join user_accounts ua on uw.account_id = ua.id where ua.username != :excludeUsername and aea.quantity != '0'`,
        );
      }

      if (
        filter.traits &&
        filter.traits.length > 0 &&
        filter.collectionSlugs?.length === 1
      ) {
        const assetIdsByTraits = await this.traitService.getAssetIdsByTraits({
          collectionSlug: filter.collectionSlugs[0],
          traits: filter.traits,
        });

        if (assetIdsByTraits.length > 0) {
          assetIds.push(...assetIdsByTraits);
        } else {
          assetIds.push('00000000-0000-0000-0000-000000000000');
        }
      }

      if (collectionIds && collectionIds.length > 0) {
        whereSql.push(`ae.collection_id in (:collectionIds)`);
      }
      if (assetIds && assetIds.length > 0) {
        whereSql.push('ae.asset_id in (:assetIds)');
      }
      whereSql.push(`ae.block != :blockStatus`);

      let cteSql = '';
      if (idsSql && idsSql.length > 0) {
        cteSql = `with ids as (${idsSql.join(' intersect ')})`;
        joinsSql.push(`inner join ids on ids.id = ae.asset_id`);
      }

      // TODO: collection_block 目前沒有放進 asset_extra
      joinsSql.push(`left join collections c on c.id = ae.collection_id`);
      whereSql.push(`c.block != :blockStatus`);

      if (filter.isVerified === true || filter.isVerified === false) {
        // review 3 (e2e 21): asset_extra has no collection_is_verified
        // column (a 500 for every isVerified request); `c` is joined above
        whereSql.push(`c.is_verified = :isVerified`);
      }

      const createSql = (
        sortSql: string[],
        option: { paging: boolean; counting: boolean } = {
          paging: true,
          counting: false,
        },
      ) => {
        const _joinSql = [...joinsSql, ...orderJoinsSql];
        const _whereSql = [...whereSql, ...orderWhereSql];
        const orderListSql = tieBrokenSql(sortSql, option);
        return `${cteSql} select ${option.counting ? 'count(*) as count' : 'ae.asset_id as id'
          } from asset_extra ae ${_joinSql.join(' ')} where ${_whereSql.join(
            ' and ',
          )} ${orderListSql.length > 0 ? 'order by ' : ''}${orderListSql.join(',')}${option.paging ? ' limit :limit offset :offset' : ''
          }`;
      };

      const sqlOption = {
        replacements: {
          chainId: chainId,
          testnetChainIds: TestnetChainIds,
          keywordContractId,
          isVerified: filter.isVerified,
          contractIds: contractIds,
          collectionIds: collectionIds,
          collectionSlugs: filter.collectionSlugs,
          assetIds: assetIds,
          keywords: filter.keywords?.join(' '),
          keywordsLike: `%${likeLiteral(filter.keywords?.join(' ')?.toLowerCase() ?? '')}%`,
          contractAddress: `${filter.keywords?.join(' ')?.toLowerCase()}`,
          username: filter.username,
          excludeUsername: filter.excludeUsername,
          walletAddress: filter.walletAddress?.toLowerCase(),
          priceMin: filter.priceMin,
          priceMax: filter.priceMax,
          platformType: filter.platformType,
          priceSymbol: filter.priceSymbol,
          blockStatus: BlockStatus.BLOCKED,
          limit: limit,
          offset: offset,
        },
        type: QueryTypes.SELECT,
      };

      let orderBySql: string[] = [];
      let defaultOrderSql = 'ae.asset_created_at desc';
      const assetIdOrderSql = 'ae.asset_id asc';
      if (collectionIds.length > 0) {
        defaultOrderSql = 'ae.asset_created_at desc nulls last';
      }
      if (filter.sortBy && filter.sortBy.length > 0) {
        const sortByBestListPrice = filter.sortBy.find(
          (e) => e.indexOf('bestListPrice') > -1,
        );
        const sortByBestOfferPrice = filter.sortBy.find(
          (e) => e.indexOf('bestOfferPrice') > -1,
        );
        const sortByBestCollectionOfferPrice = filter.sortBy.find(
          (e) => e.indexOf('bestCollectionOfferPrice') > -1,
        );
        const sortByLikeCount = filter.sortBy.find(
          (e) => e.indexOf('likeCount') > -1,
        );
        const sortByViewCount = filter.sortBy.find(
          (e) => e.indexOf('viewCount') > -1,
        );
        const sortByCreatedAt = filter.sortBy.find(
          (e) => e.indexOf('createdAt') > -1,
        );
        const sortByLastCreatedListingAt = filter.sortBy.find(
          (e) => e.indexOf('lastCreatedListingAt') > -1,
        );
        const sortByRarityRanking = filter.sortBy.find(
          (e) => e.indexOf('rarityRanking') > -1,
        );

        let sortByCreatedAtSql = defaultOrderSql;
        if (sortByCreatedAt && sortByCreatedAt === 'createdAt') {
          sortByCreatedAtSql = 'ae.asset_created_at ASC';
        }

        if (sortByLastCreatedListingAt) {
          sortByCreatedAtSql = 'ae.last_created_listing_at DESC NULLS LAST';
        }

        if (sortByBestListPrice) {
          orderBySql = [
            `ae.best_listing_per_price ${sortByBestListPrice.startsWith('-') ? 'DESC NULLS LAST' : 'ASC'}`,
            sortByCreatedAtSql,
          ];
          if (!orderStatusListing) {
            whereSql.push('ae.best_listing_order_id is null');
            const sql1 = createSql([sortByCreatedAtSql, assetIdOrderSql], {
              paging: false,
              counting: false,
            });
            const count1Sql = createSql([], {
              paging: false,
              counting: true,
            });
            whereSql.pop();
            orderBySql.push(assetIdOrderSql);
            const sql0 = createSql(orderBySql, {
              paging: false,
              counting: false,
            });
            const count0Sql = createSql([], {
              paging: false,
              counting: true,
            });
            const ids = await this._unionFindAssets(
              sql0,
              count0Sql,
              sql1,
              offset,
              limit,
              sqlOption,
            );

            let count = 10000;
            if (
              !!filter.isCount &&
              (filter.username ||
                filter.walletAddress ||
                filter.collectionSlugs?.length > 0)
            ) {
              const count0 = await this.getSqlCount(count0Sql, sqlOption);
              // const count0Res = await this.sequelizeInstance.query(
              //   count0Sql,
              //   sqlOption,
              // );
              // const count0 = parseInt((count0Res as any)[0].count, 10);
              const count1 = await this.getSqlCount(count1Sql, sqlOption);
              // const count1Res = await this.sequelizeInstance.query(
              //   count1Sql,
              //   sqlOption,
              // );
              // const count1 = parseInt((count1Res as any)[0].count, 10);
              count = count1 + count0;
            }

            return {
              rows: await this.exploreCoreService.findAssetsByIds(ids),
              count,
            };
          }
        } else if (sortByBestOfferPrice) {
          // 簡化邏輯：直接用 NULLS LAST 排序，不需要複雜的 union 查詢
          // 有 best_offer_per_price 的會排在前面，NULL 的會排在後面
          orderBySql = [
            `ae.best_offer_per_price ${sortByBestOfferPrice.startsWith('-') ? 'DESC NULLS LAST' : 'ASC NULLS LAST'}`,
            sortByCreatedAtSql,
          ];
          // 不需要特殊處理 orderStatusOffer，NULLS LAST 會自動處理
        } else if (sortByBestCollectionOfferPrice) {
          orderBySql = [
            `collection_offer_so.price ${sortByBestCollectionOfferPrice.startsWith('-') ? 'DESC' : 'ASC'}`,
            sortByCreatedAtSql,
          ];

          if (!orderStatusCollectionOffer) {
            // X23 (review 6): "has none" means "has no OFFERABLE one" (a
            // stored pointer may name an order that is no longer offerable).
            // Correlated through ae.collection_id: this half has no join of
            // collections (it named collection_offer_collection, which only
            // the other half joins: a SQL error)
            whereSql.push(WITHOUT_COLLECTION_OFFER_SQL);
            const sql1 = createSql([sortByCreatedAtSql, assetIdOrderSql], {
              paging: false,
              counting: false,
            });
            const count1Sql = createSql([], {
              paging: false,
              counting: true,
            });

            whereSql.pop();
            orderJoinsSql.push(
              'inner join collections collection_offer_collection on collection_offer_collection.id = ae.collection_id',
            );
            orderJoinsSql.push(
              `inner join seaport_order collection_offer_so on collection_offer_so.id = collection_offer_collection.best_collection_offer_order_id and ${collectionOfferOfferableSql}`,
            );
            orderBySql.push(assetIdOrderSql);
            const sql0 = createSql(orderBySql, {
              paging: false,
              counting: false,
            });
            const count0Sql = createSql([], {
              paging: false,
              counting: true,
            });
            const ids = await this._unionFindAssets(
              sql0,
              count0Sql,
              sql1,
              offset,
              limit,
              sqlOption,
            );

            let count = 10000;
            if (
              !!filter.isCount &&
              (filter.username ||
                filter.walletAddress ||
                filter.collectionSlugs?.length > 0)
            ) {
              const count0 = await this.getSqlCount(count0Sql, sqlOption);
              // const count0Res = await this.sequelizeInstance.query(
              //   count0Sql,
              //   sqlOption,
              // );
              // const count0 = parseInt((count0Res as any)[0].count, 10);
              const count1 = await this.getSqlCount(count1Sql, sqlOption);
              // const count1Res = await this.sequelizeInstance.query(
              //   count1Sql,
              //   sqlOption,
              // );
              // const count1 = parseInt((count1Res as any)[0].count, 10);
              count = count1 + count0;
            }

            return {
              rows: await this.exploreCoreService.findAssetsByIds(ids),
              count,
            };
          }
        } else if (sortByLikeCount) {
          orderBySql.push(
            `ae.like_count ${sortByLikeCount.startsWith('-') ? 'DESC' : 'ASC'}`,
          );
          orderBySql.push(sortByCreatedAtSql);
        } else if (sortByViewCount) {
          orderBySql.push(
            `ae.view_count ${sortByViewCount.startsWith('-') ? 'DESC' : 'ASC'}`,
          );
          orderBySql.push(sortByCreatedAtSql);
        } else if (sortByRarityRanking) {
          orderBySql.push(
            `ae.rarity_ranking ${sortByRarityRanking.startsWith('-') ? 'DESC' : 'ASC'
            }`,
          );
          orderBySql.push(sortByCreatedAtSql);
        } else {
          orderBySql.push(sortByCreatedAtSql);
        }
      } else {
        orderBySql = [defaultOrderSql];
      }

      if (filter.keywords && filter.keywords.length > 0) {
        orderBySql = [];
      } else {
        orderBySql.push(assetIdOrderSql);
      }

      const sql = createSql(orderBySql);
      const countSql = createSql([], { paging: false, counting: true });
      const assetIdsRes = await this.sequelizeInstance.query(sql, sqlOption);

      let count = 10000;
      if (
        !!filter.isCount &&
        (filter.username ||
          filter.walletAddress ||
          filter.collectionSlugs?.length > 0)
      ) {
        // const countRes = await this.sequelizeInstance.query(countSql, sqlOption);
        // count = parseInt((countRes as any)[0].count, 10);
        // 缓存
        count = await this.getSqlCount(countSql, sqlOption);
      }

      return {
        rows: await this.exploreCoreService.findAssetsByIds(
          assetIdsRes.map((e: any) => e.id),
        ),
        count: count,
      };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  async getSqlCount(countSql: string, sqlOption?: QueryOptions) {
    const cacheKey = getCacheKey(
      'ExploreService',
      'getSqlCount',
      [countSql, sqlOption],
      true,
    );
    const cacheValue = await this.responseCache?.getCache(cacheKey);
    if (cacheValue) {
      if (+cacheValue > 0) {
        return +cacheValue;
      }
    }
    const countRes = await this.sequelizeInstance.query(countSql, sqlOption);
    const count = parseInt((countRes as any)[0].count, 10);
    if (count > 500) {
      await this.responseCache?.setCache(cacheKey, count, 300);
    }
    return count;
  }

  async _unionFindAssets(
    sql0: string,
    count0Sql: string,
    sql1: string,
    offset: number,
    limit: number,
    option,
  ): Promise<string[]> {
    const addPageParametersToSql = (sql) =>
      `${sql} limit :limit offset :offset`;

    const rows: any = await this.sequelizeInstance.query(
      addPageParametersToSql(sql0),

      {
        ...option,
      },
    );
    // this.logger.debug(`count ${count}, rows ${JSON.stringify(rows)}`);
    const leftLimit = limit - rows.length;
    if (leftLimit === 0) {
      return rows.map((e) => e.id);
    } else {
      const countRes: any = await this.sequelizeInstance.query(count0Sql, {
        ...option,
        plain: true,
      });
      const count = parseInt(countRes.count);
      const leftOffset = Math.max(0, offset - count + rows.length);
      option.replacements.limit = leftLimit;
      option.replacements.offset = leftOffset;
      const rows1: any = await this.sequelizeInstance.query(
        addPageParametersToSql(sql1),

        {
          ...option,
        },
      );
      return [...rows, ...rows1].map((e) => e.id);
    }
  }
  async assetsSimple(filter: keywordsAssetsQueryDTO) {
    const chainId = parseInt(filter.chainId);
    const limit = filter.limit;
    const offset = (filter.page - 1) * filter.limit;

    const idsSql: string[] = [];
    const joinsSql: string[] = [];
    const whereSql: string[] = [];
    if (chainId) whereSql.push('ae.chain_id = :chainId');
    // production block Mumbai testnet
    // if (this.configService.get('NODE_ENV') == 'production') {
    //   whereSql.push(
    //     `NOT (ae.chain_id = ANY (ARRAY[${TestnetChainIds.join(',')}]))`,
    //   );
    // }
    const assetIds: string[] = [];
    const collectionIds: string[] = [];
    const contractIds: string[] = [];

    // order
    const orderJoinsSql: string[] = [];
    const orderWhereSql: string[] = [];
    const orderStatusListing = false;
    const orderStatusOffer = false;
    const orderStatusCollectionOffer = false;

    const emptyRes = { rows: [], count: 0 };

    if (filter.collectionSlugs && filter.collectionSlugs?.length > 0) {
      const collections = await this.collectionRepository.findAll({
        attributes: ['id', 'contractAddress'],
        where: {
          slug: filter.collectionSlugs,
        },
      });
      collectionIds.push(...collections.map((e) => e.id));

      const contracts = await this.contractRepository.findAll({
        attributes: ['id'],
        where: {
          address: collections.map((e) => e.contractAddress),
        },
      });
      contractIds.push(...contracts.map((e) => e.id));

      if (collections.length === 0) {
        return emptyRes;
      }
    }

    if (filter.walletAddress) {
      idsSql.push(
        `select asset_id as id from asset_as_eth_account where owner_address = :walletAddress and quantity != '0'`,
      );
    }
    if (filter.username) {
      idsSql.push(
        `select aea.asset_id as id from asset_as_eth_account aea inner join ${ACTIVE_USER_WALLETS_SQL} uw on aea.owner_address = uw.address inner join user_accounts ua on uw.account_id = ua.id where ua.username = :username and aea.quantity != '0'`,
      );
    }

    if (filter.excludeUsername) {
      idsSql.push(
        `select aea.asset_id as id from asset_as_eth_account aea inner join ${ACTIVE_USER_WALLETS_SQL} uw on aea.owner_address = uw.address inner join user_accounts ua on uw.account_id = ua.id where ua.username != :excludeUsername and aea.quantity != '0'`,
      );
    }

    if (collectionIds && collectionIds.length > 0) {
      whereSql.push(`ae.collection_id in (:collectionIds)`);
    }
    if (assetIds && assetIds.length > 0) {
      whereSql.push('ae.asset_id in (:assetIds)');
    }

    let cteSql = '';
    if (idsSql && idsSql.length > 0) {
      cteSql = `with ids as (${idsSql.join(' intersect ')})`;
      joinsSql.push(`inner join ids on ids.id = ae.asset_id`);
    }

    // review 3 (e2e 21): the isVerified filter reads `c` too (it was a
    // "missing FROM-clause entry for table c" 500 without collectionSlugs)
    if (
      (filter.collectionSlugs && filter.collectionSlugs?.length > 0) ||
      filter.isVerified === true ||
      filter.isVerified === false
    ) {
      joinsSql.push(`left join collections c on c.id = ae.collection_id`);
    }
    // joinsSql.push('inner join asset a on a.id = ae.asset_id');

    if (filter.isVerified === true || filter.isVerified === false) {
      whereSql.push(`c.is_verified = :isVerified`);
    }

    const createSql = (
      sortSql: string[],
      option: { paging: boolean; counting: boolean } = {
        paging: true,
        counting: false,
      },
    ) => {
      // review 3 (B4 / W6 §6): an empty filter list gave `where  limit` (a
      // syntax error on every call without a chain id), the order joins and
      // the sort were never applied
      const _joinSql = [...joinsSql, ...orderJoinsSql];
      const whereAllSql = [...whereSql, 'true'];
      const orderAllSql: string[] = [];
      const sortedSql = tieBrokenSql(sortSql, option);
      if (!option.counting) orderAllSql.push(...sortedSql);
      return `${cteSql} select ${option.counting ? 'count(*) as count' : 'ae.asset_id as id'
        } from asset_extra ae ${_joinSql.join(' ')} where ${whereAllSql.join(' and ')}${orderAllSql.length > 0 ? ' order by ' : ''}${orderAllSql.join(', ')}${option.paging ? ' limit :limit offset :offset' : ''}`;
    };

    const sqlOption = {
      replacements: {
        isVerified: filter.isVerified,
        chainId: chainId,
        contractIds: contractIds,
        collectionIds: collectionIds,
        assetIds: assetIds,
        // keywords: filter.keywords?.join(' '),
        // keywordsLike: `%${filter.keywords?.join(' ')?.toLowerCase()}%`,
        contractAddress: `${filter.keywords?.join(' ')?.toLowerCase()}` || null,
        username: filter.username || null,
        // review 3 (e2e 21): used by the excludeUsername filter (it was a
        // "no entry in the replacement map" 500)
        excludeUsername: filter.excludeUsername || null,
        walletAddress: filter.walletAddress?.toLowerCase(),
        // priceMin: filter.priceMin,
        // priceMax: filter.priceMax,
        // platformType: filter.platformType,
        // priceSymbol: filter.priceSymbol,
        // blockStatus: BlockStatus.BLOCKED,
        limit: limit,
        offset: offset,
      },
      type: QueryTypes.SELECT,
    };

    let orderBySql: string[] = [];
    let defaultOrderSql = 'ae.asset_created_at desc';
    const assetIdOrderSql = 'ae.asset_id asc';
    if (collectionIds.length > 0) {
      defaultOrderSql = 'ae.asset_created_at desc nulls last';
    }
    if (filter.sortBy && filter.sortBy.length > 0) {
      const sortByBestListPrice = filter.sortBy.find(
        (e) => e.indexOf('bestListPrice') > -1,
      );
      const sortByBestOfferPrice = filter.sortBy.find(
        (e) => e.indexOf('bestOfferPrice') > -1,
      );
      const sortByLikeCount = filter.sortBy.find(
        (e) => e.indexOf('likeCount') > -1,
      );
      const sortByViewCount = filter.sortBy.find(
        (e) => e.indexOf('viewCount') > -1,
      );
      const sortByCreatedAt = filter.sortBy.find(
        (e) => e.indexOf('createdAt') > -1,
      );
      const sortByLastCreatedListingAt = filter.sortBy.find(
        (e) => e.indexOf('lastCreatedListingAt') > -1,
      );
      const sortByRarityRanking = filter.sortBy.find(
        (e) => e.indexOf('rarityRanking') > -1,
      );

      let sortByCreatedAtSql = defaultOrderSql;
      if (sortByCreatedAt && sortByCreatedAt === 'createdAt') {
        sortByCreatedAtSql = 'ae.asset_created_at ASC';
      }

      if (sortByLastCreatedListingAt) {
        sortByCreatedAtSql = 'ae.last_created_listing_at DESC NULLS LAST';
      }

      if (sortByBestListPrice) {
        orderBySql = [
          `l_so.price ${sortByBestListPrice.startsWith('-') ? 'DESC' : 'ASC'}`,
          sortByCreatedAtSql,
        ];
        if (!orderStatusListing) {
          // X23 (review 6): sorted by the price of an OFFERABLE best listing;
          // an asset whose stored one is not offerable any more counts as
          // having none (it was sorted by a dead order's price)
          whereSql.push(WITHOUT_BEST_LISTING_SQL);
          const sql1 = createSql([sortByCreatedAtSql, assetIdOrderSql], {
            paging: false,
            counting: false,
          });
          const count1Sql = createSql([], {
            paging: false,
            counting: true,
          });
          whereSql.pop();
          orderJoinsSql.push(
            `inner join seaport_order l_so on l_so.id = ae.best_listing_order_id and ${BEST_LISTING_OFFERABLE_SQL}`,
          );
          orderBySql.push(assetIdOrderSql);
          const sql0 = createSql(orderBySql, { paging: false, counting: false });
          const count0Sql = createSql([], {
            paging: false,
            counting: true,
          });
          const ids = await this._unionFindAssets(
            sql0,
            count0Sql,
            sql1,
            offset,
            limit,
            sqlOption,
          );

          let count = 10000;
          if (
            !!filter.isCount &&
            (filter.username ||
              filter.walletAddress ||
              filter.collectionSlugs?.length > 0)
          ) {
            const count0Res = await this.sequelizeInstance.query(
              count0Sql,
              sqlOption,
            );
            const count0 = parseInt((count0Res as any)[0].count, 10);
            const count1Res = await this.sequelizeInstance.query(
              count1Sql,
              sqlOption,
            );
            const count1 = parseInt((count1Res as any)[0].count, 10);
            count = count1 + count0;
          }

          return {
            rows: await this.exploreCoreService.findAssetsByIds(ids),
            count,
          };
        }
      } else if (sortByBestOfferPrice) {
        orderBySql = [
          `o_so.price ${sortByBestOfferPrice.startsWith('-') ? 'DESC' : 'ASC'}`,
          sortByCreatedAtSql,
        ];

        if (!orderStatusOffer) {
          // X23 (review 6): as the best listing above
          whereSql.push(WITHOUT_BEST_OFFER_SQL);
          const sql1 = createSql([sortByCreatedAtSql, assetIdOrderSql], {
            paging: false,
            counting: false,
          });
          const count1Sql = createSql([], {
            paging: false,
            counting: true,
          });

          whereSql.pop();
          orderJoinsSql.push(
            `inner join seaport_order o_so on o_so.id = ae.best_offer_order_id and ${BEST_OFFER_OFFERABLE_SQL}`,
          );
          orderBySql.push(assetIdOrderSql);
          const sql0 = createSql(orderBySql, { paging: false, counting: false });
          const count0Sql = createSql([], {
            paging: false,
            counting: true,
          });
          const ids = await this._unionFindAssets(
            sql0,
            count0Sql,
            sql1,
            offset,
            limit,
            sqlOption,
          );

          let count = 10000;
          if (
            !!filter.isCount &&
            (filter.username ||
              filter.walletAddress ||
              filter.collectionSlugs?.length > 0)
          ) {
            const count0Res = await this.sequelizeInstance.query(
              count0Sql,
              sqlOption,
            );
            const count0 = parseInt((count0Res as any)[0].count, 10);
            const count1Res = await this.sequelizeInstance.query(
              count1Sql,
              sqlOption,
            );
            const count1 = parseInt((count1Res as any)[0].count, 10);
            count = count1 + count0;
          }

          return {
            rows: await this.exploreCoreService.findAssetsByIds(ids),
            count,
          };
        }
      } else if (sortByLikeCount) {
        orderBySql.push(
          `ae.like_count ${sortByLikeCount.startsWith('-') ? 'DESC' : 'ASC'}`,
        );
        orderBySql.push(sortByCreatedAtSql);
      } else if (sortByViewCount) {
        orderBySql.push(
          `ae.view_count ${sortByViewCount.startsWith('-') ? 'DESC' : 'ASC'}`,
        );
        orderBySql.push(sortByCreatedAtSql);
      } else if (sortByRarityRanking) {
        orderBySql.push(
          `ae.rarity_ranking ${sortByRarityRanking.startsWith('-') ? 'DESC' : 'ASC'
          }`,
        );
        orderBySql.push(sortByCreatedAtSql);
      } else {
        // orderBySql.push(sortByCreatedAtSql);
      }
    } else {
      // orderBySql = [defaultOrderSql];
    }

    if (filter.keywords && filter.keywords.length > 0) {
      orderBySql = [];
    } else {
      // orderBySql.push(assetIdOrderSql);
    }

    const sql = createSql(orderBySql);
    // B4: a count (it selected every matching id: unbounded)
    const countSql = createSql([], { paging: false, counting: true });
    const assetIdsRes = await this.sequelizeInstance.query(sql, sqlOption);

    let count = 10000;
    if (
      !!filter.isCount &&
      (filter.username ||
        filter.walletAddress ||
        filter.collectionSlugs?.length > 0)
    ) {
      const countRes = await this.sequelizeInstance.query(countSql, sqlOption);
      count = parseInt((countRes as any)[0].count, 10);
    }

    return {
      rows: await this.exploreCoreService.findAssetsSimpleByIds(
        assetIdsRes.map((e: any) => e.id),
      ),
      count: count,
    };
  }

  async collections(filter: ExploreCollectionsByOpt, searchAccount: Account) {
    return await this.collectionService.exploreCollectionsByOpts(
      filter,
      searchAccount,
    );
  }

  // users method removed due to missing dependencies in Core (AccountAccountFollow, AvatarDecoration, Badge)
}
