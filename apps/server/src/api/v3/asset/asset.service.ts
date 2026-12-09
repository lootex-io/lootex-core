import { offerableWhere } from '@/core/dao/offerable-order';
import { Category } from '@/api/v3/order/order.interface';
import { ConfigService } from '@nestjs/config';
import { ChainId } from '@/common/utils/types';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Op, WhereOptions } from 'sequelize';
import { Promise as promise } from 'bluebird';
import * as _ from 'lodash';
import { LibsService } from '@/common/libs/libs.service';
import { ContractService } from '@/api/v3/contract/contract.service';
import {
  Account,
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  AssetTraits,
  Blockchain,
  Collection,
  Contract,
  Currency,
  SeaportOrder,
  SeaportOrderAsset,
  Wallet,
} from '@/model/entities';
import { Sequelize } from 'sequelize-typescript';
import {
  AssetKey,
  FindByFamily,
  FindQuery,
  FindResponse,
  GetAssetByContractQuery,
  GetAssetUserHolding,
  SimpleAsset,
  TransferAssetOwnershipOnchain,
  updateAssetOwnershipByAssetId,
  UpdateAssetsMetadataFromQueue,
  UpdateOwnerAssetsFromQueue,
} from '@/api/v3/asset/asset.interface';
import { TraitService } from '@/api/v3/trait/trait.service';
import BigNumber from 'bignumber.js';
import { AssetExtraService } from '@/api/v3/asset/asset-extra.service';
import { InjectModel } from '@nestjs/sequelize';
import { MAIN_CHAIN_IDS } from '@/common/utils';
import { AssetCountDTO, SyncCollectionDTO } from './asset.dto';
import { BlockStatus } from '@/model/entities/constant-model';
import { CacheService } from '@/common/cache';
import {
  ContractType,
  Priority,
} from '@/core/third-party-api/gateway/constants';
import { Nft } from '@/core/third-party-api/gateway/gateway.interface';
import { GatewayService } from '@/core/third-party-api/gateway/gateway.service';
import { CollectionDao } from '@/core/dao/collection-dao';
import { AssetDao } from '@/core/dao/asset-dao';
import { OrderStateService } from '@/core/order-state/order-state.service';
import { RefreshBlacklist } from './constants';
import { Cacheable } from '@/common/decorator/cacheable.decorator';

import { logRunDuration } from '@/common/decorator/log-run-duration.decorator';
import { asyncConcurrent } from '@/common/utils/utils.pure';
import { RpcEnd } from '@/core/third-party-api/rpc/interfaces';
import { inBackground } from '@/common/utils/background';
import { rethrowInfrastructure } from '@/common/errors/infrastructure-errors';
// binding asset collection
const chainShortNames = {
  '1': 'ETH',
  '5': 'ETH_TESTNET',
  '56': 'BSC',
  '97': 'BSC_TESTNET',
  '137': 'POLYGON',
  '80001': 'POLYGON_TESTNET',
  '43114': 'AVAX',
  '43113': 'AVAX_TESTNET',
  '42161': 'ARBITRUM',
  '421613': 'ARBITRUM_TESTNET',
};

/**
 * B4 (review 3): `GET assets?ownerAddress=` and `GET assets/username/:username`
 * load at most this many holdings (asset ids) of the owner; a wallet holding
 * more is listed from these.
 */
export const HOLDINGS_FILTER_MAX = 5000;

/** B4: one wallet refresh (PUT assets/fetch) reads at most this many NFTs, NFT API or RPC */
export const OWNER_SYNC_NFT_MAX = 500;

@Injectable()
export class AssetService {
  private readonly logger = new Logger(AssetService.name);
  constructor(
    private readonly configService: ConfigService,

    @InjectModel(Asset)
    private assetRepository: typeof Asset,

    @InjectModel(AssetAsEthAccount)
    private assetAsEthAccountRepository: typeof AssetAsEthAccount,

    @InjectModel(AssetExtra)
    private assetExtraRepository: typeof AssetExtra,

    @InjectModel(AssetTraits)
    private assetTraitsRepository: typeof AssetTraits,

    @InjectModel(Blockchain)
    private blockchainRepository: typeof Blockchain,

    @InjectModel(Contract)
    private contractRepository: typeof Contract,

    @InjectModel(Collection)
    private collectionRepository: typeof Collection,

    @InjectModel(Wallet)
    private walletRepository: typeof Wallet,

    @InjectModel(Account)
    private accountRepository: typeof Account,

    @InjectModel(SeaportOrder)
    private seaportOrderRepository: typeof SeaportOrder,

    @InjectModel(SeaportOrderAsset)
    private seaportOrderAssetRepository: typeof SeaportOrderAsset,

    @InjectModel(Currency)
    private currencyRepository: typeof Currency,

    private assetExtraService: AssetExtraService,

    private gatewayService: GatewayService,

    private traitService: TraitService,

    private readonly libsService: LibsService,

    private readonly contractService: ContractService,

    private readonly cacheService: CacheService,
    private readonly assetDao: AssetDao,
    private readonly collectionDao: CollectionDao,
    private readonly sequelizeInstance: Sequelize,
    private readonly orderStateService: OrderStateService,
  ) { }

  @Cacheable({
    key: 'asset-find-by-id',
    seconds: 60,
  })
  async findById(id: string): Promise<any> {
    const asset = await this.assetRepository.findOne({
      where: {
        id,
      },
      include: [
        {
          model: Contract,
          as: 'Contract',
        },
        {
          model: AssetAsEthAccount,
          required: false,
          where: {
            quantity: {
              [Op.ne]: '0',
            },
          },
          include: [
            {
              model: Wallet,
              required: false,
              include: [{ model: Account }],
            },
          ],
          order: [['quantity', 'DESC']],
          limit: 10,
        },
      ],
    });
    // review 8 (found by the fault-injection baseline): a well-formed id no
    // asset has dereferenced null (TypeError -> 500)
    if (!asset) throw new HttpException('Asset not found', HttpStatus.NOT_FOUND);

    const assetExtra = await this.assetExtraRepository.findOne({
      attributes: ['block'],
      where: { assetId: id },
    });

    if (assetExtra && assetExtra.block === BlockStatus.BLOCKED) {
      throw new HttpException('Asset has been blocked.', HttpStatus.FORBIDDEN);
    }

    const collection = await this.getAssetCollection(asset);
    // asset.Collection = collection;

    const assetOrder = await this.getAssetOrderInfo(asset.id);
    // asset.order = assetOrder;

    const returnAsset = {
      ...asset.toJSON(),
      Collection: collection,

      order: assetOrder,
    };

    return returnAsset;
  }

  async find(options: FindQuery): Promise<FindResponse> {
    try {
      const query: WhereOptions = {};

      if (options.ownerAddress) {
        // B4: bounded (the ids become an IN list of the paged query)
        const assetAsAccounts = await this.assetAsEthAccountRepository.findAll({
          attributes: ['assetId'],
          where: {
            quantity: {
              [Op.ne]: '0',
            },
            ownerAddress: options.ownerAddress,
          },
          order: [['assetId', 'ASC']],
          limit: HOLDINGS_FILTER_MAX,
        });

        query.id = assetAsAccounts.map((assetAsAccount) => {
          return assetAsAccount.assetId;
        });
      }
      if (
        ((options.ownerAddress && !!query.id.length) ||
          !options.ownerAddress) &&
        options.traits
      ) {
        const assetIds = await this.traitService.getAssetIdsByTraits({
          collectionSlug: options.collectionSlug,
          traits: options.traits,
        });

        this.logger.debug(`# of assets from owner: ${query.id?.length ?? 0}`);
        this.logger.debug(`# of assets from traits table: ${assetIds.length}`);

        if (options.ownerAddress && !!query.id?.length) {
          const filteredAssetIds = assetIds.filter((value) =>
            query.id.includes(value),
          );
          query.id = filteredAssetIds;
        } else if (!options.ownerAddress) {
          query.id = assetIds;
        }
      }

      this.logger.debug(`# of assets to query: ${query.id?.length ?? 0}`);

      if (options.chainId) {
        query.chainId = options.chainId;
      }

      if (options.collectionSlug) {
        const collection = await this.collectionRepository.findOne({
          where: {
            slug: options.collectionSlug,
          },
        });

        const contract = await this.contractRepository.findOne({
          where: {
            address: collection?.contractAddress,
          },
        });

        query.contractId = contract?.id;
      }

      this.logger.debug(`query = ${JSON.stringify(query)}`);

      const results = await this.findAssetsAndCountByQuery(
        query,
        options.limit,
        options.page,
      );

      const count = results.count;
      let rows = results.rows;

      rows = await promise.map(
        rows,
        async (asset) => {
          if (!asset.Contract) {
            return null;
          }

          const collection = await this.getAssetCollection(asset);
          asset.Collection = collection;

          const assetOrder = await this.getAssetOrderInfo(asset.id);
          asset.order = assetOrder;

          return asset;
        },
        { concurrency: 10 },
      );

      // 將一些不合法的 asset 去除
      rows = _.remove(rows, (n) => {
        return n !== null;
      });

      return {
        rows,
        count,
      };
    } catch (err) {
      // review 8 A2: a database outage is not "no assets"
      rethrowInfrastructure(err);
      this.logger.error(err);
      return {
        rows: [],
        count: 0,
      };
    }
  }

  /**
   * Refresh the NFTs a wallet holds. With a third-party NFT API configured
   * the whole wallet is listed; without one it is refreshed over RPC.
   */
  @logRunDuration(new Logger(AssetService.name))
  async updateAssetsByQueue(
    options: UpdateOwnerAssetsFromQueue,
  ): Promise<void> {
    this.logger.debug('updateAssetsByQueue start ...');
    if (!this.gatewayService.hasNftApi(options.chainId)) {
      return this.updateOwnerAssetsOnChain(options);
    }
    try {
      const blockchain = await this.blockchainRepository.findOne({
        where: {
          chainId: options.chainId,
        },
      });

      if (!blockchain) {
        throw new HttpException('unknown chain', HttpStatus.BAD_REQUEST);
      }

      // owner exist assetAsEthAccount
      const oldAssetEthAccounts =
        await this.assetAsEthAccountRepository.findAll({
          attributes: ['id'],
          where: {
            ownerAddress: options.ownerAddress,
          },
          include: [
            {
              model: Asset,
              where: {
                chainId: options.chainId,
              },
            },
          ],
        });
      const oldAssetEthAccountsIds = oldAssetEthAccounts.map(
        (assetEthAccount) => assetEthAccount.id,
      );
      const newAssetEthAccountsIds: string[] = [];
      // B4 (review 3): the same bound as the RPC path (MAX_ASSETS of
      // updateOwnerAssetsOnChain): one refresh reads at most this many NFTs
      const NFT_LIMIT = OWNER_SYNC_NFT_MAX;

      // 已同步的sync个数
      const syncedCount = 0;
      await this.gatewayService.getNftsByOwner(
        options.chainId,
        options.ownerAddress,
        NFT_LIMIT,
        async (page: number, nfts: Nft[]) => {
          this.logger.debug(
            `onPage chainId-${options.chainId} ${page} nfts.length ${nfts.length}`,
          );

          const assetAsEthAccountsValues: {
            assetId: string;
            quantity: string;
            ownerAddress: string;
            contractType: ContractType;
            contractId?: string;
          }[] = await promise
            .map(
              nfts,
              async (nft: Nft) => {
                try {
                  const isInBlacklist = RefreshBlacklist.some(
                    (item) =>
                      item.chainId === options.chainId &&
                      item.address.toLowerCase() ===
                      nft.contract.contractAddress.toLowerCase(),
                  );

                  if (isInBlacklist) {
                    this.logger.debug(
                      `[owner assets ${options.ownerAddress}] asset ${options.chainId}/${nft.contract.contractAddress}/${nft.tokenId} is in refresh blacklist`,
                    );
                    return null;
                  }

                  const collection =
                    await this.collectionDao.findCacheCollection(
                      options.chainId,
                      nft.contract.contractAddress,
                    );
                  if (collection?.block === BlockStatus.BLOCKED) {
                    this.logger.error(`Collection's block is blocked`);
                    return null;
                  }
                  //
                  //
                  const assetKey = {
                    chainId: options.chainId,
                    contractAddress: nft.contract.contractAddress,
                    tokenId: nft.tokenId,
                  };
                  let asset = await this.assetDao.syncAssetOnChain(assetKey, {
                    isSpam: nft.isSpam,
                    rpcEnd: RpcEnd.default,
                    syncOwnerShip: false,
                  });
                  if (!asset) {
                    asset = await this.assetDao.syncAssetByNft(assetKey, nft);
                  }
                  if (asset) {
                    const values = {
                      assetId: asset.id,
                      ownerAddress: options.ownerAddress,
                      contractId: asset.contractId,
                    };
                    if (nft?.contract.contractType === ContractType.ERC721) {
                      return {
                        ...values,
                        quantity: '1',
                        contractType: ContractType.ERC721,
                      };
                    } else if (
                      nft?.contract.contractType === ContractType.ERC1155
                    ) {
                      const quantity = nft.owner.amount
                        ? await this.gatewayService.get1155BalanceOf(
                          options.chainId,
                          nft.contract.contractAddress,
                          options.ownerAddress,
                          nft.tokenId,
                          RpcEnd.default,
                        )
                        : '1';
                      return {
                        ...values,
                        quantity: quantity,
                        contractType: ContractType.ERC1155,
                      };
                    }
                  }
                } catch (err) {
                  this.logger.error(
                    `updateAssetsByQueue sync nft error [${options.chainId}/${nft.contract?.contractAddress}/${nft.tokenId}] ${err?.message}`,
                  );
                }
              },
              { concurrency: 2 },
            )
            .filter((e) => e != null);

          const filters = assetAsEthAccountsValues.map((e) => {
            if (e.contractType === ContractType.ERC721) {
              return { assetId: e.assetId };
            } else if (e.contractType === ContractType.ERC1155) {
              return { assetId: e.assetId, ownerAddress: options.ownerAddress };
            }
          });
          const assetAsEthAccounts =
            await this.assetAsEthAccountRepository.findAll({
              attributes: ['id', 'assetId', 'quantity', 'ownerAddress'],
              where: { [Op.or]: filters },
            });
          this.logger.debug(`assetAsEthAccounts ${assetAsEthAccounts.length}`);
          for (const item of assetAsEthAccountsValues) {
            if (item.contractType === ContractType.ERC721) {
              // review 9 S3: one statement, never a second owner row; a
              // provider answer has no read block (replaces only a row of
              // unknown age)
              await this.assetDao.replaceErc721Owner(
                item.assetId,
                options.ownerAddress,
                item.contractId,
                null,
              );
              const kept = await this.assetAsEthAccountRepository.findOne({
                attributes: ['id'],
                where: { assetId: item.assetId },
              });
              if (kept) newAssetEthAccountsIds.push(kept.id);
              continue;
            }
            let assetEthAccount = assetAsEthAccounts.find(
              (e) => e.assetId == item.assetId,
            );
            if (assetEthAccount) {
              await assetEthAccount.update({
                quantity: item.quantity,
                ownerAddress: options.ownerAddress,
                contractId: item.contractId,
              });
            } else {
              assetEthAccount = await this.assetAsEthAccountRepository.create({
                assetId: item.assetId,
                quantity: item.quantity,
                ownerAddress: options.ownerAddress,
                contractId: item.contractId,
              });
            }
            if (assetEthAccount) {
              newAssetEthAccountsIds.push(assetEthAccount.id);
            }
          }
        },
      );

      // compress oldAssetEthAccountsIds and newAssetEthAccountsIds
      // delete oldAssetEthAccountsIds not in newAssetEthAccountsIds
      const deleteAssetEthAccountsIds = _.difference(
        oldAssetEthAccountsIds,
        newAssetEthAccountsIds,
      );
      this.logger.debug(
        `newAssetEthAccountsIds ${JSON.stringify(newAssetEthAccountsIds)}`,
      );
      this.logger.debug(
        `deleteAssetEthAccountsIds ${JSON.stringify(
          deleteAssetEthAccountsIds,
        )}`,
      );
      // review 10 T3: the ids were recorded at the start; meanwhile the NFT
      // poller may have rewritten a row in place (another owner, read from
      // chain), and a lagging provider may not list a token the chain says
      // the wallet owns. An unknown-age absence deletes only a row that
      // still names this wallet with an owner of unknown age.
      await this.assetDao.deleteUnlistedOwnerRows(deleteAssetEthAccountsIds, options.ownerAddress);
    } catch (err) {
      // review 8 A2: an infrastructure failure fails the job (Bull retries
      // it); as found the job succeeded with the wallet half refreshed
      rethrowInfrastructure(err);
      this.logger.error(err);
      return Promise.resolve();
    }
    this.logger.debug('updateAssetsByQueue end ...');
  }

  /**
   * RPC-only version of updateAssetsByQueue. RPC can not list "everything a
   * wallet owns", so this
   * 1. re-reads from chain every asset the DB says the wallet holds, and
   * 2. looks the wallet up in every ERC721 contract already known to the DB
   *    (ERC721Enumerable; other contracts are kept current by the NFT
   *    transfer poller).
   */
  async updateOwnerAssetsOnChain(
    options: UpdateOwnerAssetsFromQueue,
  ): Promise<void> {
    const MAX_ASSETS = OWNER_SYNC_NFT_MAX;
    const MAX_CONTRACTS = 50;
    const ownerAddress = options.ownerAddress.toLowerCase();
    const chainId = options.chainId;
    try {
      const assetKeys = new Map<
        string,
        { contractAddress: string; tokenId: string; isErc1155: boolean }
      >();
      const addAssetKey = (
        contractAddress: string,
        tokenId: string,
        isErc1155: boolean,
      ) =>
        assetKeys.set(`${contractAddress}:${tokenId}`, {
          contractAddress,
          tokenId,
          isErc1155,
        });

      const heldAssets = await this.assetAsEthAccountRepository.findAll({
        attributes: ['id'],
        where: { ownerAddress },
        include: [
          {
            attributes: ['tokenId'],
            model: Asset,
            required: true,
            where: { chainId },
            include: [
              { attributes: ['address', 'schemaName'], model: Contract },
            ],
          },
        ],
        limit: MAX_ASSETS,
      });
      for (const held of heldAssets) {
        addAssetKey(
          held.Asset.Contract.address,
          held.Asset.tokenId,
          held.Asset.Contract.schemaName === ContractType.ERC1155,
        );
      }

      const erc721Contracts = await this.contractRepository.findAll({
        attributes: ['address'],
        where: { chainId, schemaName: ContractType.ERC721 },
        limit: MAX_CONTRACTS,
      });
      for (const contract of erc721Contracts) {
        try {
          const tokenIds =
            await this.gatewayService.getErc721TokenIdsByOwnerOnChain(
              chainId,
              contract.address,
              ownerAddress,
              MAX_ASSETS,
            );
          tokenIds.forEach((tokenId) =>
            addAssetKey(contract.address, tokenId, false),
          );
        } catch (err) {
          this.logger.debug(
            `updateOwnerAssetsOnChain skip ${contract.address}: ${err?.message}`,
          );
        }
      }

      await promise.map(
        [...assetKeys.values()].slice(0, MAX_ASSETS),
        ({ contractAddress, tokenId, isErc1155 }) =>
          // ERC721: the owner is re-read from chain.
          // ERC1155: the wallet's balance is re-read from chain.
          this.assetDao.syncAssetOnChain(
            { chainId, contractAddress, tokenId },
            isErc1155
              ? { fromAddress: ownerAddress, toAddress: ownerAddress }
              : undefined,
          ),
        { concurrency: 2 },
      );
    } catch (err) {
      this.logger.error(err);
    }
    this.logger.debug('updateOwnerAssetsOnChain end ...');
  }

  async getAssetsByContractAddress(
    options: GetAssetByContractQuery,
  ): Promise<FindResponse> {
    try {
      if (options.page <= 0) {
        throw new HttpException('page must be greater than 0', HttpStatus.BAD_REQUEST);
      }

      if (options.limit <= 0) {
        throw new HttpException('limit must be greater than 0', HttpStatus.BAD_REQUEST);
      }

      const contract = await this.contractRepository.findOne({
        where: {
          address: options.contractAddress,
          chainId: options.chainId,
        },
      });

      if (!contract) {
        throw new HttpException('contract not found', HttpStatus.BAD_REQUEST);
      }

      const { count, rows } = await this.assetRepository.findAndCountAll({
        where: {
          contractId: contract.id,
          ...(options.traits && {
            id: {
              [Op.in]: this.traitService.getTraitLiteral(options.traits),
            },
          }),
        },
        include: [
          { model: Contract },
          {
            model: AssetAsEthAccount,
            where: {
              quantity: {
                [Op.ne]: '0',
              },
            },
            order: [['quantity', 'DESC']],
            limit: 50,
          },
        ],
        limit: options.limit,
        offset: (options.page - 1) * options.limit,
        // review 8: a total order (pages neither repeat nor skip; was none)
        order: [['id', 'ASC']],
        replacements: {
          chainId: options.chainId,
          contractAddress: options.contractAddress,
          ...(options.traits && this.traitService.getParameter(options.traits)),
        },
      });

      return {
        rows,
        count,
      };
    } catch (err) {
      this.logger.error(err);
      return promise.reject(err);
    }
  }

  async getAssetsByUsername(
    username: string,
    chainId: string | null,
    limit: number,
    page: number,
  ) {
    try {
      const account = await this.accountRepository.findOne({
        where: {
          username,
        },
      });

      if (!account) {
        throw new HttpException('account not found', HttpStatus.BAD_REQUEST);
      }

      const wallets = await this.walletRepository.findAll({
        where: {
          accountId: account.id,
        },
      });

      if (wallets.length === 0) {
        return {
          rows: [],
          count: 0,
        };
      }

      const ownerAddressList = _.map(wallets, (wallet) => {
        return wallet.address.toLowerCase();
      });

      // B4: bounded (the ids become an IN list of the paged query); a zero
      // balance is not a holding
      const assets = await this.assetAsEthAccountRepository.findAll({
        attributes: ['assetId'],
        where: {
          ownerAddress: ownerAddressList,
          quantity: { [Op.ne]: '0' },
        },
        order: [['assetId', 'ASC']],
        limit: HOLDINGS_FILTER_MAX,
      });

      if (assets.length === 0) {
        return {
          rows: [],
          count: 0,
        };
      }

      const assetIds = _.map(assets, (asset) => {
        return asset.assetId;
      });

      const assetQuery: WhereOptions = {
        id: assetIds,
      };

      if (chainId) {
        assetQuery.chainId = chainId;
      }

      const results = await this.findAssetsAndCountByQuery(
        assetQuery,
        limit,
        page,
      );

      let rows = results.rows;
      const count = results.count;

      rows = await promise.map(
        rows,
        async (asset) => {
          if (!asset.Contract) {
            return null;
          }

          const collection = await this.getAssetCollection(asset);
          asset.Collection = collection;

          const assetOrder = await this.getAssetOrderInfo(asset.id);
          asset.order = assetOrder;

          return asset;
        },
        { concurrency: 10 },
      );

      return {
        rows,
        count,
      };
    } catch (err) {
      this.logger.error(err);
      return promise.reject(err);
    }
  }

  @Cacheable({
    key: 'update-asset-owners',
    seconds: 60 * 10,
  })
  async updateAssetOwners(options: UpdateAssetsMetadataFromQueue) {
    let totalOwners = '0';
    const asset = await this.assetRepository.findOne({
      attributes: ['id', 'totalOwners'],
      where: {
        chainId: options.chainId,
        tokenId: options.tokenId,
      },
      include: [
        {
          attributes: ['id', 'schemaName'],
          model: Contract,
          where: {
            address: options.contractAddress.toLowerCase(),
            chainId: options.chainId,
          },
        },
      ],
    });

    if (!asset) {
      this.logger.debug(
        `updateAssetOwners asset not found ${options.chainId}/${options.contractAddress}/${options.tokenId}`,
      );
      return false;
    }
    if (asset.Contract.schemaName != ContractType.ERC1155) {
      this.logger.debug(
        `updateAssetOwners asset not erc1155 ${options.chainId}/${options.contractAddress}/${options.tokenId}`,
      );
      return false;
    }

    try {
      totalOwners = await this.gatewayService.getAssetTotalOwners(
        options.chainId,
        options.contractAddress,
        options.tokenId,
      );
    } catch (err) {
      this.logger.debug(
        `updateAssetOwners getAssetTotalOwners error ${options.chainId}/${options.contractAddress}/${options.tokenId}`,
      );
      totalOwners = null;
    }
    // no NFT API (or it failed): count the holders known to the DB
    if (totalOwners == null) {
      totalOwners = (
        await this.assetAsEthAccountRepository.count({
          where: {
            assetId: asset.id,
          },
        })
      ).toString();
    }

    if (asset.totalOwners === +totalOwners) {
      this.logger.debug(
        `updateAssetOwners totalOwners not changed ${options.chainId}/${options.contractAddress}/${options.tokenId}`,
      );
      return false;
    }

    this.logger.debug(
      `updateAssetOwners totalOwners changed ${options.chainId}/${options.contractAddress}/${options.tokenId} ${asset.totalOwners} -> ${totalOwners}`,
    );
    asset.set({
      totalOwners: totalOwners,
    });
    await asset.save({ silent: true });
    return true;
  }

  // return asset simple info, blocked collection asset are not filtered out
  async getAssetSimpleInfo(assetKey: AssetKey): Promise<SimpleAsset> {
    const asset = await this.assetRepository.findOne({
      attributes: ['id', 'name', 'imageUrl', 'imagePreviewUrl'],
      where: {
        chainId: assetKey.chainId,
        tokenId: assetKey.tokenId,
      },
      include: [
        {
          model: Contract,
          attributes: ['id', 'address'],
          where: {
            address: assetKey.contractAddress,
            chainId: assetKey.chainId,
          },
        },
      ],
    });

    if (!asset) {
      return null;
    }

    return {
      contractAddress: asset.Contract.address,
      tokenId: asset.tokenId,
      chainId: assetKey.chainId,
      name: asset.name,
      imageUrl: asset.imageUrl,
      imagePreviewUrl: asset.imagePreviewUrl,
    };
  }

  async getAssetDetailInfo(opts: FindByFamily) {
    const chainId: string = await this.libsService.findChainIdByChainShortName(
      opts.chainShortName,
    );
    const asset = await this.assetRepository.findOne({
      attributes: ['id'],
      where: {
        chainId,
        tokenId: opts.tokenId,
      },
      include: [
        {
          model: Contract,
          as: 'Contract',
          where: {
            chainId,
            address: opts.contractAddress,
          },
        },
      ],
    });
    const _findAssetDetailById = async (assetId) => {
      const extra = await this.assetExtraRepository.findOne({
        where: { assetId: assetId },
        include: [
          { model: Collection, as: 'Collection', required: false },
          { model: Asset, as: 'Asset', required: false },
          { model: Contract, as: 'Contract', required: false },
        ],
      });
      if (
        extra.block === BlockStatus.BLOCKED ||
        extra.Collection.block === BlockStatus.BLOCKED
      ) {
        throw new HttpException(
          'Asset has been blocked.',
          HttpStatus.FORBIDDEN,
        );
      }
      const assetInfo: any = { ...extra.Asset.toJSON() };
      assetInfo.Contract = extra.Contract;
      assetInfo.Collection = extra.Collection;
      assetInfo.collectionOwnerAddress = extra.Collection.ownerAddress;
      // const assetAsEthAccounts = await this.assetAsEthAccountRepository.findAll(
      //   {
      //     attributes: ['id', 'quantity'],
      //     where: { assetId: assetId },
      //   },
      // );
      // const total: BigNumber = assetAsEthAccounts.reduce(
      //   (acc, assetAsEthAccount) => {
      //     return acc.plus(assetAsEthAccount.quantity);
      //   },
      //   new BigNumber(0),
      // );
      assetInfo.total = extra.Asset.totalOwners.toString();

      assetInfo.viewCount = extra.viewCount;
      assetInfo.rarityRanking = extra.rarityRanking;

      return assetInfo;
    };

    if (asset) {
      this.checkAssetOrderStatus(asset.id).catch((err) =>
        this.logger.warn(`checkAssetOrderStatus: ${err.message}`),
      );
      inBackground(this.logger, 'updateAssetOwners', this.updateAssetOwners({
        chainId: chainId as ChainId,
        contractAddress: opts.contractAddress,
        tokenId: opts.tokenId,
      }));
      return _findAssetDetailById(asset.id);
    } else {
      this.logger.warn('asset not found');
      const newAsset = await this.assetDao.syncAssetOnChain({
        contractAddress: opts.contractAddress,
        chainId: chainId as any,
        tokenId: opts.tokenId,
      });
      if (!newAsset) {
        throw new HttpException('Asset not found', 404);
      }
      return _findAssetDetailById(newAsset.id);
    }
  }

  /**
   * The asset page is about to show this asset's best listing and best
   * offer: ask the chain whether they can still be filled (the maker may have
   * moved the token, the bidder may have spent the money - neither produces
   * an event this server sees). An order that can not is taken out of the
   * running, and the next best one is checked in turn.
   */
  async checkAssetOrderStatus(assetId: string) {
    const MAX_ORDERS_PER_VIEW = 5;
    for (const column of ['bestListingOrderId', 'bestOfferOrderId'] as const) {
      const checked = new Set<string>();
      for (let i = 0; i < MAX_ORDERS_PER_VIEW; i++) {
        const extra = await this.assetExtraRepository.findOne({
          attributes: ['id', column],
          where: { assetId },
        });
        const orderId = extra?.[column];
        if (!orderId || checked.has(orderId)) {
          break;
        }
        checked.add(orderId);
        try {
          await this.orderStateService.revalidateThrottled(orderId);
        } catch (err) {
          this.logger.warn(
            `checkAssetOrderStatus ${assetId} order ${orderId}: ${err.message}`,
          );
          break;
        }
      }
    }
  }

  async findAssetsAndCountByQuery(
    query: WhereOptions,
    limit: number,
    page: number,
  ) {
    return await this.assetRepository.findAndCountAll({
      where: query,
      // distinct: true,
      include: [
        {
          model: Contract,
          as: 'Contract',
        },
        // {
        //   model: AssetAsEthAccount,
        //   include: [
        //     {
        //       model: Wallet,
        //       include: [{ model: Account }],
        //     },
        //   ],
        //   order: [
        //     ['updatedAt', 'DESC'],
        //     ['quantity', 'DESC'],
        //   ],
        //   limit: 50,
        // },
        {
          attributes: ['id'],
          model: AssetExtra,
          where: {
            block: BlockStatus.NORMAL,
          },
        },
      ],
      order: [
        ['createdAt', 'DESC'],
        // [AssetAsEthAccount, 'updatedAt', 'DESC'], TODO: not work, need support this.
        [Contract, 'address'],
        // ['token_id', 'ASC'],
      ],
      limit,
      offset: (page - 1) * limit,
    });
  }

  // U4 / U12 (review 4): exploreAssetsByOpts was removed — no caller since
  // GET explore/assets_old was removed (B4, review 3); it filtered orders with
  // `isFillable` only, loaded every fillable order of every chain unbounded,
  // and used string keys '$or' that Sequelize takes for column names.

  async getAssetsCollections(assets: Asset[]) {
    if (!assets || assets.length === 0) {
      return [];
    }

    const conditions = assets.map((asset) => ({
      contractAddress: asset.Contract.address,
      chainId: asset.Contract.chainId,
    }));

    // Deduplicate conditions
    const uniqueConditions = _.uniqWith(conditions, _.isEqual);

    const collections = await this.collectionRepository.findAll({
      where: {
        [Op.or]: uniqueConditions,
      },
    });

    return collections;
  }

  async getAssetsOrderInfo(assetIds: string[]) {
    if (!assetIds || assetIds.length === 0) {
      return {};
    }

    // Fetch AssetExtra with bestListingOrder and bestOfferOrder
    const assetExtras = await this.assetExtraRepository.findAll({
      where: {
        assetId: {
          [Op.in]: assetIds,
        },
      },
      include: [
        // U4: a stored pointer may lag the order's state (30 s cron)
        {
          model: SeaportOrder,
          as: 'bestListingOrder',
          required: false,
          where: offerableWhere({}, 'bestListingOrder'),
        },
        {
          model: SeaportOrder,
          as: 'bestOfferOrder',
          required: false,
          where: offerableWhere({}, 'bestOfferOrder'),
        },
      ],
    });

    const result = {};
    assetIds.forEach((id) => {
      result[id] = { listing: null, offer: null };
    });

    assetExtras.forEach((extra) => {
      if (extra.bestListingOrder) {
        result[extra.assetId].listing = {
          offerer: extra.bestListingOrder.offerer,
          price: extra.bestListingOrder.price,
          priceSymbol: extra.bestListingSymbol,
          hash: extra.bestListingOrder.hash,
          category: extra.bestListingOrder.category,
          startTime: new Date(extra.bestListingOrder.startTime * 1000),
          endTime: new Date(extra.bestListingOrder.endTime * 1000),
          platformType: extra.bestListingPlatformType,
        };
      }

      if (extra.bestOfferOrder) {
        result[extra.assetId].offer = {
          offerer: extra.bestOfferOrder.offerer,
          price: extra.bestOfferOrder.price,
          priceSymbol: extra.bestOfferSymbol,
          hash: extra.bestOfferOrder.hash,
          category: extra.bestOfferOrder.category,
          startTime: new Date(extra.bestOfferOrder.startTime * 1000),
          endTime: new Date(extra.bestOfferOrder.endTime * 1000),
          platformType: extra.bestOfferPlatformType,
        };
      }
    });

    return result;
  }

  /**
   * The asset's collection row, or null. Read-only: it is called by GET
   * routes (assets, assets/:id, assets/username/:username,
   * explore/assets_old), and a read never creates a row (round 1 / review 3:
   * it ran findOrCreateCollection and rewrote owner_address). Collections are
   * created by the importer (decision 16); the owner is refreshed by
   * `GET collections/:slug/owner`.
   */
  async getAssetCollection(asset: Asset): Promise<Collection | null> {
    return await this.collectionRepository.findOne({
      where: {
        contractAddress: asset.Contract.address,
        chainId: asset.Contract.chainId,
      },
    });
  }

  async getAssetOrderInfo(assetId: string) {
    const result = await this.getAssetsOrderInfo([assetId]);
    return result[assetId] || { listing: null, offer: null };
  }

  async updateAssetTotalOwners(
    contractAddress: string,
    tokenId: string,
    chainId: ChainId,
  ) {
    const asset = await this.assetRepository.findOne({
      attributes: ['id', 'totalOwners'],
      where: {
        tokenId,
        chainId,
      },
      include: [
        {
          attributes: ['id', 'schemaName'],
          model: Contract,
          where: {
            address: contractAddress,
          },
        },
      ],
    });

    if (!asset) {
      return;
    }

    // owners count from Moralis, or the holders known to the DB without it
    const totalOwners =
      (await this.gatewayService.getAssetTotalOwners(
        chainId,
        contractAddress,
        tokenId,
      )) ??
      (await this.assetAsEthAccountRepository.count({
        where: { assetId: asset.id },
      }));

    asset.totalOwners = +totalOwners;
    await asset.save({ silent: true });
  }

  async syncAssetUserHolding(query: GetAssetUserHolding) {
    // check have ownerAddress or username
    if (!query.ownerAddress && !query.username) {
      throw new HttpException(
        'ownerAddress or username is required',
        HttpStatus.BAD_REQUEST,
      );
    }

    const walletAddresses = [];

    if (query.ownerAddress) {
      walletAddresses.push(query.ownerAddress);
    }

    if (query.username) {
      const wallets = await this.walletRepository.findAll({
        attributes: ['address'],
        include: [
          {
            model: Account,
            attributes: ['username'],
            where: {
              username: query.username,
            },
          },
        ],
      });

      if (!wallets.length) {
        return;
      }

      walletAddresses.push(...wallets.map((wallet) => wallet.address));
    }

    const asset = await this.assetRepository.findOne({
      attributes: ['id'],
      where: {
        tokenId: query.tokenId,
        chainId: query.chainId,
      },
      include: [
        {
          model: Contract,
          attributes: ['id', 'schemaName'],
          where: {
            address: query.contractAddress,
            chainId: query.chainId,
          },
        },
      ],
    });

    if (!asset) {
      throw new HttpException('asset not found', HttpStatus.BAD_REQUEST);
    }

    if (asset.Contract.schemaName === ContractType.ERC721) {
      const owner = (
        await this.gatewayService.getOwnersByTokenOnChain(
          query.chainId,
          query.contractAddress,
          query.tokenId,
        )
      )[0]?.ownerAddress?.toLowerCase();

      await this.updateAssetOwnershipByAssetId({
        assetId: asset.id,
        ownerAddress: owner,
        amount: '1',
        schemaName: ContractType.ERC721,
      });

      return walletAddresses.map((walletAddress) => {
        return {
          ownerAddress: walletAddress,
          amount: owner === walletAddress ? '1' : '0',
        };
      });
    } else if (asset.Contract.schemaName === ContractType.ERC1155) {
      const ownersAmount: { ownerAddress: string; amount: string }[][] =
        promise.map(walletAddresses, async (walletAddress) => {
          return await this.gatewayService.getOwnersByTokenOnChain(
            query.chainId,
            query.contractAddress,
            query.tokenId,
            walletAddress,
          );
        });

      const returnOwnersAmount = ownersAmount.map((owner) => {
        inBackground(this.logger, 'updateAssetOwnershipByAssetId', this.updateAssetOwnershipByAssetId({
          assetId: asset.id,
          ownerAddress: owner[0].ownerAddress.toLowerCase(),
          amount: owner[0].amount,
          schemaName: asset.Contract.schemaName as ContractType,
        }));

        return {
          ownerAddress: owner[0].ownerAddress.toLowerCase(),
          amount: owner[0].amount,
        };
      });

      return returnOwnersAmount;
    }
  }

  async getAssetUserHolding(query: GetAssetUserHolding): Promise<string> {
    // if no ownerAddress and username, return
    if (!query.ownerAddress && !query.username) {
      return;
    }

    if (query.ownerAddress) {
      const assetAsEthAccount = await this.assetAsEthAccountRepository.findOne({
        include: [
          {
            model: Asset,
            where: {
              tokenId: query.tokenId,
              chainId: query.chainId,
            },
            include: [
              {
                model: Contract,
                where: {
                  address: query.contractAddress,
                },
              },
            ],
          },
          {
            model: Wallet,
            required: true,
            where: {
              address: query.ownerAddress,
            },
          },
        ],
      });

      if (!assetAsEthAccount) {
        return;
      }

      return assetAsEthAccount.quantity;
    }

    if (query.username) {
      const wallets = await this.walletRepository.findAll({
        include: [
          {
            model: Account,
            where: {
              username: query.username,
            },
          },
        ],
      });

      if (!wallets.length) {
        return;
      }

      const walletAddresses = wallets.map((wallet) => wallet.address);
      const assetAsAccount = await this.assetAsEthAccountRepository.findOne({
        include: [
          {
            model: Asset,
            where: {
              tokenId: query.tokenId,
              chainId: query.chainId,
            },
            include: [
              {
                model: Contract,
                where: {
                  address: query.contractAddress,
                },
              },
            ],
          },
        ],
        where: {
          ownerAddress: {
            [Op.in]: walletAddresses,
          },
        },
      });

      if (!assetAsAccount) {
        return;
      }

      return assetAsAccount.quantity;
    }
  }

  parseAsset(asset) {
    return {
      contractId: asset.Contract?.id,
      contractName: asset.Contract?.name,
      contractAddress: asset.Contract?.address,
      contractType: asset.Contract?.schemaName,
      contractChainId: asset.Contract?.chainId,
      assetId: asset.id,
      assetName: asset.name,
      assetImageUrl: asset.imageUrl,
      assetImagePreviewUrl: asset.imagePreviewUrl,
      assetAnimationUrl: asset.animationUrl,
      assetAnimationType: asset.animationType,
      assetDescription: asset.description,
      assetBackgroundColor: asset.backgroundColor,
      assetExternalUrl: asset.externalUrl,
      assetTraits: asset.traits,
      assetXTraits: asset.Xtraits,
      assetTokenUri: asset.tokenUri,
      assetImageData: 'TBD',
      assetTokenId: asset.tokenId,
      assetTotalOwners: asset.totalOwners,
      assetTotalAmount: asset.totalAmount,
      assetLikesCount: asset.likesCount,
      collectionId: asset.Collection?.id,
      collectionChainShortName: asset.Collection?.chainShortName,
      collectionSlug: asset.Collection?.slug,
      collectionName: asset.Collection?.name,
      collectionContractAddress: asset.Collection?.contractAddress,
      collectionServiceFee: asset.Collection?.serviceFee,
      // U14: the full fee triple, as the single-asset shape
      collectionCreatorFee: asset.Collection?.creatorFee,
      collectionCreatorFeeAddress: asset.Collection?.creatorFeeAddress,
      collectionIsCreatorFee: asset.Collection?.isCreatorFee,
      collectionOwnerAddress: asset.Collection?.ownerAddress,
      collectionLogoImageUrl: asset.Collection?.logoImageUrl,
      collectionExternalLinks: asset.Collection?.externalLinks,
      collectionIsVerified: asset.Collection?.isVerified,
      owners: asset.AssetAsEthAccount?.map((owner) => {
        return {
          username: owner.Wallet?.Account?.username,
          avatarUrl: owner.Wallet?.Account?.avatarUrl,
          ownerAddress: owner.ownerAddress,
          quantity: owner.quantity,
          updatedAt: owner.updatedAt,
        };
      }),
      order: asset.order ? asset.order : null,
    };
  }

  async getAssetCount(filter: AssetCountDTO) {
    if (filter.username) {
      const count = await this.assetAsEthAccountRepository.count({
        where: {
          '$Wallet.Account.username$': filter.username,
          '$Asset.chain_id$': MAIN_CHAIN_IDS,
        },
        include: [
          { model: Asset, as: 'Asset' },
          { model: Wallet, required: false, include: [{ model: Account, as: 'Account' }] },
        ],
      });
      return { count };
    }
  }

  /**
   * sync all nfts of collection by rpc.
   * @param chainId
   * @param contractAddress
   * @param concurrency
   */
  async syncCollection(user: Account, dto: SyncCollectionDTO) {
    this.logger.log(`syncCollection ${user?.id} dto ${JSON.stringify(dto)}`);

    const isInBlacklist = RefreshBlacklist.some(
      (item) =>
        item.chainId === dto.chainId &&
        item.address.toLowerCase() === dto.contractAddress.toLowerCase(),
    );

    if (isInBlacklist) {
      this.logger.log(
        `syncCollection dto ${JSON.stringify(dto)} is in blacklist`,
      );
      return;
    }

    const chainId = dto.chainId as ChainId;
    const contractAddress = dto.contractAddress;
    if (!chainId || !contractAddress) {
      return;
    }

    // S14: only the contract's owner() on the configured chain, read now
    // (CollectionDao.isAccountContractOwner, as PUT collections/:slug); the
    // owner_address stored with the row goes stale when ownership moves.
    const collection =
      +chainId === ActiveChainConfig.id
        ? await this.collectionRepository.findOne({
            attributes: ['id'],
            where: {
              contractAddress: contractAddress,
              chainId: chainId,
            },
          })
        : null;
    if (
      !user?.id ||
      !collection ||
      !(await this.collectionDao.isAccountContractOwner(user.id, contractAddress))
    ) {
      throw new HttpException('no permission', HttpStatus.FORBIDDEN);
    }

    const cacheKey = `Collection:sysCollection:${chainId}:${contractAddress}`;
    const taskState = await this.cacheService.getCache<boolean>(cacheKey);

    if (dto.cancel) {
      if (taskState) {
        await this.cacheService.delCache(cacheKey);
        return 'Task is canceled';
      } else {
        return 'Task is not running';
      }
    } else {
      if (taskState) {
        // send to slack channel for running task is start
        return 'Task is running';
      }
    }
    // auto close task 12 hour later.
    await this.cacheService.setCache<boolean>(cacheKey, true, 12 * 60 * 60);

    const assets = await this.assetRepository.findAll({
      attributes: ['tokenId', 'imageUrl'],
      where: {
        '$Contract.address$': contractAddress,
        chainId: chainId,
      },
      include: [{ model: Contract, as: 'Contract', attributes: [] }],
      order: [['createdAt', 'DESC']],
      limit: dto.assetNum,
    });
    // this.logger.debug(`assets.length ${assets.length}`);
    // this.logger.debug(`assets ${JSON.stringify(assets)}`);
    const startTime = new Date().getTime();
    let skipCount = 0;
    let syncedCount = 0;

    asyncConcurrent(
      assets,
      async (asset) => {
        const state = await this.cacheService.getCache<boolean>(cacheKey);
        if (!state) {
          throw new Error(
            `syncCollection canceled : ${chainId} ${contractAddress}`,
          );
        }
        if (!dto.force && asset.imageUrl && asset.imageUrl != '') {
          // do not sync asset if metadata is not null
          // this.logger.debug(`imageUrl ${asset.imageUrl}`);
          skipCount++;
          this.logger.log(
            `syncCollection asset ship : ${chainId} ${contractAddress} ${asset.tokenId} skipCount ${skipCount}`,
          );
        } else {
          try {
            const newAsset = await this.assetDao.syncAssetOnChain(
              {
                contractAddress,
                tokenId: asset.tokenId,
                chainId: chainId,
              },
              { rpcEnd: RpcEnd.default },
            );
            syncedCount++;
            this.logger.log(
              `syncCollection asset ok : ${chainId} ${contractAddress} ${asset.tokenId} syncedCount ${syncedCount}`,
            );
          } catch (e) {
            this.logger.error(`${JSON.stringify(e)}`);
          }
        }
      },
      4,
    )
      .then(() => {
        const endTime = new Date().getTime();
        const timespan = Math.round((endTime - startTime) / 1000);
        this.logger.log(
          `syncCollection completed ${chainId} ${contractAddress} cost time ${timespan} second`,
        );

      })
      .catch((e) => {
        // Send syncCollection Error message to Channel
        this.logger.log(`syncCollection error, ${e.toString()}`);
      })
      .finally(async () => {
        this.logger.debug('syncCollection finally');
        await this.cacheService.delCache(cacheKey);
      });
    return 'Task start running';
  }

  /**
   * 給定 assetId, schemaName(contractType), ownerAddress, amount 來更新 asset_as_eth_account 的 ownerAddress
   * 注：如果需要從鏈上拿 ERC1155 的 balance，請使用 transferAssetOwnershipOnchain
   * @param param
   * @returns
   */
  async updateAssetOwnershipByAssetId(param: updateAssetOwnershipByAssetId) {
    this.logger.debug(
      `[updateAssetOwnershipByAssetId] param ${JSON.stringify(param)}`,
    );
    if (!param.assetId) {
      this.logger.debug(
        `[updateAssetOwnershipByAssetId] assetId is required ${JSON.stringify(
          param,
        )}`,
      );
      return false;
    }
    if (!param.schemaName) {
      this.logger.debug(
        `[updateAssetOwnershipByAssetId] schemaName is required ${JSON.stringify(
          param,
        )}`,
      );
      return false;
    }
    if (!param.ownerAddress) {
      this.logger.debug(
        `[updateAssetOwnershipByAssetId] ownerAddress is required ${JSON.stringify(
          param,
        )}`,
      );
      return false;
    }

    const assetId = param.assetId;
    const contractType = param.schemaName;
    const ownerAddress = param.ownerAddress.toLowerCase();

    // ERC721
    if (contractType == ContractType.ERC721) {
      // review 9 S3: one statement, never a second owner row (read block
      // unknown: replaces only a row of unknown age)
      const asset = await this.assetRepository.findByPk(assetId, {
        attributes: ['contractId'],
      });
      if (asset) {
        await this.assetDao.replaceErc721Owner(assetId, ownerAddress, asset.contractId, null);
      }
      return true;
    }

    // ERC1155
    if (contractType == ContractType.ERC1155) {
      const toAssetAsEthAccount =
        await this.assetAsEthAccountRepository.findOne({
          attributes: ['id', 'quantity'],
          where: {
            assetId,
            ownerAddress,
          },
        });

      //                  | 沒找到資料 | 有找到資料
      // new quantity =0  |   無視    |    刪除
      // new quantity >0  |   新增    |    更新
      if (toAssetAsEthAccount) {
        if (param.amount == '0') {
          await this.assetAsEthAccountRepository.destroy({
            where: {
              id: toAssetAsEthAccount.id,
            },
          });
        } else {
          await this.assetAsEthAccountRepository.update(
            {
              ownerAddress,
              quantity: param.amount,
            },
            {
              where: {
                id: toAssetAsEthAccount.id,
              },
            },
          );
        }
      } else {
        if (param.amount == '0') {
          return false;
        } else {
          const asset = await this.assetRepository.findByPk(assetId, {
            attributes: ['contractId'],
          });
          if (asset) {
            await this.assetAsEthAccountRepository.create({
              assetId,
              ownerAddress,
              quantity: param.amount,
              contractId: asset.contractId,
            });
          }
        }
      }

      this.logger.debug(
        `[updateAssetOwnershipByAssetId] updateAssetOwnershipByAssetId success ${JSON.stringify(
          param,
        )}`,
      );

      return true;
    }
  }

  /**
   * Refreshes the stored owner(s) of a token after a transfer was seen in a
   * transaction. Everything written is read from the chain (AssetDao); the
   * addresses of the log only select which ERC-1155 balances to refresh.
   */
  async transferAssetOwnershipOnchain(
    param: TransferAssetOwnershipOnchain,
    option?: { rpcEnd?: RpcEnd },
  ) {
    return this.assetDao.syncOwnershipFromChain(param, option);
  }
}
