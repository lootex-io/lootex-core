import { ConfigurationService } from '@/configuration';
import { CacheService } from '@/common/cache';
import {
  AssetExtra,
  Blockchain,
  Collection,
  Contract,
  SeaportOrder,
  Wallet,
} from '@/model/entities';
import { ChainId } from '@/common/utils/types';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { ContractType } from '@/core/third-party-api/gateway/constants';
import { GatewayService } from '@/core/third-party-api/gateway/gateway.service';
import { CONTRACT_ADDRESS_UNKNOWN } from '@/common/utils';
import { LibsDao } from '@/core/dao/libs-dao';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { RpcEnd } from '@/core/third-party-api/rpc/interfaces';
import { Category } from '@/api/v3/order/order.interface';
import { ProviderTokens } from '@/model/providers';
import { Sequelize } from 'sequelize-typescript';
import { QueryTypes } from 'sequelize';
import { ZERO_ADDRESS } from '@/common/utils/constants';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { currencyContractAddresses } from '@/configuration/marketplace-contracts';
import { OFFER_NET_PER_UNIT_SQL } from '@/core/order-shape/net-price';
import { addressIsSql } from './castable';
import { OFFERABLE_SO_SQL } from './offerable-order';
import { collectionFloorSql, floorReplacements } from './floor-price';

/** an order item's token is `:contractAddress` (core/dao/castable.ts, review 6 X8) */
const TOKEN_IS_CONTRACT_SQL = addressIsSql('soa.token', ':contractAddress');

@Injectable()
export class CollectionDao {
  protected readonly logger = new Logger(CollectionDao.name);

  constructor(
    @InjectModel(AssetExtra)
    private assetExtraRepository: typeof AssetExtra,
    @InjectModel(Collection)
    private collectionRepository: typeof Collection,
    @InjectModel(Contract)
    private contractRepository: typeof Contract,
    @InjectModel(Blockchain)
    private blockchainRepository: typeof Blockchain,
    @InjectModel(Wallet)
    private walletRepository: typeof Wallet,
    @InjectModel(SeaportOrder)
    private seaportOrderRepository: typeof SeaportOrder,
    @Inject(ProviderTokens.Sequelize)
    private readonly sequelizeInstance: Sequelize,

    private gatewayService: GatewayService,
    private readonly configService: ConfigurationService,
    private readonly cacheService: CacheService,
    private readonly libsDao: LibsDao,
  ) {}

  @Cacheable({ seconds: 5 * 60 })
  async findCacheCollection(chainId: ChainId, contractAddress: string) {
    const blockchain = await this.blockchainRepository.findOne({
      where: {
        chainId: chainId,
      },
    });
    if (!blockchain) {
      this.logger.warn(`blockchain chainId=${chainId} not supported`);
      return null;
    }
    return this.findOrCreateCollection({
      contractAddress: contractAddress.toLowerCase(),
      chainShortName: blockchain.shortName,
    });
  }

  /**
   * return collection or create. auto create contract if not exist.
   * @param values
   */
  async findOrCreateCollection(values: {
    chainShortName: string;
    contractAddress: string;
  }): Promise<Collection> {
    try {
      values.contractAddress = values.contractAddress.toLowerCase();
      const existCollection = await this.collectionRepository.findOne({
        where: {
          chainShortName: values.chainShortName,
          contractAddress: values.contractAddress,
        },
      });

      if (existCollection) {
        return existCollection;
      }

      const chainId = await this.libsDao.findChainIdByChainShortName(
        values.chainShortName,
      );

      const contract = await this.findOrCreateContract(
        chainId as ChainId,
        values.contractAddress,
      );

      const contractOwnerAddress = await this.getContractOwner(
        chainId as ChainId,
        values.contractAddress,
      );

      const ownerAccountId =
        await this.getContractOwnerAccountId(contractOwnerAddress);

      const [collection, _] = await this.collectionRepository.findOrCreate({
        where: {
          chainShortName: values.chainShortName,
          contractAddress: values.contractAddress,
        },
        defaults: {
          chainShortName: values.chainShortName,
          contractAddress: values.contractAddress,
          name: contract?.name
            ? contract.name
            : `${values.chainShortName}:${values.contractAddress}`,
          slug: `${values.chainShortName}:${values.contractAddress}`,
          ownerAccountId,
          ownerAddress: contractOwnerAddress,
          chainId,
          creatorFee: 0.5,
          // product default (f), review 4: a new collection is not verified
          // until an operator says so (the DB default since W4's migration)
          isVerified: false,
          verifiedCollection: false,
        },
      });

      this.logger.debug(
        `create collection get contract owner address = ${contractOwnerAddress}`,
      );

      return collection;
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  /**
   *
   * @param chainId
   * @param contractAddress
   * @param contractInfo 如果不存在，通过rpc获取contractInfo
   * @param forceUpdate 如果contract存在，是否需要強制更新contract信息。（當contractInfo和forceUpdate都存在時起作用）
   */
  async findOrCreateContract(
    chainId: ChainId,
    contractAddress: string,
    contractInfo?: {
      name: string;
      symbol: string;
      contractType: string;
    },
    forceUpdate = false,
  ): Promise<Contract> {
    try {
      contractAddress = contractAddress.toLowerCase();
      const dbContract = await this.contractRepository.findOne({
        where: {
          address: contractAddress,
          chainId,
        },
      });

      if (dbContract) {
        if (forceUpdate && contractInfo) {
          dbContract.set('name', contractInfo.name);
          dbContract.set('symbol', contractInfo.symbol);
          dbContract.set('schemaName', contractInfo.contractType);
          await dbContract.save();
        }
        return dbContract;
      }
      if (!contractInfo) {
        contractInfo = (
          await this.gatewayService.getContractInfoOnChain(
            chainId,
            contractAddress,
          )
        ).shift();
      }

      // Review 3: what the row records as the token standard is what the
      // contract declares through ERC-165 (as for collection offers, second
      // review S18), never the `balanceOf(address)` probe or a third-party
      // answer: an ERC-20 has balanceOf(address) too and was recorded as an
      // ERC-721, so an item "offer" on it could be stored and shown.
      const declared = await this.gatewayService.nativeNftInterfaceOf(
        chainId,
        contractAddress,
      );
      if (!declared) {
        throw new Error(
          `contract: ${contractAddress} does not declare ERC721/ERC1155 (ERC-165)`,
        );
      }
      contractInfo = {
        ...contractInfo,
        contractType:
          declared === 'ERC721' ? ContractType.ERC721 : ContractType.ERC1155,
      };

      const blockchain = await this.blockchainRepository.findOne({
        where: {
          chainId: chainId,
        },
      });

      if (!blockchain) {
        throw new Error(`blockchain find by blockchainId ${chainId} not found`);
      }

      const totalSupply =
        (await this.gatewayService.getContractTotalSupply(
          chainId,
          contractAddress,
        )) || 0;

      const contract = await this.contractRepository.create({
        name: contractInfo.name,
        symbol: contractInfo.symbol,
        address: contractAddress,
        chainId: chainId,
        schemaName: contractInfo.contractType,
        blockchainId: blockchain.id,
        totalSupply,
      });

      return contract;
    } catch (err) {
      this.logger.error(err);
      return Promise.reject(err);
    }
  }

  /**
   * The contract's `owner()` on the chain now, lower-cased, never cached.
   * What an authorisation check reads (T10: the cached one let a former
   * owner keep edit rights for an hour). CONTRACT_ADDRESS_UNKNOWN when the
   * contract has no owner().
   */
  async readContractOwner(
    chainId: ChainId,
    contractAddress: string,
    option?: { rpcEnd: RpcEnd },
  ): Promise<string> {
    option = { rpcEnd: RpcEnd.default, ...option };

    // review 8, Z4: uncached all the way down (RpcService.getContractOwner
    // was @Cacheable 300 s); guard: decision-reads-uncached.review8.spec.ts
    const cOwner = (
      await this.gatewayService.getContractOwnerOnChain(
        chainId,
        [contractAddress],
        option.rpcEnd,
      )
    )?.[0];
    return cOwner?.ownerAddress?.toLowerCase() || CONTRACT_ADDRESS_UNKNOWN;
  }

  /**
   * readContractOwner, cached for an hour: for DISPLAY only (the stored
   * owner_address), never for a permission; a permission reads
   * readContractOwner / isAccountContractOwner (guard:
   * core/order-state/decision-reads-uncached.review8.spec.ts)
   */
  @Cacheable({ seconds: 3600 })
  async getContractOwner(
    chainId: ChainId,
    contractAddress: string,
    option?: { rpcEnd: RpcEnd },
  ) {
    return this.readContractOwner(chainId, contractAddress, option);
  }

  /**
   * Is one of the account's wallets the contract's `owner()` on the configured
   * chain right now? The one ownership check for collection edits (R10) and
   * collection metadata syncs (second review S14); the `owner_address` stored
   * when the row was created is never trusted, it goes stale on a transfer.
   */
  async isAccountContractOwner(
    accountId: string,
    contractAddress: string,
  ): Promise<boolean> {
    // review 6, X23: a wallet row a migration quarantined (the same address
    // as another account's wallet in another spelling, 202612080043) proves
    // nothing: only the kept row is the address's account (Wallet's default
    // scope leaves it out, review 9 S2)
    const wallets = await this.walletRepository.findAll({
      attributes: ['address'],
      where: { accountId },
    });
    if (wallets.length === 0) return false;
    // uncached: a permission is decided on the chain's answer of now (T10)
    const chainOwner = (
      await this.readContractOwner(
        `${ActiveChainConfig.id}` as ChainId,
        contractAddress,
      )
    ).toLowerCase();
    if (chainOwner === CONTRACT_ADDRESS_UNKNOWN.toLowerCase()) return false;
    return wallets.some(
      (wallet) => `${wallet.address}`.toLowerCase() === chainOwner,
    );
  }

  async getContractOwnerAccountId(
    ownerAddress: string,
  ): Promise<string | null> {
    const defaultWallet = await this.walletRepository.findOne({
      where: {
        address: ZERO_ADDRESS,
      },
    });

    if (!defaultWallet) {
      throw new Error('collection master wallet not found');
    }

    const wallet = await this.walletRepository.findOne({
      where: {
        address: ownerAddress,
      },
    });

    return wallet ? wallet.accountId : defaultWallet.accountId;
  }

  /**
   * @async
   * @function getCollectionOrderStatistics
   * @param {string} contractAddress
   * @param {string} chainId
   * @returns {Promise<object>} collection order statistics
   * @description get collection order statistics
   */
  @Cacheable({
    key: 'collection:order:statistic',
    seconds: 10,
  })
  async getCollectionOrderStatistic(contractAddress: string, chainId: string) {
    // U13: two counts in the database (it loaded every fillable order of the
    // collection), the token compared in its canonical lowercase form (a
    // checksummed `token =` missed rows stored lowercase)
    const { offers, listings } = await this.offerableOrderCounts(
      contractAddress,
      chainId,
    );

    if (offers === 0 && listings === 0) {
      return {
        floorPrice: 0,
        bestOffer: 0,
        currentOffer: 0,
        currentListing: 0,
        totalOffer: 0,
        totalListing: 0,
      };
    }

    const collection = await this.collectionRepository.findOne({
      attributes: ['id', 'slug', 'totalOffer', 'totalListing'],
      where: {
        contractAddress: contractAddress,
        chainId: chainId,
      },
    });
    return {
      // THE floor (core/dao/floor-price.ts), not the cheapest of any currency
      floorPrice: listings
        ? await this.floorPerPrice(contractAddress, chainId)
        : 0,
      bestOffer: offers
        ? await this.bestOfferPerPrice(contractAddress, chainId)
        : 0,
      currentOffer: offers,
      currentListing: listings,
      totalOffer: collection?.totalOffer ?? 0,
      totalListing: collection?.totalListing ?? 0,
      totalVolume: 0,
    };
  }

  /**
   * Addresses that can never receive a collection's creator fee
   * (orchestrator default, review 4, not yet confirmed by the product
   * owner): the configured Seaport contract(s), every currency contract of
   * the configured chain (review 5, decision 49; the native currency's zero
   * address is not a contract) and the collection's own contract. Lowercase.
   */
  async forbiddenFeeRecipients(collectionContract: string): Promise<Set<string>> {
    // review 5, decision 49 (orchestrator default, NOT yet confirmed by the
    // product owner): every currency contract of the chain, not only the
    // wrapped native token
    const currencies = await currencyContractAddresses(this.sequelizeInstance);
    return new Set(
      [
        ...ActiveChainConfig.contracts.seaport,
        ...currencies,
        collectionContract,
      ]
        .filter((a): a is string => typeof a === 'string' && a.length > 0)
        .map((a) => a.toLowerCase()),
    );
  }

  /**
   * The number of offerable (core/dao/offerable-order.ts) offers and
   * listings that name the collection's contract — one aggregate statement,
   * whatever the number of orders. The token is compared as stored bytes
   * with the lower-case address (core/dao/castable.ts addressIsSql: stored
   * addresses are canonical, migration 202612080043; never raises on a
   * quarantined row that is not UTF-8, review 6 X8).
   */
  async offerableOrderCounts(
    contractAddress: string,
    chainId: string | number,
  ): Promise<{ offers: number; listings: number }> {
    const [row] = (await this.sequelizeInstance.query(
      `SELECT count(*) FILTER (WHERE so.category = 'offer') AS offers,
              count(*) FILTER (WHERE so.category <> 'offer') AS listings
         FROM seaport_order so
        WHERE so.chain_id = :chainId
          AND ${OFFERABLE_SO_SQL}
          AND EXISTS (
            SELECT 1 FROM seaport_order_asset soa
             WHERE soa.seaport_order_id = so.id
               AND ${TOKEN_IS_CONTRACT_SQL}
          )`,
      {
        replacements: {
          chainId: Number(chainId),
          contractAddress: String(contractAddress).toLowerCase(),
        },
        type: QueryTypes.SELECT,
      },
    )) as { offers: string | number; listings: string | number }[];
    return {
      offers: Number(row?.offers ?? 0),
      listings: Number(row?.listings ?? 0),
    };
  }

  /** The collection floor (core/dao/floor-price.ts): its per-unit price, 0 when none. */
  async floorPerPrice(contractAddress: string, chainId: string): Promise<number> {
    const [floor] = (await this.sequelizeInstance.query(collectionFloorSql(), {
      replacements: {
        ...floorReplacements(),
        chainId: Number(chainId),
        contractAddress: contractAddress.toLowerCase(),
      },
      type: QueryTypes.SELECT,
    })) as { perPrice: number | string | null }[];
    return Number(floor?.perPrice ?? 0) || 0;
  }

  /**
   * The per-unit price of the collection's best open offer (item or
   * collection offer: both are category 'offer'), ranked by
   * what it nets the seller (OFFER_NET_PER_UNIT_SQL, review 2 S4 / review 3
   * T18), not by the gross price: an offer whose own fee items eat its price
   * is not the best offer. 0 when there is none.
   */
  async bestOfferPerPrice(
    contractAddress: string,
    chainId: string,
  ): Promise<number> {
    const [best] = (await this.sequelizeInstance.query(
      `SELECT so.per_price AS "perPrice"
         FROM seaport_order so
        WHERE so.chain_id = :chainId
          AND so.category = 'offer'
          AND ${OFFERABLE_SO_SQL}
          AND EXISTS (
            SELECT 1 FROM seaport_order_asset soa
             WHERE soa.seaport_order_id = so.id
               AND ${TOKEN_IS_CONTRACT_SQL}
          )
        ORDER BY ${BEST_OFFER_ORDER}
        LIMIT 1`,
      {
        replacements: {
          chainId: Number(chainId),
          contractAddress: contractAddress.toLowerCase(),
        },
        type: QueryTypes.SELECT,
      },
    )) as { perPrice: number | string | null }[];
    return Number(best?.perPrice ?? 0) || 0;
  }

  async updateCollectionTotalByAssets(
    assetIds: string[],
    category: Category,
    add = 1,
  ) {
    // `in ()` is a syntax error: an order naming no stored asset (e.g. a
    // collection offer) changes no collection total
    if (!Array.isArray(assetIds) || assetIds.length === 0) return;
    const collectionByAssetSql = `
      select c.id, c.total_listing, c.total_offer, c.chain_id, c.contract_address from collections c inner join asset_extra ae on c.id = ae.collection_id
      where ae.asset_id in (:assetIds) GROUP BY c.id;
      `;
    const collections: {
      id: string;
      chain_id: number;
      contract_address: string;
      total_listing: number;
      total_offer: number;
    }[] = await this.sequelizeInstance.query(collectionByAssetSql, {
      replacements: { assetIds: assetIds },
      type: QueryTypes.SELECT,
    });
    for (const collection of collections) {
      const isListing = category !== Category.OFFER;
      let total = isListing ? collection.total_listing : collection.total_offer;
      if (total == 0) {
        // every order ever stored that names the contract (no state
        // filter: an all-time total), the token compared lowercase (U13)
        const [row] = (await this.sequelizeInstance.query(
          `SELECT count(*) AS n
             FROM seaport_order so
            WHERE so.chain_id = :chainId
              AND ${isListing ? "so.category <> 'offer'" : "so.category = 'offer'"}
              AND NOT so.legacy_quarantined
              AND EXISTS (
                SELECT 1 FROM seaport_order_asset soa
                 WHERE soa.seaport_order_id = so.id
                   AND ${TOKEN_IS_CONTRACT_SQL}
              )`,
          {
            replacements: {
              chainId: collection.chain_id,
              contractAddress: collection.contract_address.toLowerCase(),
            },
            type: QueryTypes.SELECT,
          },
        )) as { n: string | number }[];
        total = Number(row?.n ?? 0);
      }
      await this.collectionRepository.update(
        isListing ? { totalListing: total + add } : { totalOffer: total + add },
        { where: { id: collection.id } },
      );
    }
  }
}

// best offer first: by what one unit nets the seller (T18), then the
// oldest; the same key as asset-extra-dao's BEST_OFFER_ORDER
const BEST_OFFER_ORDER = `${OFFER_NET_PER_UNIT_SQL} DESC NULLS LAST, so.end_time ASC, so.created_at ASC, so.id ASC`;
