import { curatedProjects } from '@/common/utils/curated-projects';
import { curatedBoard } from './curated-board';
import { CacheService } from '@/common/cache';
import { uintOfTextSql } from '@/core/dao/castable';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import { ContractService } from '@/api/v3/contract/contract.service';
import { LibsService, TestnetChainIds } from '@/common/libs/libs.service';
import { Sequelize } from 'sequelize-typescript';
import {
  Asset,
  Contract,
  Collection,
  Currency,
  Blockchain,
  Wallet,
  AssetAsEthAccount,
  Account,
  SeaportOrder,
  SeaportOrderAsset,
  AssetExtra,
  CollectionTradingBoardOneHour,
  CollectionTradingBoardOneDay,
  CollectionTradingBoardOneWeek,
  CollectionTradingBoardOneMonth,
  AssetTraits,
  TradingRecordLog,
  CollectionTradingData,
} from '@/model/entities';
import { FindResponse } from '@/api/v3/asset/asset.interface';
import {
  CollectionListQuery,
  CollectionFindResponse,
  CollectionExtends,
  ExploreCollectionsByOpt,
  CollectionInfo,
  TimeRange,
  TRADING_BOARD_TABLE,
} from '@/api/v3/collection/collection.interface';
import {
  BestCollectionOfferOrder,
  CacheBestListing,
  Category,
  OfferType,
} from '@/api/v3/order/order.interface';
import { ChainId } from '@/common/utils/types';
import * as sequelize from 'sequelize';
import { Promise as promise } from 'bluebird';
import { Op, QueryTypes, WhereOptions } from 'sequelize';
import { ConfigurationService } from '@/configuration/configuration.service';
import { IPFS_GATEWAY } from '@/common/utils/constants';
import * as _ from 'lodash';
import { InjectModel } from '@nestjs/sequelize';
import { ProviderTokens } from '@/model/providers';
import { logRunDuration } from '@/common/decorator/log-run-duration.decorator';
import { BlockStatus } from '@/model/entities/constant-model';
import { CollectionDao } from '@/core/dao/collection-dao';
import { collectionKeywordSearch } from './collection-keyword-search';
import {
  collectionsFloorSql,
  floorReplacements,
} from '@/core/dao/floor-price';
import { GatewayService } from '@/core/third-party-api/gateway/gateway.service';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { TraitDao } from '@/core/dao/trait-dao';
import * as mimeTypes from 'mime-types';
import { offerableWhere } from '@/core/dao/offerable-order';
import {
  COLLECTION_BEST_LISTING_KEY,
  COLLECTION_BEST_OFFER_KEY,
} from '../order/constants';
import { SimpleException } from '@/common/utils/simple.util';
import { OrderDao } from '@/core/dao/order-dao';
import { CollectionTradingBoard } from '@/model/entities/collection-trading-board/collection-trading-board.entity';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { Subject } from 'rxjs';
import BigNumber from 'bignumber.js';
import { ZERO_ADDRESS } from '@/common/utils/constants';
import { inBackground } from '@/common/utils/background';
import { rethrowInfrastructure } from '@/common/errors/infrastructure-errors';

const COLLECTION_MASTER_WALLET_ADDRESS = ZERO_ADDRESS;

// How often the owner count of a collection is recounted from the indexed assets
const TOTAL_OWNERS_REFRESH_SECONDS = 60 * 10;

/**
 * B4 (review 3): `GET collections?holderUsername=` lists the collections of
 * at most this many distinct contracts the holder owns tokens of.
 */
export const HELD_CONTRACTS_MAX = 1000;

/** holders listed per asset in `GET collections/:slug/all-assets` */
export const HOLDERS_PER_ASSET = 50;

/** asset_as_eth_account.quantity as numeric, NULL when it is not a uint (core/dao/castable.ts, X8) */
const QUANTITY_UINT_SQL = uintOfTextSql('quantity');

@Injectable()
export class CollectionService implements OnModuleDestroy {
  private destroy$ = new Subject<void>();
  private activeRequests = new Set<AbortController>();

  protected readonly logger = new Logger(CollectionService.name);

  constructor(
    @InjectModel(Asset)
    private assetRepository: typeof Asset,

    @InjectModel(Collection)
    private collectionRepository: typeof Collection,

    @InjectModel(Contract)
    private contractRepository: typeof Contract,

    @InjectModel(Blockchain)
    private blockchainRepository: typeof Blockchain,

    @InjectModel(Wallet)
    private walletRepository: typeof Wallet,

    @InjectModel(AssetAsEthAccount)
    private assetAsEthAccountRepository: typeof AssetAsEthAccount,

    @InjectModel(AssetExtra)
    private assetExtraRepository: typeof AssetExtra,

    @InjectModel(AssetTraits)
    private assetTraitsRepository: typeof AssetTraits,

    @InjectModel(Account)
    private readonly accountRepository: typeof Account,

    @InjectModel(CollectionTradingBoardOneHour)
    private collectionTradingBoardOneHourRepository: typeof CollectionTradingBoardOneHour,

    @InjectModel(CollectionTradingBoardOneDay)
    private collectionTradingBoardOneDayRepository: typeof CollectionTradingBoardOneDay,

    @InjectModel(CollectionTradingBoardOneWeek)
    private collectionTradingBoardOneWeekRepository: typeof CollectionTradingBoardOneWeek,

    @InjectModel(CollectionTradingBoardOneMonth)
    private collectionTradingBoardOneMonthRepository: typeof CollectionTradingBoardOneMonth,

    @InjectModel(SeaportOrder)
    private seaportOrderRepository: typeof SeaportOrder,

    @InjectModel(TradingRecordLog)
    private tradingRecordLogRepository: typeof TradingRecordLog,

    @InjectModel(CollectionTradingData)
    private collectionTradingDataRepository: typeof CollectionTradingData,

    @Inject(ProviderTokens.Sequelize)
    private readonly sequelizeInstance: Sequelize,

    private readonly collectionDao: CollectionDao,
    private readonly traitDao: TraitDao,
    private readonly orderDao: OrderDao,
    private readonly gatewayService: GatewayService,
    private readonly httpService: HttpService,
    private readonly libsService: LibsService,
    private readonly contractService: ContractService,
    private readonly configService: ConfigurationService,
    private readonly cacheService: CacheService,
  ) {}

  // use to get account created collection
  async getCollectionsByQuery(
    opt: CollectionListQuery,
    searchAccount: Account = null,
  ): Promise<CollectionFindResponse> {
    try {
      const query: WhereOptions & { [Op.or]?: WhereOptions[] } = {};

      if (opt.username) {
        const account = await this.accountRepository.findOne({
          where: {
            username: opt.username,
          },
          include: [
            {
              model: Wallet,
              required: false,
            },
          ],
        });

        if (!account) {
          throw new HttpException('account not found', HttpStatus.BAD_REQUEST);
        }

        query.ownerAddress = account.wallets.map((w) => w.address);
      }

      if (opt.chainShortName) {
        query.chainShortName = opt.chainShortName;
      }

      if (opt.holderUsername) {
        const account = await this.accountRepository.findOne({
          where: {
            username: opt.holderUsername,
          },
          include: [
            {
              model: Wallet,
              required: false,
            },
          ],
        });

        if (!account) {
          throw new HttpException('account not found', HttpStatus.BAD_REQUEST);
        }

        // B4 (review 3): one grouped query for the distinct contracts the
        // holder has a non-zero balance of (was: every holding with its asset
        // and contract loaded, plus one lookup per holding), at most
        // HELD_CONTRACTS_MAX of them
        const heldContracts = (await this.assetAsEthAccountRepository.findAll({
          attributes: [[Sequelize.col('Asset.contract_id'), 'contractId']],
          include: [{ model: Asset, attributes: [], required: true }],
          where: {
            ownerAddress: _.uniq(
              account.wallets.flatMap((w) => [w.address, `${w.address}`.toLowerCase()]),
            ),
            quantity: { [Op.ne]: '0' },
          },
          group: ['Asset.contract_id'],
          limit: HELD_CONTRACTS_MAX,
          raw: true,
        })) as unknown as { contractId: string }[];
        const contractIds = heldContracts.map((c) => c.contractId).filter(Boolean);
        const contracts = contractIds.length
          ? ((await this.contractRepository.findAll({
              attributes: ['address', 'chainId'],
              where: { id: contractIds },
              raw: true,
            })) as unknown as { address: string | Buffer; chainId: number }[])
          : [];

        const distinctContracts = await Promise.all(
          contracts.map(async (contract) => ({
            address: Buffer.isBuffer(contract.address)
              ? contract.address.toString('utf8')
              : contract.address,
            chainShortName: await this.libsService.findChainShortNameByChainId(
              contract.chainId,
            ),
          })),
        );

        if (opt.chainShortName) {
          _.remove(
            distinctContracts,
            (c) => c.chainShortName !== opt.chainShortName,
          );
        }

        // U12: an operator symbol — the string key '$or' was taken for a
        // column name (500). No held contract: no collection.
        if (distinctContracts.length === 0) {
          return { rows: [], count: 0 };
        }
        query[Op.or] = distinctContracts.map((c) => ({
          chainShortName: c.chainShortName,
          // collections.contract_address is stored lowercase (canonical)
          contractAddress: `${c.address}`.toLowerCase(),
        }));
      }

      const { count, rows } = await this.collectionRepository.findAndCountAll({
        where: query,
        limit: opt.limit,
        offset: (opt.page - 1) * opt.limit,
        // review 8: a total order (pages neither repeat nor skip; was none)
        order: [['id', 'ASC']],
      });

      const extendsRows: CollectionExtends[] = await promise.map(
        rows,
        async (row) => {
          row.totalOwners = await this.getCacheTotalOwnersByCollectionId(
            row.id,
          );
          row.totalItems = await this.getCacheTotalItemsByCollectionId(row.id);

          return row;
        },
      );

      return {
        rows: extendsRows,
        count,
      };
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  async getCollectionBySlug(slug: string): Promise<Collection> {
    try {
      this.logger.debug(`slug = ${slug}`);
      const collection = await this.collectionRepository.findOne({
        where: {
          slug,
        },
      });
      this.logger.debug(`collection = ${collection}`);

      // R10: a read never creates a row; collections are created by the
      // importer (for importable contracts, decision 16)
      if (!collection) {
        return null;
      }

      if (collection.block === BlockStatus.BLOCKED) {
        throw new HttpException(
          'Collection has been blocked.',
          HttpStatus.FORBIDDEN,
        );
      }
      return collection;
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  @Cacheable({
    key: 'collection-simple-by-slug',
    seconds: 10,
  })
  async getCollectionSimpleBySlug(slug: string): Promise<Collection> {
    try {
      this.logger.debug(`slug = ${slug}`);
      const collection = await this.collectionRepository.findOne({
        where: {
          slug,
        },
      });

      if (!collection) {
        throw new HttpException('collection not found', HttpStatus.NOT_FOUND);
      }

      if (collection.block === BlockStatus.BLOCKED) {
        throw new HttpException(
          'Collection has been blocked.',
          HttpStatus.FORBIDDEN,
        );
      }
      return collection;
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  @Cacheable({
    key: 'collection-simple-by-address-and-chainId',
    seconds: 30,
  })
  async getCollectionSimpleByAddressAndChainId(
    contractAddress: string,
    chainId: ChainId,
  ): Promise<Collection> {
    try {
      // this.logger.debug(`slug = ${slug}`);
      const collection = await this.collectionRepository.findOne({
        where: {
          contractAddress,
          chainId,
        },
      });

      if (!collection) {
        throw new HttpException('collection not found', HttpStatus.NOT_FOUND);
      }

      if (collection.block === BlockStatus.BLOCKED) {
        throw new HttpException(
          'Collection has been blocked.',
          HttpStatus.FORBIDDEN,
        );
      }
      return collection;
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  async getCollectionById(id: string): Promise<Collection> {
    try {
      return this.collectionRepository.findOne({
        where: {
          id,
        },
      });
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  async getCollectionAssetsBySlug(
    slug: string,
    chainId: ChainId,
    limit: number,
    page: number,
  ): Promise<FindResponse> {
    try {
      this.logger.debug(`slug = ${slug}`);
      this.logger.debug(`chainId = ${chainId}`);
      const collection = await this.collectionRepository.findOne({
        where: {
          slug,
        },
      });

      if (!collection) {
        throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
      }

      const results = await this.assetRepository.findAndCountAll({
        where: {},
        include: [
          {
            model: Contract,
            as: 'Contract',
            where: {
              address: collection.contractAddress,
            },
          },
          // the holders are loaded below: a `limit` on this hasMany include
          // made Sequelize run it as a separate query whose rows it could not
          // map back (`TypeError … reading 'push'` in HasMany.get: a 500 on
          // every request, review 3 / e2e 21)
          {
            model: SeaportOrderAsset,
            as: 'SOA',
            required: false,
            duplicating: false,
            include: [
              {
                model: SeaportOrder,
                // U4: offerable listings only (the alias of a nested include)
                where: offerableWhere(
                  { [Op.not]: [{ category: Category.OFFER }] },
                  'SOA->SeaportOrder',
                ),
                required: true,
                duplicating: false,
                include: [
                  {
                    model: SeaportOrderAsset,
                    include: [
                      {
                        model: Currency,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        limit,
        offset: (page - 1) * limit,
        // review 8 (e2e 34): a total order, so pages neither repeat nor skip
        // an asset (as found: no ORDER BY at all)
        order: [
          ['createdAt', 'DESC'],
          ['id', 'ASC'],
        ],
      });

      const rows = results.rows;
      const count = results.count;
      await this.attachHolders(rows);

      return {
        rows,
        count,
      };
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  /**
   * `asset.AssetAsEthAccount`: the asset's holders with a non-zero balance,
   * most recently updated first, at most HOLDERS_PER_ASSET each.
   */
  async attachHolders(assets: Asset[]): Promise<void> {
    // one bounded query per asset of the page (≤ 30): a shared LIMIT would let
    // one ERC-1155 with many holders take every row
    await Promise.all(
      assets.map(async (asset) => {
        const list = await this.assetAsEthAccountRepository.findAll({
          where: { assetId: asset.id, quantity: { [Op.ne]: '0' } },
          include: [{ model: Wallet, required: false, include: [{ model: Account }] }],
          order: [
            ['updatedAt', 'DESC'],
            ['quantity', 'DESC'],
          ],
          limit: HOLDERS_PER_ASSET,
        });
        asset.setDataValue('AssetAsEthAccount', list);
        asset.AssetAsEthAccount = list;
      }),
    );
  }

  async myCollections(userId: string): Promise<Collection[]> {
    try {
      this.logger.debug(`userId = ${userId}`);
      const collections = await this.collectionRepository.findAll({
        where: {
          ownerAccountId: userId,
        },
      });
      return collections;
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  /**
   * 缓存10min
   * @param collectionId
   * @param quantity
   */
  @Cacheable({ key: 'collections:random-assets', seconds: 600 })
  async getRandomAssets(collectionId: string, quantity = 3): Promise<Asset[]> {
    try {
      const collection = await this.collectionRepository.findOne({
        where: {
          id: collectionId,
        },
      });

      if (!collection) {
        this.logger.debug('collection not found');
        return [];
      }

      const blockchain = await this.blockchainRepository.findOne({
        where: {
          shortName: collection.chainShortName,
        },
      });

      if (!blockchain) {
        this.logger.debug('blockchain not found');
        return [];
      }

      const contract = await this.contractRepository.findOne({
        where: {
          address: collection.contractAddress,
          chainId: blockchain.chainId,
        },
      });

      if (!contract) {
        this.logger.debug('contract not found');
        return [];
      }

      const randomSql = `with ids as(
          SELECT "Asset"."id"
          FROM "asset" AS "Asset"
                   INNER JOIN "asset_extra" AS "AssetExtra"
                              ON "Asset"."id" = "AssetExtra"."asset_id" AND "AssetExtra"."block" = 'Normal'
                   LEFT OUTER JOIN "contract" AS "Contract" ON "Asset"."contract_id" = "Contract"."id"
          WHERE "Asset"."contract_id" = :contractId limit 1000
          )
          SELECT id from ids ORDER BY random() LIMIT :limit`;
      const randomRes: any[] = await this.sequelizeInstance.query(randomSql, {
        replacements: { contractId: contract.id, limit: quantity },
        type: QueryTypes.SELECT,
      });
      const ids = randomRes.map((e) => e.id);
      const assets = await this.assetRepository.findAll({
        where: { id: ids },
        include: [
          {
            model: AssetExtra,
            where: {
              block: BlockStatus.NORMAL,
            },
          },
          {
            model: Contract,
          },
        ],
      });

      return assets;
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  /**
   * get and use RPC to sync collection owner address
   * @param slug
   * @returns
   */
  async getCollectionContractOwnerAddress(slug: string): Promise<string> {
    try {
      this.logger.debug(`slug = ${slug}`);
      const collection = await this.collectionRepository.findOne({
        where: {
          slug,
        },
      });

      if (!collection) {
        throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
      }

      const blockchain = await this.blockchainRepository.findOne({
        where: {
          shortName: collection.chainShortName,
        },
      });

      const contract = await this.contractRepository.findOne({
        where: {
          address: collection.contractAddress,
        },
      });

      const chainId = blockchain ? blockchain.chainId : '1';

      const ownerAddress = await this.collectionDao.getContractOwner(
        chainId as any,
        contract?.address || collection.contractAddress,
      );

      // replace db collection.ownerAddress
      collection.set({ ownerAddress });
      await collection.save();

      return ownerAddress;
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  async updateCollectionOwnerAccountId(slug: string) {
    const defaultWallet = await this.walletRepository.findOne({
      where: {
        // addresses are stored lowercase (migration 202612080043)
        address: String(this.configService.get('ADMIN_WALLET') ?? '').toLowerCase(),
      },
    });

    const ownerAddress = await this.getCollectionContractOwnerAddress(slug);

    let wallet = await this.walletRepository.findOne({
      where: {
        address: ownerAddress,
      },
    });
    if (!wallet) wallet = defaultWallet;

    const collection = await this.collectionRepository.findOne({
      where: {
        slug,
      },
    });

    if (!collection) {
      throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
    }

    collection.set({ ownerAccountId: wallet.accountId });
    return await collection.save();
  }

  async getCacheTotalOwnersByCollectionId(
    collectionId: string,
    needUpdate = false,
  ): Promise<string> {
    if (needUpdate) {
      inBackground(this.logger, 'totalOwners', this.totalOwners(collectionId, true));
    }

    const cacheTotalOwners = (await this.cacheService.getCache(
      'collection-totalOwners-' + collectionId,
    )) as string;
    if (cacheTotalOwners) {
      return cacheTotalOwners;
    }

    const collection = await this.collectionRepository.findOne({
      attributes: ['id', 'contractAddress', 'chainId'],
      where: {
        id: collectionId,
      },
    });

    if (!collection) {
      throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
    }

    const contract = await this.contractRepository.findOne({
      attributes: ['id', 'totalOwners'],
      where: {
        address: collection.contractAddress,
        chainId: collection.chainId,
      },
    });

    if (!contract.totalOwners) {
      inBackground(this.logger, 'totalOwners', this.totalOwners(collectionId, true));
      return '0';
    } else {
      inBackground(this.logger, 'totalOwners', this.totalOwners(collectionId));
    }

    // the background recount started above fills the cache
    return contract.totalOwners;
  }


  async totalOwners(id: string, isUpdate = false): Promise<string> {
    // 1. Try to get from cache first
    const cachedTotalOwners = await this.cacheService.getCache<string>(
      'collection-totalOwners-' + id,
    );
    if (cachedTotalOwners && !isUpdate) {
      return cachedTotalOwners;
    }

    // Fetch collection to get chainId and contractAddress
    const collection = await this.collectionRepository.findOne({
      where: { id },
      attributes: ['id', 'contractAddress', 'chainId'],
    });

    if (!collection) {
      return '0';
    }

    const chainId = collection.chainId.toString();

    // 2. If Moralis is configured and has data, use it (null otherwise)
    try {
      const collectionStats = await this.gatewayService.getCollectionStats(
        chainId as ChainId,
        collection.contractAddress,
      );

      if (
        collectionStats &&
        collectionStats.owners &&
        collectionStats.owners.current
      ) {
        // Sync to contract table asynchronously
        const contract = await this.contractRepository.findOne({
          where: { address: collection.contractAddress, chainId },
        });

        if (contract) {
          contract.totalOwners = collectionStats.owners.current;
          await contract.save(); // async save
        }

        await this.cacheService.setCache(
          'collection-totalOwners-' + id,
          collectionStats.owners.current,
          60 * 60 * 24, // 24 hours
        );
        return collectionStats.owners.current;
      }
    } catch (err) {
      // Ignore gateway errors, fall back to DB
      this.logger.warn(`Gateway service failed for ${id}: ${err}`);
    }

    // 3. Count the owners this server has indexed. The stored value is
    // returned right away and recounted in the background, at most once per
    // TOTAL_OWNERS_REFRESH_SECONDS, so it keeps following the NFT poller.
    const contract = await this.contractRepository.findOne({
      where: {
        address: collection.contractAddress,
        chainId: collection.chainId,
      },
      attributes: ['id', 'totalOwners'],
    });

    if (!contract) {
      return '0';
    }

    const lockKey = 'collection-totalOwners-lock-' + id;
    if (!(await this.cacheService.getCache(lockKey))) {
      await this.cacheService.setCache(
        lockKey,
        '1',
        TOTAL_OWNERS_REFRESH_SECONDS,
      );
      this.updateTotalOwnersInBackground(contract, id).catch((err) => {
        this.logger.error(
          `Background totalOwners update failed for ${id}: ${err}`,
        );
      });
    }

    return contract.totalOwners || '0';
  }

  private async updateTotalOwnersInBackground(contract: Contract, id: string) {
    const result = (await this.sequelizeInstance.query(
      `
      SELECT COUNT(DISTINCT owner_address) as "totalOwners"
      FROM asset_as_eth_account aea
      JOIN asset a ON a.id = aea.asset_id
      WHERE a.contract_id = :contractId
      `,
      {
        replacements: { contractId: contract.id },
        type: QueryTypes.SELECT,
      },
    )) as { totalOwners: string }[];

    const totalOwners = result[0]?.totalOwners || '0';

    contract.totalOwners = totalOwners;
    await contract.save();

    await this.cacheService.setCache(
      'collection-totalOwners-' + id,
      totalOwners,
      TOTAL_OWNERS_REFRESH_SECONDS,
    );
  }

  @Cacheable({
    key: 'collection:totalVolume',
    seconds: 60 * 5,
  })
  async totalVolume(id: string): Promise<number> {
    void id;
    return 0;
  }

  async totalTradingCount(id: string): Promise<number> {
    void id;
    return 0;
  }

  async getCacheTotalItemsByCollectionId(
    collectionId: string,
    needUpdate = false,
  ) {
    if (needUpdate) {
      inBackground(this.logger, 'totalItems', this.totalItems(collectionId, true));
    }

    const collection = await this.collectionRepository.findOne({
      attributes: ['id', 'contractAddress', 'chainShortName', 'chainId'],
      where: {
        id: collectionId,
      },
    });

    if (!collection) {
      throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
    }

    const cacheTotalItems = +(await this.cacheService.getCache(
      'collection-totalItems-' + collectionId,
    )) as number;
    if (cacheTotalItems) {
      return cacheTotalItems;
    }

    const chainId = parseInt(
      await this.libsService.findChainIdByChainShortName(
        collection.chainShortName,
      ),
    );

    const contract = await this.contractRepository.findOne({
      attributes: ['id', 'totalSupply'],
      where: {
        address: collection.contractAddress,
        chainId,
      },
    });

    if (!contract.totalSupply) {
      inBackground(this.logger, 'totalItems', this.totalItems(collectionId, true));
      return 0;
    } else {
      inBackground(this.logger, 'totalItems', this.totalItems(collectionId));
    }

    await this.cacheService.setCache(
      'collection-totalItems-' + collectionId,
      contract.totalSupply,
      60 * 20,
    );

    return +contract.totalSupply;
  }

  async totalItems(id: string, isUpdate = false): Promise<string> {
    try {
      // cache(20min) > contract.totalSupply > morails totalSupply > db asset count
      const cacheTotalItems = (await this.cacheService.getCache(
        'collection-totalItems-' + id,
      )) as string;
      const needUpdate = !(
        (await this.cacheService.getCache(
          'collection-totalItems-isUpdated-' + id,
        )) == '1'
      );
      if (cacheTotalItems && !isUpdate && needUpdate) {
        return cacheTotalItems;
      }

      const collection = await this.collectionRepository.findOne({
        attributes: ['id', 'contractAddress', 'chainId'],
        where: {
          id,
        },
      });

      if (!collection) {
        throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
      }

      const contract = await this.contractRepository.findOne({
        attributes: ['id', 'totalSupply'],
        where: {
          address: collection.contractAddress,
          chainId: collection.chainId,
        },
      });

      if (!contract.totalSupply || isUpdate) {
        // 從 Moralis/NFTScan 拿
        try {
          const totalSupply =
            +(
              await this.gatewayService.getCollectionStats(
                collection.chainId.toString() as ChainId,
                collection.contractAddress,
              )
            )?.total_tokens || 0;

          if (totalSupply > 0) {
            contract.set({ totalSupply });
            await contract.save();

            await this.cacheService.setCache(
              'collection-totalItems-' + id,
              totalSupply,
              60 * 20,
            );

            await this.cacheService.setCache(
              'collection-totalItems-isUpdated-' + id,
              '1',
              60 * 20,
            );

            return totalSupply.toString();
          }
        } catch (err) {
          null;
        }
      } else {
        await this.cacheService.setCache(
          'collection-totalItems-' + id,
          contract.totalSupply,
          60 * 20,
        );

        await this.cacheService.setCache(
          'collection-totalItems-isUpdated-' + id,
          '1',
          60 * 20,
        );

        return contract.totalSupply;
      }

      const totalSupply =
        (
          (await this.sequelizeInstance.query(
            // X8 (review 6): through core/dao/castable.ts (a quantity that
            // is not a uint is left out instead of failing the statement)
            `SELECT CAST(SUM(${QUANTITY_UINT_SQL}) AS VARCHAR) as sum
        FROM asset_as_eth_account
        WHERE contract_id = :contractId
          AND quantity != '0'`,
            {
              replacements: { contractId: contract.id },
              type: QueryTypes.SELECT,
            },
          )) as { sum: string }[]
        )?.[0]?.sum || '0';

      contract.set({ totalSupply });
      await contract.save();

      await this.cacheService.setCache(
        'collection-totalItems-' + id,
        totalSupply,
        60 * 20,
      );

      await this.cacheService.setCache(
        'collection-totalItems-isUpdated-' + id,
        '1',
        60 * 20,
      );

      return totalSupply.toString();
    } catch (err) {
      // review 8 A2: a database / state store outage is not "0 items"
      rethrowInfrastructure(err);
      this.logger.error(err);
      return '0';
    }
  }

  async inManegementCollections(address: string): Promise<Collection[]> {
    try {
      this.logger.debug(`ownerAddress = ${address}`);

      const collectionMasterWallet = await this.walletRepository.findOne({
        where: {
          address: COLLECTION_MASTER_WALLET_ADDRESS,
        },
      });

      if (!collectionMasterWallet) {
        throw new Error('collection master wallet not found');
      }

      const collections = await this.collectionRepository.findAll({
        where: {
          ownerAddress: address,
          ownerAccountId: collectionMasterWallet.accountId,
        },
      });
      return collections;
    } catch (err) {
      // review 8 A2: a database outage is not "manages no collection"
      rethrowInfrastructure(err);
      this.logger.error(err);
      return [];
    }
  }

  async exploreCollectionsByOpts(
    opts: ExploreCollectionsByOpt,
    searchAccount: Account,
  ) {
    try {
      const query: WhereOptions = {};

      if (this.configService.get('NODE_ENV') == 'production') {
        query.chainId = {
          [Op.notIn]: TestnetChainIds,
        };
      }

      if (opts.isVerified) {
        query.isVerified = true;
      }

      if (opts.chainId) {
        query.chainId = opts.chainId;
      }

      if (opts.username) {
        const account = await this.accountRepository.findOne({
          where: {
            username: opts.username,
          },
        });

        if (!account) {
          throw new HttpException('account not found', HttpStatus.BAD_REQUEST);
        }

        const wallets = await this.walletRepository.findAll({
          where: {
            accountId: account.id,
            [Op.not]: {
              provider: 'PRIVY_LIBRARY_SA',
            },
          },
        });

        const walletAddresses = wallets.map((wallet) =>
          wallet.address.toLowerCase(),
        );

        if (walletAddresses.length > 0) {
          const assetAsEthAccounts =
            await this.assetAsEthAccountRepository.findAll({
              attributes: [[Sequelize.col('Asset.contract_id'), 'contractId']],
              include: [
                {
                  model: Asset,
                  attributes: [],
                  required: true,
                  where: opts.chainId ? { chainId: opts.chainId } : {},
                },
              ],
              where: {
                [Op.and]: [
                  Sequelize.where(
                    Sequelize.fn(
                      'LOWER',
                      Sequelize.col('AssetAsEthAccount.owner_address'),
                    ),
                    {
                      [Op.in]: walletAddresses,
                    },
                  ),
                  {
                    quantity: {
                      [Op.ne]: '0',
                    },
                  },
                ],
              },
              group: ['Asset.contract_id'],
              // U20: bounded like the holderUsername list (B4)
              limit: HELD_CONTRACTS_MAX,
              raw: true,
            });

          const contractIds = assetAsEthAccounts
            .map((a: any) => a.contractId)
            .filter((id) => id);

          if (contractIds.length > 0) {
            const contracts = await this.contractRepository.findAll({
              attributes: ['address'],
              where: {
                id: contractIds,
              },
              raw: true,
            });
            query.contractAddress = contracts.map((c: any) => {
              return `${Buffer.isBuffer(c.address) ? c.address.toString('utf8') : c.address}`.toLowerCase();
            });
          } else {
            query.contractAddress = [];
          }
        } else {
          query.contractAddress = [];
        }
      }

      if (opts.walletAddress) {
        const walletAddress = opts.walletAddress.toLowerCase();

        const assetAsEthAccounts =
          await this.assetAsEthAccountRepository.findAll({
            attributes: [[Sequelize.col('Asset.contract_id'), 'contractId']],
            include: [
              {
                model: Asset,
                attributes: [],
                required: true,
                where: opts.chainId ? { chainId: opts.chainId } : {},
              },
            ],
            where: {
              [Op.and]: [
                Sequelize.where(
                  Sequelize.fn(
                    'LOWER',
                    Sequelize.col('AssetAsEthAccount.owner_address'),
                  ),
                  walletAddress,
                ),
                {
                  quantity: {
                    [Op.ne]: '0',
                  },
                },
              ],
            },
            group: ['Asset.contract_id'],
            // U20: bounded like the holderUsername list (B4)
            limit: HELD_CONTRACTS_MAX,
            raw: true,
          });

        const contractIds = assetAsEthAccounts
          .map((a: any) => a.contractId)
          .filter((id) => id);

        if (contractIds.length > 0) {
          const contracts = await this.contractRepository.findAll({
            attributes: ['address'],
            where: {
              id: contractIds,
            },
            raw: true,
          });
          query.contractAddress = contracts.map((c: any) => {
            return `${Buffer.isBuffer(c.address) ? c.address.toString('utf8') : c.address}`.toLowerCase();
          });
        } else {
          query.contractAddress = [];
        }
      }

      const directory = curatedProjects();
      // --- keywords (T1: no SQL text; see collection-keyword-search.ts) ---
      const keywordSearch = collectionKeywordSearch(opts.keywords);

      // --- sorting ---
      const collectionOrder: sequelize.Order = [['createdAt', 'DESC']];
      if (keywordSearch) {
        collectionOrder.unshift(keywordSearch.order);
      }

      collectionOrder.unshift(['is_verified', 'DESC']);

      // --- find collection ---
      const { rows, count } = await this.collectionRepository.findAndCountAll({
        where: {
          ...query,
          ...(keywordSearch ? keywordSearch.where : {}),
          ...(directory.length ? { [Op.and]: [{ contractAddress: { [Op.in]: directory.map(p => p.address) } }] } : {}),
          block: { [Op.not]: BlockStatus.BLOCKED },
        },
        limit: opts.limit,
        offset: (opts.page - 1) * opts.limit,
        order: collectionOrder,
      });

      if (!rows.length) {
        return { rows: [], count: 0 };
      }

      if (opts.isSimple) {
        const collections = await Promise.all(
          rows.map(async (collection) => {
            return collection;
          }),
        );

        return { rows: collections, count };
      }

      const collections = await Promise.all(
        rows.map(async (collection) => {
          const [
            randomAssets,
            totalOwners,
            totalItems,
            orderInfo,
            priceSymbol,
          ] = await Promise.all([
            this.getRandomAssets(collection.id, 8),
            this.getCacheTotalOwnersByCollectionId(collection.id),
            this.getCacheTotalItemsByCollectionId(collection.id),

            this.getCollectionOrderStatus(
              collection.contractAddress,
              collection.chainId.toString(),
            ),
            this.libsService.getSymbolFromChainShortName(
              collection.chainShortName,
            ),
          ]);
          return {
            ...collection.toJSON(),
            totalOwners,
            totalItems,

            randomAssets,
            orderInfo,
            priceSymbol,
          };
        }),
      );

      return { rows: collections, count };
    } catch (err) {
      // never answer with the error object (it carried the SQL): a 4xx we
      // raised stays, anything else goes to the global exception filter
      throw err;
    }
  }

  async exploreTopVolumeCollectionsByOpts(
    opts: ExploreCollectionsByOpt,
    searchAccount: Account,
  ) {
    void opts;
    void searchAccount;
    return {
      rows: [],
      count: 0,
    };
  }

  async getAssetsFromChainIdAndAddress(
    chainId: number,
    contractAddress: string,
  ) {
    const contract = await this.contractRepository.findOne({
      attributes: ['id'],
      where: {
        address: contractAddress,
      },
    });
    if (contract) {
      const assets = await this.assetRepository.findAll({
        where: {
          contractId: contract.id,
          chainId: chainId,
        },
        attributes: ['id'],
      });
      return assets;
    }
    return [];
  }

  async getCollectionPreviewInfo(
    slugs: string[],
    searchAccount: Account,
  ): Promise<CollectionInfo[]> {
    const collections = await this.collectionRepository.findAll({
      where: { slug: slugs },
      include: [],
    });

    const collectionsInfo = await Promise.all(
      collections.map(async (collection) => {
        const bestListing = await this.getCollectionBestListingFromCache(
          collection.contractAddress,
          collection.chainId.toString(),
        );
        const totalVolume = await this.totalVolume(collection.id);
        return {
          ...collection.toJSON(),

          floorPrice: bestListing?.perPrice || 0,
          totalVolume: totalVolume,
          priceSymbol: await this.libsService.getSymbolFromChainShortName(
            collection.chainShortName,
          ),
        };
      }),
    );
    // 對 collectionsInfo 按 slugs 的順序進行排序
    return collectionsInfo.sort((a, b) => {
      return slugs.indexOf(a.slug) - slugs.indexOf(b.slug);
    });
  }

  async isAccountIsCollectionOwner(
    accountId: string,
    collectionId: string,
  ): Promise<boolean> {
    const collection = await this.collectionRepository.findOne({
      attributes: ['id', 'contractAddress'],
      where: {
        id: collectionId,
      },
    });
    if (!collection) {
      return false;
    }
    // R10: the owner is the contract's owner() on the configured chain, not
    // the owner_address stored when the row was created (CollectionDao).
    return this.collectionDao.isAccountContractOwner(
      accountId,
      collection.contractAddress,
    );
  }

  async updateCollectionTraits(slug) {
    // get all assetIds of collection
    // call traitsDao.updateAssetTraits

    const collection = await this.collectionRepository.findOne({
      where: {
        slug,
      },
    });
    if (!collection) {
      throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
    }
    const collectionId = collection.id;
    const contractAddress = collection.contractAddress;
    const chainId = collection.chainId;

    // each turn 100 assets(max update 100000 asset)
    for (let i = 0; i < 1000; i++) {
      const assets = await this.assetRepository.findAll({
        attributes: ['id', 'traits'],
        where: {
          chainId,
        },
        include: [
          {
            attributes: ['address'],
            model: Contract,
            where: {
              address: contractAddress,
              chainId,
            },
          },
        ],
        limit: 100,
        offset: i * 100,
        order: [['createdAt', 'ASC']],
      });

      if (!assets) {
        break;
      }

      const updateAssets: {
        assetId: string;
        collectionId: string;
        traits: any;
      }[] = assets.map((asset) => {
        return {
          assetId: asset.id,
          collectionId,
          traits: asset.traits,
        };
      });

      inBackground(this.logger, 'updateAssetsTraits', this.traitDao.updateAssetsTraits(updateAssets));
    }
  }

  async getAccountHoldingAssetsCount(
    accountId: string,
    contractAddress: string,
    chainId: ChainId,
  ) {
    const account = await this.accountRepository.findOne({
      attributes: ['id'],
      where: {
        id: accountId,
      },
      include: [
        {
          attributes: ['address'],
          model: Wallet,
          required: false,
        },
      ],
    });

    return await this.assetAsEthAccountRepository.count({
      where: {
        ownerAddress: account.wallets.map((w) => w.address),
      },
      include: [
        {
          required: true,
          model: Asset,
          include: [
            {
              model: Contract,
              where: {
                address: contractAddress.toLowerCase(),
                chainId,
              },
            },
          ],
        },
      ],
    });
  }

  // 跟上面的 getCollectionOrderStatistic 一樣，這個理論上在大量訂單的 collection 會有比較好的效能，
  // 但是在小量訂單的 collection 會比較慢，目前沒必要用
  async getCollectionOrderStatus(contractAddress: string, chainId: string) {
    const collection = await this.collectionRepository.findOne({
      attributes: ['id', 'slug'],
      where: {
        contractAddress,
        chainId,
      },
    });

    if (!collection) {
      return {
        floorPrice: 0,
        bestOffer: 0,
        totalVolume: 0,
      };
    }

    const [bestListing, bestOffer, totalVolume, currentListing] =
      await Promise.all([
        this.getCollectionBestListingFromCache(contractAddress, chainId),
        this.getCollectionBestOfferFromCache(contractAddress, chainId),
        this.getCollectionTotalVolume(collection.id),
        this.getCollectionCurrentListing(contractAddress, chainId),
      ]);

    return {
      floorPrice: bestListing?.perPrice || 0,
      bestOffer: bestOffer?.perPrice || 0,
      totalVolume,
      currentListing,
    };
  }

  async getCollectionTotalVolume(collectionId) {
    return 0;
  }

  /**
   * The collection's floor listing / highest offer: one definition and one
   * cache for every caller (OrderDao, AssetExtraDao).
   */
  getCollectionBestListingFromCache(
    contractAddress: string,
    chainId: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    needReturn = false,
  ): Promise<CacheBestListing> {
    return this.orderDao.getCollectionBestListingCached(contractAddress, chainId);
  }

  getCollectionBestOfferFromCache(
    contractAddress: string,
    chainId: string,
  ): Promise<CacheBestListing> {
    return this.orderDao.getCollectionBestOfferCached(contractAddress, chainId);
  }

  /** U4 / U13: offerable listings, one COUNT, canonical address compare */
  async getCollectionCurrentListing(contractAddress: string, chainId: string) {
    const { listings } = await this.collectionDao.offerableOrderCounts(
      contractAddress,
      chainId,
    );
    return listings;
  }

  @Cacheable({ key: 'collection:listingPercents', seconds: 60 * 5 })
  async getCollectionListingPercents(collectionId: string) {
    const collection = await this.collectionRepository.findOne({
      attributes: ['id', 'contractAddress', 'chainId'],
      where: {
        id: collectionId,
      },
    });

    if (!collection) {
      throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
    }

    let totalSupply = await this.getCacheTotalItemsByCollectionId(
      collection.id,
    );

    if (!totalSupply) {
      inBackground(this.logger, 'totalItems', this.totalItems(collection.id, true));

      totalSupply = await this.assetExtraRepository.count({
        where: {
          collectionId: collection.id,
        },
      });
    }

    const listingCount = await this.assetExtraRepository.count({
      where: {
        collectionId: collection.id,
        // best_listing_order_id is not null
        bestListingOrderId: { [Op.not]: null },
      },
    });

    return listingCount / totalSupply;
  }

  @Cacheable({ key: 'collection:allowCurrencies', seconds: 60 * 10 })
  async getCollectionPriceSymbol(collectionId: string): Promise<string> {
    const collection = await this.collectionRepository.findOne({
      attributes: ['id', 'chainShortName'],
      where: {
        id: collectionId,
      },
    });
    if (!collection) {
      throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
    }

    return await this.libsService.getSymbolFromChainShortName(
      collection.chainShortName,
    );
  }

  async getTradingBoard({
    limit,
    page,
    chainId,
    timeRange,
  }: {
    limit: number;
    page: number;
    chainId?: ChainId;
    timeRange: TimeRange;
  }) {
    let tradingBoardRepository;
    switch (timeRange) {
      case TimeRange.ONE_HOUR:
        tradingBoardRepository = this.collectionTradingBoardOneHourRepository;
        break;
      case TimeRange.ONE_DAY:
        tradingBoardRepository = this.collectionTradingBoardOneDayRepository;
        break;
      case TimeRange.ONE_WEEK:
        tradingBoardRepository = this.collectionTradingBoardOneWeekRepository;
        break;
      case TimeRange.ONE_MONTH:
        tradingBoardRepository = this.collectionTradingBoardOneMonthRepository;
        break;
      default:
        throw new HttpException('invalid timeRange', HttpStatus.BAD_REQUEST);
    }

    const whereCondition: WhereOptions = {};
    if (chainId) {
      whereCondition.chainId = chainId;
    }

    const { rows: tradingBoard, count } =
      await tradingBoardRepository.findAndCountAll({
        where: whereCondition,
        order: [['tradingVolume', 'DESC']],
        limit,
        offset: (page - 1) * limit,
      });

    if (!tradingBoard) {
      return { rows: [], count: 0 };
    }

    const result = await promise.map(
      tradingBoard,
      async (data: CollectionTradingBoard) => {
        try {
          const symbol = await this.getCollectionPriceSymbol(data.collectionId);
          const [bestListing, bestCollectionOffer, listing] = await Promise.all(
            [
              this.getCollectionBestListingFromCache(
                data.contractAddress,
                data.chainId.toString(),
              ),
              this.getBestCollectionOffer(data.slug),
              this.getCollectionListingPercents(data.collectionId),
            ],
          );

          inBackground(this.logger, 'getCacheTotalOwnersByCollectionId', this.getCacheTotalOwnersByCollectionId(data.collectionId));
          inBackground(this.logger, 'getCacheTotalItemsByCollectionId', this.getCacheTotalItemsByCollectionId(data.collectionId));

          const floorPriceChangePercent = bestListing
            ? BigNumber(bestListing.perPrice)
                .minus(data.minFloorPrice)
                .div(data.minFloorPrice)
                .toNumber() * 100
            : 0;

          return {
            ...data.toJSON(),
            floorPriceChangePercent,
            bestListing,
            bestCollectionOffer,
            listing,
            symbol,
          };
        } catch (err) {
          this.logger.error(
            `get trading board error collection ${data.chainId}:${data.contractAddress}, message: ${err.message}`,
            err?.stack,
          );
        }
      },
      { concurrency: 10 },
    );

    // remove null
    return { rows: result.filter((x) => x), count: count };
  }

  /**
   * for biru.gg
   * 因為需要顯示全部 collections（包含沒交易跟地板價）
   * @param param0
   * @returns
   */
  async getTradingBoardAllCollection({
    limit,
    page,
    chainId,
    timeRange,
  }: {
    limit: number;
    page: number;
    chainId?: ChainId;
    timeRange: TimeRange;
  }) {
    if (!Object.prototype.hasOwnProperty.call(TRADING_BOARD_TABLE, timeRange)) {
      throw new HttpException('invalid timeRange', HttpStatus.BAD_REQUEST);
    }

    const whereCondition: WhereOptions = {};
    if (chainId) {
      whereCondition.chainId = chainId;
    }

    const projects = curatedProjects();
    const directory = projects.length && Number(chainId) === ActiveChainConfig.id
      ? await curatedBoard(this.sequelizeInstance, projects, timeRange) : [];
    const tradingBoard = (await this.sequelizeInstance.query(
      `
      SELECT
          ${TRADING_BOARD_TABLE[timeRange]}.truncated_time AS "truncatedTime",
          collections.chain_id AS "chainId",
          collections.contract_address AS "contractAddress",
          ${TRADING_BOARD_TABLE[timeRange]}.trading_volume AS "tradingVolume",
          ${TRADING_BOARD_TABLE[timeRange]}.trading_count AS "tradingCount",
          ${TRADING_BOARD_TABLE[timeRange]}.min_floor_price AS "minFloorPrice",
          ${TRADING_BOARD_TABLE[timeRange]}.previous_volume AS "previousVolume",
          ${TRADING_BOARD_TABLE[timeRange]}.volume_change_percent AS "volumeChangePercent",
          ${TRADING_BOARD_TABLE[timeRange]}.previous_floor_price AS "previousFloorPrice",
          collections.id AS "collectionId",
          collections.logo_image_url AS "logoImageUrl",
          collections.name AS "name",
          collections.is_verified AS "isVerified",
          collections.slug AS "slug",
          collections.chain_short_name AS "chainShortName",
          contract.total_supply AS "totalSupply",
          contract.total_owners AS "totalOwners"
      FROM ${TRADING_BOARD_TABLE[timeRange]}
      RIGHT JOIN collections
          ON ${TRADING_BOARD_TABLE[timeRange]}.collection_id = collections.id AND collections.block != 'Blocked'
      LEFT JOIN contract
          ON collections.contract_address = encode(contract.address, 'escape')
              AND collections.chain_id = contract.chain_id
      WHERE collections.chain_id = :chainId
        AND (:includeAll OR collections.contract_address IN (:contracts))
      ORDER BY trading_volume DESC NULLS LAST, collections.is_verified DESC, collections.slug ASC
      LIMIT :limit
      OFFSET :offset
      `,
      {
        type: sequelize.QueryTypes.SELECT,
        replacements: {
          chainId,
          includeAll: !directory.length,
          contracts: directory.length ? directory.map(p => p.contractAddress) : [''],
          limit: directory.length || limit,
          offset: directory.length ? 0 : (page - 1) * limit,
        },
      },
    )) as {
      truncatedTime: Date;
      chainId: ChainId;
      contractAddress: string;
      tradingVolume: number;
      tradingCount: number;
      minFloorPrice: number;
      previousVolume: number;
      volumeChangePercent: number;
      previousFloorPrice: number;
      collectionId: string;
      logoImageUrl: string;
      name: string;
      isVerified: boolean;
      slug: string;
      chainShortName: string;
      totalSupply: number;
      totalOwners: number;
    }[];

    let directoryCount: number | undefined;
    if (directory.length) {
      const records = new Map(tradingBoard.map(row => [row.contractAddress, row]));
      const sorted = directory.flatMap(project => {
        const record = records.get(project.contractAddress);
        return record ? [{ ...record, ...project }] : [];
      });
      tradingBoard.splice(0, tradingBoard.length, ...sorted.slice((page - 1) * limit, page * limit));
      directoryCount = sorted.length;
    }
    const count = directoryCount !== undefined ? directoryCount :
      +(
        (await this.sequelizeInstance.query(
          `
            SELECT COUNT(*)
            FROM ${TRADING_BOARD_TABLE[timeRange]}
            RIGHT JOIN collections
                ON ${TRADING_BOARD_TABLE[timeRange]}.collection_id = collections.id
            WHERE collections.chain_id = :chainId
          `,
          {
            type: sequelize.QueryTypes.SELECT,
            replacements: {
              chainId,
            },
          },
        )) as { count: string }[]
      )?.[0]?.count || 0;

    if (!tradingBoard) {
      return { rows: [], count: 0 };
    }

    const result = await promise.map(
      tradingBoard,
      async (data: {
        truncatedTime: Date;
        chainId: ChainId;
        contractAddress: string;
        tradingVolume: number;
        tradingCount: number;
        minFloorPrice: number;
        previousVolume: number;
        volumeChangePercent: number;
        previousFloorPrice: number;
        collectionId: string;
        logoImageUrl: string;
        name: string;
        isVerified: boolean;
        slug: string;
        chainShortName: string;
        totalSupply: number;
        totalOwners: number;
      }) => {
        try {
          const symbol = await this.getCollectionPriceSymbol(data.collectionId);
          const [bestListing, bestCollectionOffer, listing] = await Promise.all(
            [
              this.getCollectionBestListingFromCache(
                data.contractAddress,
                data.chainId.toString(),
              ),
              this.getBestCollectionOffer(data.slug),
              this.getCollectionListingPercents(data.collectionId),
            ],
          );

          inBackground(this.logger, 'getCacheTotalOwnersByCollectionId', this.getCacheTotalOwnersByCollectionId(data.collectionId));
          inBackground(this.logger, 'getCacheTotalItemsByCollectionId', this.getCacheTotalItemsByCollectionId(data.collectionId));

          const floorPriceChangePercent = bestListing
            ? BigNumber(bestListing.perPrice)
                .minus(data.minFloorPrice)
                .div(data.minFloorPrice)
                .toNumber() * 100
            : 0;

          return {
            ...data,
            floorPriceChangePercent,
            bestListing,
            bestCollectionOffer,
            listing,
            symbol,
          };
        } catch (err) {
          this.logger.error(
            `get trading board error collection ${data.chainId}:${data.contractAddress}, message: ${err.message}`,
            err?.stack,
          );
        }
      },
      { concurrency: 10 },
    );

    // remove null
    return { rows: result.filter((x) => x), count: count };
  }

  /** The one implementation is OrderDao.getBestCollectionOffer (S6). */
  getBestCollectionOffer(slug: string): Promise<BestCollectionOfferOrder> {
    return this.orderDao.getBestCollectionOffer(slug);
  }

  async _recordCollectionTradingData(time: Date) {
    try {
      // 現在的小時
      // yyyy-MM-dd HH:mm:ss
      // 然後把 mm, ss 都設為 0
      const now = time;
      const currentHour = now.getHours();
      const startTime = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        currentHour - 1,
        0,
        0,
      );
      const endTime = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        currentHour,
        0,
        0,
      );

      const formattedDateStartTime = startTime
        .toISOString()
        .replace('T', ' ')
        .replace('Z', ' +00:00');
      const formattedDateEndTime = endTime
        .toISOString()
        .replace('T', ' ')
        .replace('Z', ' +00:00');

      // 查詢這個小時的所有交易
      const isLogged = await this.tradingRecordLogRepository.findOne({
        where: {
          time: formattedDateStartTime,
        },
      });

      if (isLogged) {
        return;
      }

      const tradingData = await this.sequelizeInstance.query(
        `
      SELECT
          sum(soh.usd_price) AS volume,
          count(*) AS count,
          encode(soh.contract_address, 'escape') AS contract_address,
          soh.chain_id
      FROM
          seaport_order_history soh
      JOIN
          blockchain ON blockchain.chain_id = soh.chain_id
      WHERE
          soh.category = 'sale'::asset_event_history_category
          AND soh.currency_symbol::text <> ''
          AND soh.start_time >= :startTime
          AND soh.start_time <= :endTime
      GROUP BY
          soh.contract_address,
          soh.chain_id;
      `,
        {
          type: QueryTypes.SELECT,
          replacements: {
            startTime: formattedDateStartTime,
            endTime: formattedDateEndTime,
          },
        },
      );

      // THE collection floor (core/dao/floor-price.ts): native currency /
      // wrapped token only, active, unexpired, not shape-failing
      const floorPriceData = await this.sequelizeInstance.query(
        collectionsFloorSql(),
        {
          type: QueryTypes.SELECT,
          replacements: floorReplacements(),
        },
      );

      if (!tradingData.length && !floorPriceData.length) {
        return;
      }

      // 整合數據
      const resultMap = new Map();

      // 遍歷交易數據，將其放入 resultMap 中
      tradingData.forEach((data: any) => {
        const key = `${data.contract_address}-${data.chain_id}`;
        resultMap.set(key, {
          contractAddress: data.contract_address,
          chainId: +data.chain_id,
          tradingVolume: +data.volume || 0, // 如果 volume 是 null，則設為 0
          tradingCount: +data.count || 0, // 如果 count 是 null，則設為 0
          floorPrice: 0, // 預設為 0，稍後會根據 floorPriceData 設置
          time: formattedDateStartTime,
        });
      });

      // 遍歷 floorPriceData，將其與交易數據合併
      floorPriceData.forEach((data: any) => {
        const key = `${data.contract_address}-${data.chain_id}`;
        if (resultMap.has(key)) {
          // 如果已經存在該 contract_address 和 chain_id 的交易數據，則更新 floorPrice
          const existingData = resultMap.get(key);
          existingData.floorPrice = +data.floor_price || 0; // 如果 floor_price 是 null，則設為 0
        } else {
          // 如果該 contract_address 和 chain_id 不存在於交易數據中，則新建一個項目
          resultMap.set(key, {
            contractAddress: data.contract_address,
            chainId: +data.chain_id,
            tradingVolume: 0, // 沒有交易數據，設為 0
            tradingCount: 0, // 沒有交易數據，設為 0
            floorPrice: +data.floor_price || 0, // 如果 floor_price 是 null，則設為 0
            time: formattedDateStartTime,
          });
        }
      });

      // 將結果轉換為陣列格式
      const record = Array.from(resultMap.values());

      // const record = await tradingData.map(async (data: any) => ({
      //   contractAddress: data.contract_address,
      //   chainId: +data.chain_id,
      //   tradingVolume: +data.volume,
      //   tradingCount: +data.count,
      //   floorPrice: (
      //     await this.collectionService.getCollectionBestListingFromCache(
      //       data.contract_address,
      //       data.chain_id,
      //     )
      //   )?.perPrice,
      //   time: formattedDateStartTime,
      // }));

      // 紀錄到 collection_trading_data 裡面
      const collectionTradingData =
        await this.collectionTradingDataRepository.bulkCreate(record, {});

      // 紀錄到 trading_record_log 裡面
      const recorded = await this.tradingRecordLogRepository.create({
        time: formattedDateStartTime,
      });

      this.logger.debug(`trading record log ${recorded.id}`);
    } catch (error) {
      this.logger.error(error?.message ?? error, error?.stack);
    }
  }

  onModuleDestroy() {
    // 發出銷毀信號
    this.destroy$.next();
    this.destroy$.complete();

    // 中止所有進行中的請求
    for (const controller of this.activeRequests) {
      controller.abort();
    }
    this.activeRequests.clear();
  }

  /**
   * 檢測是否為搜索引擎爬蟲訪問
   */
  private isSearchEngineBot(userAgent: string): boolean {
    if (!userAgent) return false;

    const botPatterns = [
      // Google Bot 系列
      /Googlebot/i,
      /Googlebot-Image/i,
      /Googlebot-News/i,
      /Googlebot-Video/i,
      /Googlebot-Desktop/i,
      /Googlebot-Mobile/i,
      /Google-Site-Verification/i,
      /Google-Structured-Data-Testing-Tool/i,

      // 其他搜索引擎
      /Bingbot/i,
      /Slurp/i, // Yahoo
      /DuckDuckBot/i,
      /Baiduspider/i,
      /YandexBot/i,
      /facebookexternalhit/i,
      /Twitterbot/i,
      /LinkedInBot/i,
    ];

    return botPatterns.some((pattern) => pattern.test(userAgent));
  }

  /**
   * 獲取爬蟲類型
   */
  private getBotType(userAgent: string): string | null {
    if (!userAgent) return null;

    const botPatterns = [
      { pattern: /Googlebot/i, type: 'Google Bot' },
      { pattern: /Googlebot-Image/i, type: 'Google Bot Image' },
      { pattern: /Googlebot-News/i, type: 'Google Bot News' },
      { pattern: /Googlebot-Video/i, type: 'Google Bot Video' },
      { pattern: /Googlebot-Desktop/i, type: 'Google Bot Desktop' },
      { pattern: /Googlebot-Mobile/i, type: 'Google Bot Mobile' },
      { pattern: /Bingbot/i, type: 'Bing Bot' },
      { pattern: /Slurp/i, type: 'Yahoo Bot' },
      { pattern: /DuckDuckBot/i, type: 'DuckDuckGo Bot' },
      { pattern: /Baiduspider/i, type: 'Baidu Bot' },
      { pattern: /YandexBot/i, type: 'Yandex Bot' },
      { pattern: /facebookexternalhit/i, type: 'Facebook Bot' },
      { pattern: /Twitterbot/i, type: 'Twitter Bot' },
      { pattern: /LinkedInBot/i, type: 'LinkedIn Bot' },
    ];

    for (const { pattern, type } of botPatterns) {
      if (pattern.test(userAgent)) {
        return type;
      }
    }

    return null;
  }
}
