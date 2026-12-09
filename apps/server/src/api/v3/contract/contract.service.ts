import { TraitService } from '@/api/v3/trait/trait.service';
import { isImportableNftContract } from '@/common/utils/nft-whitelist';
import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { Promise as promise } from 'bluebird';
import {
  Contract,
  Blockchain,
  Asset,
  AssetAsEthAccount,
  Collection,
  Wallet,
} from '@/model/entities';
import { ChainId } from '@/common/utils/types';
import { Nft } from '@/core/third-party-api/gateway/gateway.interface';
import { GatewayService } from '@/core/third-party-api/gateway/gateway.service';
import { LibsService } from '@/common/libs/libs.service';
import { ContractType } from '@/core/third-party-api/gateway/constants';
import { UpdateContractAssetsFromQueue } from '@/api/v3/asset/asset.interface';
import { Sequelize } from 'sequelize-typescript';
import { ConfigurationService } from '@/configuration';
import { InjectModel } from '@nestjs/sequelize';
import { ProviderTokens } from '@/model/providers';
import { CacheService } from '@/common/cache';
import { UpdateTrait } from '../trait/trait.interface';
import { CollectionDao } from '@/core/dao/collection-dao';
import { AssetDao } from '@/core/dao/asset-dao';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { RefreshBlacklist } from '../asset/constants';
import { inBackground } from '@/common/utils/background';
import { boundedAssetMetadata } from '@/core/dao/metadata-limits';
import { urlsToHost } from '@/core/exception/redact';

@Injectable()
export class ContractService {
  private readonly logger = new Logger(ContractService.name);

  constructor(
    @InjectModel(Contract)
    private contractRepository: typeof Contract,

    @InjectModel(Blockchain)
    private blockchainRepository: typeof Blockchain,

    @InjectModel(Asset)
    private assetRepository: typeof Asset,

    @InjectModel(AssetAsEthAccount)
    private assetAsEthAccountRepository: typeof AssetAsEthAccount,

    @InjectModel(Collection)
    private collectionRepository: typeof Collection,

    @InjectModel(Wallet)
    private walletRepository: typeof Wallet,

    @Inject(ProviderTokens.Sequelize)
    private readonly sequelize: Sequelize,

    private gatewayService: GatewayService,
    private libsService: LibsService,
    private traitService: TraitService,
    private readonly configService: ConfigurationService,
    private readonly cacheService: CacheService,
    private readonly collectionDao: CollectionDao,
    private readonly assetDao: AssetDao,
    private readonly extraDao: AssetExtraDao,
  ) {}

  async findOne(chainId: ChainId, contractAddress: string) {
    try {
      return await this.contractRepository.findOne({
        where: {
          address: contractAddress,
          chainId,
        },
      });
    } catch (err) {
      this.logger.error(err);
      return promise.reject(err);
    }
  }

  async isContractOwner(
    chainId: ChainId,
    contractAddress: string,
    ownerAddress: string,
  ) {
    const cOwner = (
      await this.gatewayService.getContractOwnerOnChain(chainId, [
        contractAddress,
      ])
    ).shift();

    return cOwner.ownerAddress.toLowerCase() == ownerAddress.toLowerCase();
  }

  /**
   * Sync every NFT of a contract into the DB, from the configured NFT API or,
   * without one, by enumerating the contract over RPC (ERC721Enumerable).
   */
  async updateAssetsByQueue(
    options: UpdateContractAssetsFromQueue,
  ): Promise<void> {
    try {
      // decision 16 / R21: with an NFT whitelist only its collections are imported
      if (!isImportableNftContract(options.contractAddress)) {
        this.logger.warn(
          `contract ${options.chainId}/${options.contractAddress} is not of a whitelisted collection`,
        );
        return null;
      }
      const isInBlacklist = RefreshBlacklist.some(
        (item) =>
          item.chainId === options.chainId &&
          item.address.toLowerCase() === options.contractAddress.toLowerCase(),
      );

      if (isInBlacklist) {
        this.logger.warn(
          `asset ${options.chainId}/${options.contractAddress} is in refresh blacklist`,
        );
        return null;
      }

      const [blockchain, contractInfo] = await Promise.all([
        this.blockchainRepository.findOne({
          where: {
            chainId: options.chainId,
          },
        }),
        this.collectionDao.findOrCreateContract(
          options.chainId,
          options.contractAddress,
        ),
      ]);

      const chainShortName = await this.libsService.findChainShortNameByChainId(
        options.chainId,
      );
      const collection = await this.collectionDao.findOrCreateCollection({
        chainShortName,
        contractAddress: options.contractAddress,
      });

      try {
        const contractMetadata = await this.gatewayService.getContractMetadata(
          options.chainId,
          options.contractAddress,
        );
        this.logger.debug(
          `contractMetadata ${JSON.stringify(contractMetadata)}`,
        );
        if (contractMetadata) {
          if (
            contractMetadata.verifiedCollection != collection.verifiedCollection
          ) {
            await this.collectionRepository.update(
              { verifiedCollection: contractMetadata.verifiedCollection },
              { where: { id: collection.id } },
            );
          }
        }
      } catch (e) {
        this.logger.error(`getContractMetadata error, ${JSON.stringify(e)}`);
      }

      if (!blockchain) {
        throw new HttpException('unknown chain', HttpStatus.BAD_REQUEST);
      }

      // check if contract is new. it's a new contract when nft size of contract is smaller than contractNewAssetSize
      const contractNewAssetSize = 20; //
      let isContractNew = false;
      const existTokenIds = [];
      const assets = await this.assetRepository.findAll({
        attributes: ['tokenId'],
        where: { contractId: contractInfo.id },
        limit: contractNewAssetSize,
      });
      if (assets.length < contractNewAssetSize) {
        isContractNew = true;
        existTokenIds.push(...assets.map((e) => e.tokenId));
      }

      const NFT_LIMIT = 20000;
      await this.gatewayService.getNftsByContract(
        options.chainId,
        options.contractAddress,
        NFT_LIMIT,
        async (page: number, nfts: Nft[]) => {
          try {
            this.logger.debug(
              `onPage page ${page}, nfts.length ${nfts.length}`,
            );

            if (isContractNew) {
              const updateNfts: Nft[] = [];
              const insertNfts = [];
              for (const nft of nfts) {
                if (existTokenIds.indexOf(nft.tokenId) > -1) {
                  updateNfts.push(nft);
                } else {
                  insertNfts.push(nft);
                }
              }
              // this.logger.debug(`updateNfts ${JSON.stringify(updateNfts)}`);
              // this.logger.debug(`insertNfts ${JSON.stringify(insertNfts)}`);
              await this._insertThirdNfts(insertNfts, {
                chainId: options.chainId,
                contractAddress: options.contractAddress,
                contractId: contractInfo.id,
                collectionId: collection.id,
                contractType: contractInfo.schemaName,
              });
              await this._updateThirdNft(updateNfts, {
                chainId: options.chainId,
                contractAddress: options.contractAddress,
                contractId: contractInfo.id,
                collectionId: collection.id,
              });
            } else {
              this.logger.debug(`updateNfts ${nfts.length} nft(s)`);
              await this._updateThirdNft(nfts, {
                chainId: options.chainId,
                contractAddress: options.contractAddress,
                contractId: contractInfo.id,
                collectionId: collection.id,
              });
            }
          } catch (e) {
            // one failed page does not stop the import, but it is reported
            // (it was swallowed silently)
            this.logger.error(
              `contract import ${options.chainId}/${options.contractAddress} page ${page} failed: ${urlsToHost(String(e?.message ?? e))}`,
            );
          }
        },
      );

      return;
    } catch (err) {
      this.logger.error(err);
      return promise.reject(err);
    }
  }

  async getContractType(
    chainId: ChainId,
    contractAddress: string,
  ): Promise<string> {
    try {
      const contract = await this.contractRepository.findOne({
        attributes: ['schemaName'],
        where: {
          chainId,
          address: contractAddress,
        },
      });
      return contract.schemaName;
    } catch (err) {
      this.logger.error(err);
      return null;
    }
  }

  async _updateThirdNft(
    data: Nft[],
    options: {
      chainId: ChainId;
      contractAddress: string;
      contractId: string;
      collectionId: string;
    },
  ) {
    let collectionId = options.collectionId;
    if (!collectionId) {
      const collection = await this.collectionRepository.findOne({
        attributes: ['id'],
        where: {
          contractAddress: options.contractAddress,
        },
      });
      collectionId = collection.id;
    }

    await promise.map(
      data,
      async (nft: Nft) => {
        try {
          const assetKey = {
            chainId: options.chainId,
            contractAddress: options.contractAddress,
            tokenId: nft.tokenId,
          };
          // data from rpc has higher priority than nft api
          // this.logger.log(`updateOwnerAsset ${JSON.stringify(assetKey)}`);
          let asset = await this.assetDao.syncAssetOnChain(assetKey, {
            isSpam: nft.isSpam,
          });
          if (!asset) {
            asset = await this.assetDao.syncAssetByNft(assetKey, nft);
          }
          // asset_as_eth_account
          // 不需要处理，已经在syncAssetByNft中处理了
        } catch (e) {
          this.logger.error(e);
        }
      },
      { concurrency: 1 },
    );
  }

  async _insertThirdNfts(
    data: Nft[],
    options: {
      chainId: ChainId;
      contractAddress: string;
      contractId: string;
      contractType: string;
      collectionId: string;
    },
  ) {
    const pageSize = 50; // max nft size per commit
    const pages = Math.ceil(data.length / pageSize);
    for (let page = 0; page < pages; page++) {
      const startIndex = page * pageSize;
      const endIndex = (page + 1) * pageSize;
      this.logger.debug(
        `insertThirdNfts total ${data.length} startIndex ${startIndex}, endIndex ${endIndex}`,
      );
      const nfts = data.slice(
        startIndex,
        endIndex <= data.length ? endIndex : data.length,
      );
      let collectionId = options.collectionId;
      if (!collectionId) {
        const collection = await this.collectionRepository.findOne({
          attributes: ['id'],
          where: {
            contractAddress: options.contractAddress,
          },
        });
        collectionId = collection.id;
      }

      const assetValues = await promise.map(
        nfts,
        async (nft) => {
          let totalOwners = '1';
          let ownerAddress = null;
          if (nft.contract.contractType == ContractType.ERC1155) {
            try {
              totalOwners =
                (await this.gatewayService.getAssetTotalOwners(
                  options.chainId,
                  options.contractAddress,
                  nft.tokenId,
                )) ?? '1';
            } catch (error) {
              this.logger.error(
                `getAssetTotalOwners error ${JSON.stringify(error)}`,
              );
            }
          } else if (nft.contract.contractType == ContractType.ERC721) {
            try {
              ownerAddress = await this.gatewayService.nativeGetOwnerOf(
                options.chainId,
                options.contractAddress,
                nft.tokenId,
              );
            } catch (error) {
              this.logger.error(`getAssetOwner error ${JSON.stringify(error)}`);
            }
          }
          // review 4, U6 (W3 handoff 7): every column taken from the
          // token's metadata is bounded (core/dao/metadata-limits.ts)
          const meta = boundedAssetMetadata(
            {
              ...(nft.metadata ?? {}),
              image: nft.metadata?.image ?? nft.metadata?.imageUrl,
              external_url: nft.metadata?.external_url ?? nft.metadata?.externalUrl,
            } as any,
            nft.tokenUri,
          );
          const asset = {
            contractId: options.contractId,
            tokenId: nft.tokenId,
            chainId: options.chainId,
            data: null,
            name: meta.name ?? `#${nft.tokenId}`,
            description: meta.description,
            imageUrl: meta.imageUrl,
            imageData: meta.imageData,
            externalUrl: meta.externalUrl,
            backgroundColor: meta.backgroundColor,
            traits: this.traitService.normalizeTraits(
              nft.metadata?.attributes ?? null,
            ) as any,
            animationUrl: meta.animationUrl,
            animationType: await this.libsService.parseAnimationType(
              meta.animationUrl,
            ),
            tokenUri: meta.tokenUri,
            totalAmount: nft.totalAmount,
            totalOwners: totalOwners,
            ownerAddress: ownerAddress,
          };

          // if moralis no data, use rpc to get data
          if (
            !nft.metadata ||
            Object.keys(nft.metadata).length === 0 ||
            (!nft.metadata.image &&
              !nft.metadata.imageUrl &&
              !nft.metadata.image_data)
          ) {
            this.logger.debug(
              `[contract assets] update asset by rpc: ${nft.contract.contractAddress}, #${asset.tokenId} by rpc`,
            );
            const onchainNft: Nft =
              await this.gatewayService.getNftByTokenIdByContractOnChain(
                options.chainId,
                options.contractAddress,
                nft.tokenId,
              );

            // U6: bounded like the API path above
            const onchain = boundedAssetMetadata(
              (onchainNft?.metadata ?? {}) as any,
              onchainNft?.tokenUri,
            );
            asset.name = onchain.name ?? `#${asset.tokenId}`;
            asset.description = onchain.description;
            asset.imageUrl = onchain.imageUrl;
            asset.imageData = onchain.imageData;
            asset.externalUrl = onchain.externalUrl;
            asset.backgroundColor = onchain.backgroundColor;
            asset.traits = this.traitService.normalizeTraits(
              onchainNft?.metadata?.attributes ?? null,
            ) as any;
            asset.animationUrl = onchain.animationUrl;
            asset.animationType = (await this.libsService.parseAnimationType(
              onchain.animationUrl,
            )) as string;
            asset.tokenUri = onchain.tokenUri;
            // ownerAddress: onchainNft.owner.ownerAddress;
          }

          return asset;
        },
        { concurrency: 5 },
      );

      const assets = await this.assetRepository.bulkCreate(assetValues);

      const extraValues = assets.map((e) => ({
        assetId: e.id,
        collectionId: options.collectionId,
        chainId: e.chainId,
        contractId: options.contractId,
        assetCreatedAt: e.createdAt,
      }));
      await this.extraDao.createBulkAssetExtra(extraValues);

      // update traits
      const updateAssetTrait: UpdateTrait[] = assets.map((asset) => {
        return {
          assetId: asset.id,
          collectionId: collectionId,
          traits: this.traitService.normalizeTraits(asset.traits),
        };
      });

      inBackground(this.logger, 'updateAssetsTraits', this.traitService.updateAssetsTraits(updateAssetTrait));

      // add asset_as_eth_account (review 4, W8: this was an un-awaited
      // bluebird promise handed to bulkCreate, so no owner row was written)
      const assetAsEthAccountValues = assets
        .map((e) => {
          const selectAssetValue = assetValues.find<any>(
            (nftValue: any) => nftValue.tokenId === e.tokenId,
          );
          const ownerAddress = selectAssetValue?.ownerAddress;
          if (ownerAddress && options.contractType == ContractType.ERC721) {
            return {
              assetId: e.id,
              quantity: '1', // ERC721 only have 1
              ownerAddress: ownerAddress,
            };
          }
          return undefined;
        })
        .filter((e) => e !== undefined);
      // review 9 S3: ERC-721 owner rows only through the one-row writer
      for (const value of assetAsEthAccountValues) {
        await this.assetDao.replaceErc721Owner(value.assetId, value.ownerAddress, null, null);
      }
    }
  }
}
