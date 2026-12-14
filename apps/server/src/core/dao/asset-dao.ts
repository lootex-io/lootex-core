import { env } from '@/configuration/env';
import { ConfigurationService } from '@/configuration';
import { CacheService } from '@/common/cache';
import { Injectable, Logger } from '@nestjs/common';
import {
  AssetKey,
  TransferAssetOwnershipOnchain,
} from '@/api/v3/asset/asset.interface';
import { GatewayService } from '@/core/third-party-api/gateway/gateway.service';
import { InjectModel } from '@nestjs/sequelize';
import {
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  Blockchain,
  Collection,
  Contract,
  SeaportOrder,
  SeaportOrderAsset,
} from '@/model/entities';
import { CollectionDao } from '@/core/dao/collection-dao';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { LibsService } from '@/common/libs/libs.service';
import { TraitDao } from '@/core/dao/trait-dao';
import { Nft } from '@/core/third-party-api/gateway/gateway.interface';
import { ContractType } from '@/core/third-party-api/gateway/constants';
import { ChainId } from '@/common/utils/types';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { RefreshBlacklist } from '@/api/v3/asset/constants';
import { RpcEnd } from '@/core/third-party-api/rpc/interfaces';
import { CONTRACT_ADDRESS_UNKNOWN } from '@/common/utils/constants';
import {
  isImportableNftContract,
  isWhitelistedNftContract,
} from '@/common/utils/nft-whitelist';
import {
  OrderStateService,
  REVALIDATE_LISTINGS_MAX,
} from '@/core/order-state/order-state.service';
import { inBackground } from '@/common/utils/background';
import { isTransientError } from '@/common/utils/poller-retry';
import { assertRunActive } from '@/common/utils/run-exclusive';
import { atBlock, atObserved, strictly } from '@/core/order-state/read-at';
import { QueryTypes } from 'sequelize';
import { boundedAssetMetadata } from './metadata-limits';

@Injectable()
export class AssetDao {
  protected readonly logger = new Logger(AssetDao.name);

  constructor(
    @InjectModel(Asset)
    private assetRepository: typeof Asset,
    @InjectModel(AssetAsEthAccount)
    private assetAsEthAccountRepository: typeof AssetAsEthAccount,
    @InjectModel(AssetExtra)
    private assetExtraRepository: typeof AssetExtra,
    @InjectModel(Collection)
    private collectionRepository: typeof Collection,
    @InjectModel(Blockchain)
    private blockchainRepository: typeof Blockchain,
    @InjectModel(SeaportOrder)
    private seaportOrderRepository: typeof SeaportOrder,

    private readonly extraDao: AssetExtraDao,
    private readonly collectionDao: CollectionDao,
    private readonly gatewayService: GatewayService,
    private readonly traitDao: TraitDao,
    private readonly libsService: LibsService,
    private readonly config: ConfigurationService,
    private readonly cacheService: CacheService,
    private readonly orderStateService: OrderStateService,
  ) {}

  // Metadata Optimization Helpers

  private getCollectionFailCountKey(
    chainId: number | string,
    contractAddress: string,
  ): string {
    return `collection_fail_count:${chainId}:${contractAddress.toLowerCase()}`;
  }

  private getCollectionSuspendKey(
    chainId: number | string,
    contractAddress: string,
  ): string {
    return `collection_suspended:${chainId}:${contractAddress.toLowerCase()}`;
  }

  private async isCollectionSuspended(
    chainId: number | string,
    contractAddress: string,
  ): Promise<boolean> {
    const key = this.getCollectionSuspendKey(chainId, contractAddress);
    const isSuspended = await this.cacheService.getCache(key);

    if (isSuspended) {
      return true;
    }
    return false;
  }

  private async shouldSkipAssetFetch(
    chainId: number | string,
    contractAddress: string,
    tokenId: string,
  ): Promise<boolean> {
    return false;
  }

  private async trackMetadataFailure(
    chainId: number | string,
    contractAddress: string,
    tokenId: string,
    error: Error,
    metadataUrl?: string,
  ): Promise<void> {
    // The operator chose the whitelisted collections: an RPC outage or a
    // metadata host that is down must not stop their ownership sync for a day
    // (decision 12).
    if (isWhitelistedNftContract(contractAddress)) {
      return;
    }
    // 2. Increment Collection Failure Count (Redis)
    const collectionFailKey = this.getCollectionFailCountKey(
      chainId,
      contractAddress,
    );
    const currentCollectionFail =
      ((await this.cacheService.getCache(collectionFailKey)) as string) || '0';
    const newCollectionFail = parseInt(currentCollectionFail) + 1;
    // Collection fail count TTL = 1 hour (3600 seconds) - sliding window effect
    await this.cacheService.setCache(
      collectionFailKey,
      newCollectionFail,
      3600,
    );

    // 3. Check for Collection Suspension
    // MAX_COLLECTION_FAIL_THRESHOLD = 10 (Strict Blacklist)
    if (newCollectionFail >= 10) {
      const suspendKey = this.getCollectionSuspendKey(chainId, contractAddress);
      // COLLECTION_SUSPEND_TTL = 24 hours (86400 seconds)
      await this.cacheService.setCache(suspendKey, true, 86400);

      this.logger.warn(
        `Collection ${chainId}/${contractAddress} BLACKLISTED due to ${newCollectionFail} failures.`,
      );
    }
  }

  async syncAssetOnChain(
    options: AssetKey,
    optionsExtra?: {
      isSpam?: boolean;
      rpcEnd?: RpcEnd;
      syncOwnerShip?: boolean;
      fromAddress?: string;
      toAddress?: string;
      /**
       * A failure of the RPC endpoint / network is thrown instead of being
       * returned as null (and counted as a metadata failure of the asset):
       * the NFT poller retries it (G14, R13).
       */
      rethrowTransient?: boolean;
      /**
       * U5 (review 4): a failure counts towards suspending the collection's
       * imports only when the caller is trusted — the NFT poller, which
       * reads tokens named by Transfer logs of the configured chain. A
       * public request names any token id it likes: ten requests for ids
       * that do not exist suspended a collection for 24 h. Default: counted
       * when `rethrowTransient` (only the poller passes it), else not.
       */
      countFailures?: boolean;
      /** Internal curated poller only. The ERC-721 multicall returned an owner
       * and an optional URI. Ownership is written separately with its read block. */
      rangeRead?: { owner: string; uri: string };
      hardRefresh?: boolean;
    },
  ): Promise<Asset> {
    optionsExtra = {
      isSpam: false,
      rpcEnd: RpcEnd.default,
      syncOwnerShip: true,
      ...optionsExtra,
    };
    const countFailures =
      optionsExtra.countFailures ?? optionsExtra.rethrowTransient === true;
    try {
      const blockchain = await this._findCacheBlockChain(options.chainId);

      if (!blockchain) {
        this.logger.warn(`blockchain chainId=${options.chainId} not supported`);
        return null;
      }

      const isInBlacklist = RefreshBlacklist.some(
        (item) =>
          item.chainId === options.chainId &&
          item.address.toLowerCase() === options.contractAddress.toLowerCase(),
      );

      if (isInBlacklist) {
        this.logger.warn(
          `asset ${options.chainId}/${options.contractAddress}/${options.tokenId} is in refresh blacklist`,
        );
        return null;
      }

      // Asset rows are only created for the collections the operator indexes
      if (!isImportableNftContract(options.contractAddress, options.tokenId)) {
        this.logger.debug(
          `asset ${options.chainId}/${options.contractAddress}/${options.tokenId} is not of a whitelisted collection`,
        );
        return null;
      }

      // Check Collection Suspension
      const isCollectionSuspended =
        !isWhitelistedNftContract(options.contractAddress) &&
        (await this.isCollectionSuspended(
          options.chainId,
          options.contractAddress,
        ));
      if (isCollectionSuspended) {
        this.logger.warn(
          `Collection ${options.chainId}/${options.contractAddress} is suspended due to high failure rate.`,
        );
        return null;
      }

      // Check Asset Failure Count
      const shouldSkipAsset = await this.shouldSkipAssetFetch(
        options.chainId,
        options.contractAddress,
        options.tokenId,
      );

      const curated = !!env.curatedProjects();
      if (shouldSkipAsset && !curated) {
        this.logger.warn(
          `Asset ${options.chainId}/${options.contractAddress}/${options.tokenId} skipped due to repeated metadata failures.`,
        );
        return null;
      }

      const range = optionsExtra.rangeRead;
      if (range && (optionsExtra.syncOwnerShip || !countFailures ||
          !/^0x[0-9a-f]{40}$/i.test(range.owner) || /^0x0{40}$/i.test(range.owner))) {
        throw new Error('Invalid range observation');
      }
      const nft: Nft = range ? {
        tokenId: options.tokenId,
        tokenUri: range.uri,
        owner: { ownerAddress: range.owner },
        contract: { contractType: ContractType.ERC721, contractAddress: options.contractAddress, name: '', symbol: '' },
        metadata: null,
        isSpam: false,
      } : await this.gatewayService.getNftByTokenIdByContractOnChain(
          options.chainId,
          options.contractAddress,
          options.tokenId,
          optionsExtra.rpcEnd,
          optionsExtra.hardRefresh,
        );
      const identityOnly = curated && !optionsExtra.hardRefresh;
      if (identityOnly && (!nft?.owner?.ownerAddress ||
          !/^0x[0-9a-f]{40}$/i.test(nft.owner.ownerAddress) || /^0x0{40}$/i.test(nft.owner.ownerAddress))) {
        return null;
      }
      if (curated && optionsExtra.hardRefresh && (!nft?.metadata ||
          typeof nft.metadata !== 'object' || Array.isArray(nft.metadata) ||
          !Object.keys(nft.metadata).length)) {
        // An HTML error page or empty object must not erase existing artwork.
        return null;
      }
      if (!nft?.metadata && !identityOnly) {
        this.logger.warn(
          `asset ${options.chainId}/${options.contractAddress}/${options.tokenId} can not be found on chain`,
        );
        // Track Failure (trusted callers only, U5)
        if (countFailures) await this.trackMetadataFailure(
          options.chainId,
          options.contractAddress,
          options.tokenId,
          new Error('METADATA_404'),
          nft?.tokenUri,
        );
        return null;
      }

      const contract = await this._findCacheContract(
        options.chainId,
        nft.contract.contractAddress,
      );

      const collection = await this._findCacheCollection({
        chainShortName: blockchain.shortName,
        contractAddress: nft.contract.contractAddress,
      });

      // TODO: need to refactor this timing
      // update collection owner address from RPC
      const contractOwnerAddress = await this.collectionDao.getContractOwner(
        options.chainId,
        options.contractAddress,
        { rpcEnd: optionsExtra.rpcEnd },
      );
      // 减少频繁更新ownerAddress信息
      if (contractOwnerAddress !== collection.ownerAddress) {
        this.logger.debug(
          `collectionRepository.update ${contractOwnerAddress} ${collection.ownerAddress}`,
        );
        await this.collectionRepository.update(
          { ownerAddress: contractOwnerAddress },
          { where: { id: collection.id } },
        );
      }

      const asset: Asset = await this._findOrCreateAsset(
        {
          ...options,
          contractId: contract.id,
          rpcEnd: optionsExtra.rpcEnd,
          collectionId: collection.id,
        },
        nft,
      );

      await this._checkOrCreateAssertExtra(
        { assetId: asset.id, collectionId: collection.id },
        {
          contractAddress: contract.address,
          chainShortName: blockchain.shortName,
          isSpam: optionsExtra.isSpam,
        },
      );

      if (nft.owner.ownerAddress && optionsExtra.syncOwnerShip) {
        // contractType为erc1155时 RpcService.getNftByTokenIdByContract 的 owner.ownerAddress
        // 为 null, 所以只需要考虑erc721情况
        if (nft?.contract.contractType === ContractType.ERC721) {
          // review 9 S3: one owner row; the block of this read is not known
          // (it replaces only a row of unknown age)
          await this.replaceErc721Owner(asset.id, nft.owner.ownerAddress, contract.id, null);
          // a plain transfer (no Seaport event) reaches the order book only here
          // B4: a read path (asset import); capped and throttled per order
          await this.orderStateService.revalidateListingsOfAsset(
            asset.id,
            undefined,
            { max: REVALIDATE_LISTINGS_MAX },
            atObserved('asset import'),
          );
        }
      }

      // 主要用在 1155 的 ownerShip 轉移
      if (optionsExtra.fromAddress && optionsExtra.toAddress) {
        await this.syncOwnershipFromChain({
          contractAddress: options.contractAddress,
          tokenId: options.tokenId,
          chainId: options.chainId,
          fromAddress: optionsExtra.fromAddress,
          toAddress: optionsExtra.toAddress,
        });
      }

      return asset;
    } catch (err) {
      if (optionsExtra.rethrowTransient && isTransientError(err)) {
        throw err;
      }
      this.logger.error(err);
      // Track Failure on Error (e.g. 404/410/500 from RPC/Gateway);
      // trusted callers only (U5)
      if (countFailures) await this.trackMetadataFailure(
        options.chainId,
        options.contractAddress,
        options.tokenId,
        err,
        // We don't have easy access to tokenUri here in the catch block unless we scope it out
        // For now, leave it undefined or try to fetch if possible, but that risks infinite loop.
        // Best effort: if err object has it? No.
      );
      return Promise.resolve(null);
    }
  }

  async syncAssetByNft(options: AssetKey, nft: Nft): Promise<Asset> {
    if (!isImportableNftContract(nft.contract.contractAddress, nft.tokenId)) return null;
    try {
      const isInBlacklist = RefreshBlacklist.some(
        (item) =>
          item.chainId === options.chainId &&
          item.address.toLowerCase() ===
          nft.contract.contractAddress.toLowerCase(),
      );

      if (isInBlacklist) {
        this.logger.debug(
          `[syncAssetByNft] asset ${options.chainId}/${nft.contract.contractAddress}/${nft.tokenId} is in refresh blacklist`,
        );
        return null;
      }

      const blockchain = await this._findCacheBlockChain(options.chainId);

      if (!blockchain) {
        this.logger.warn(`blockchain chainId=${options.chainId} not supported`);
        return null;
      }

      const contract = await this._findCacheContract(
        options.chainId,
        nft.contract.contractAddress,
        {
          name: nft?.contract?.name,
          symbol: nft?.contract.symbol,
          contractType: nft?.contract.contractType,
        },
      );

      const collection = await this._findCacheCollection({
        contractAddress: nft.contract.contractAddress,
        chainShortName: blockchain.shortName,
      });

      if (
        !nft.metadata ||
        Object.keys(nft.metadata).length === 0 ||
        (!nft.metadata.image &&
          !nft.metadata.imageUrl &&
          !nft.metadata.image_data)
      ) {
        this.logger.debug(
          `[contract assets] update asset by rpc: ${options.contractAddress}, #${options.tokenId}`,
        );
        nft = await this.gatewayService.getNftByTokenIdByContractOnChain(
          options.chainId,
          options.contractAddress,
          options.tokenId,
        );
      }

      const asset = await this._findOrCreateAsset(
        { ...options, contractId: contract.id, collectionId: collection.id },
        nft,
      );

      await this._checkOrCreateAssertExtra(
        { assetId: asset.id, collectionId: collection.id },
        {
          contractAddress: contract.address,
          chainShortName: blockchain.shortName,
          isSpam: nft.isSpam,
        },
      );

      return asset;
    } catch (err) {
      this.logger.error(err);
      throw err;
    }
  }

  async _findOrCreateAsset(
    options: {
      contractId: string;
      contractAddress: string;
      tokenId: string;
      chainId: ChainId;
      rpcEnd?: RpcEnd;
      collectionId?: string;
    },
    nft: Nft,
  ): Promise<Asset> {
    if (!isImportableNftContract(options.contractAddress, nft.tokenId)) {
      throw new Error('Token outside the indexed project');
    }
    let totalOwners = null;
    if (nft.contract.contractType == ContractType.ERC1155) {
      try {
        totalOwners = await this.gatewayService.getAssetTotalOwners(
          options.chainId,
          options.contractAddress,
          nft.tokenId,
          { rpcEnd: options.rpcEnd },
        );
      } catch (error) {
        this.logger.error(error);
      }
    }

    let asset = await this.assetRepository.findOne({
      where: {
        contractId: options.contractId,
        tokenId: nft.tokenId,
        chainId: options.chainId,
      },
    });

    // Chain ownership can be known when the artwork host is unavailable.
    if (asset && !nft.metadata) return asset;
    // U6: every column taken from the token's metadata is bounded
    const meta = boundedAssetMetadata(nft.metadata as any, nft.tokenUri);
    if (!asset) {
      asset = await this.assetRepository.create({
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
        traits: this.traitDao.normalizeTraits(
          nft.metadata?.attributes,
        ) as any as string,
        animationUrl: meta.animationUrl,
        animationType: await this.libsService.parseAnimationType(
          meta.animationUrl,
        ),
        tokenUri: meta.tokenUri,
        totalOwners: totalOwners || '1',
      });

      inBackground(this.logger, '_updateAssetTraits', this._updateAssetTraits({
        asset,
        collectionId: options.collectionId,
        nft,
      }));
    } else {
      const assetName = meta.name ?? `#${asset.tokenId}`;
      const assetDesc = meta.description;
      const assetImageUrl = meta.imageUrl;
      const assetExternalUrl = meta.externalUrl;
      const assetImageData = meta.imageData;
      const assetBackgroundColor = meta.backgroundColor;
      const assetTraits = this.traitDao.normalizeTraits(
        nft.metadata?.attributes,
      ) as any as string;
      const assetAnimationUrl = meta.animationUrl;
      const assetAnimationType = (await this.libsService.parseAnimationType(
        meta.animationUrl,
      )) as string;
      const assetTokenUri = meta.tokenUri;

      const roughValue = (v) => {
        if (v === null || v === undefined || v === '') {
          return undefined;
        }
        return v;
      };
      const replacer = (key, value) => {
        if (value === null || value === undefined || value === '') {
          return undefined;
        }
        return value;
      };
      // 这里不考虑traits的变化，因为syncAssetByNft已经包含_updateAssetTraits
      // const traitsNeedUpdateFn = () => {
      //   return (
      //     asset.traits !=
      //     JSON.stringify(
      //       this.traitDao.normalizeTraits(nft.metadata?.attributes),
      //       replacer,
      //     )
      //   );
      // };

      inBackground(this.logger, '_updateAssetTraits', this._updateAssetTraits({
        asset,
        collectionId: options.collectionId,
        nft,
      }));

      const roughCompare = (x, y) => roughValue(x) == roughValue(y);
      if (
        !roughCompare(asset.name, assetName) ||
        !roughCompare(asset.description, assetDesc) ||
        !roughCompare(asset.imageUrl, assetImageUrl) ||
        !roughCompare(asset.externalUrl, assetExternalUrl) ||
        !roughCompare(asset.imageData, assetImageData) ||
        !roughCompare(asset.backgroundColor, assetBackgroundColor) ||
        !roughCompare(asset.traits, assetTraits) ||
        // traitsNeedUpdateFn() ||
        !roughCompare(asset.animationUrl, assetAnimationUrl) ||
        !roughCompare(asset.animationType, assetAnimationType) ||
        !roughCompare(asset.tokenUri, assetTokenUri)
      ) {
        asset.name = assetName;
        asset.description = assetDesc;
        asset.imageUrl = assetImageUrl;
        asset.externalUrl = assetExternalUrl;
        asset.imageData = assetImageData;
        asset.backgroundColor = assetBackgroundColor;
        asset.traits = assetTraits;
        asset.animationUrl = assetAnimationUrl;
        asset.animationType = assetAnimationType;
        asset.tokenUri = assetTokenUri;
        // 更新时，如果拿取不到，不需要更新该字段
        if (totalOwners != null) {
          asset.totalOwners = parseInt(totalOwners || '1');
        }
        await asset.save({ silent: true });
      }
    }
    return asset;
  }

  async _updateAssetTraits(options: { asset: Asset; collectionId; nft: Nft }) {
    const assetId = options.asset.id;
    const collectionId = options.collectionId;
    const normalizeDbTraits = this.traitDao.normalizeTraits(
      options.asset.traits,
    );
    const normalizeThirdTraits = this.traitDao.normalizeTraits(
      options.nft.metadata?.attributes,
    );
    let isUpdated = false;
    // 判斷如果 DB 跟 鏈上 抓到一樣的
    if (
      JSON.stringify(normalizeDbTraits) != JSON.stringify(normalizeThirdTraits)
    ) {
      inBackground(this.logger, 'updateAssetsTraits', this.traitDao.updateAssetsTraits([
        {
          assetId,
          collectionId,
          traits: normalizeThirdTraits,
        },
      ]));

      isUpdated = true;
    }

    // 可能會 asset_traits 一開始沒有資料，所以要新增
    const assetTraitCount = await this.traitDao.getAssetTraitCount(
      options.asset.id,
    );
    if (assetTraitCount == 0 && JSON.stringify(normalizeThirdTraits)) {
      inBackground(this.logger, 'updateAssetsTraits', this.traitDao.updateAssetsTraits([
        {
          assetId,
          collectionId,
          traits: normalizeThirdTraits,
        },
      ]));

      isUpdated = true;
    }

    return isUpdated;
  }

  @Cacheable({ seconds: 5 * 60 })
  async _findCacheBlockChain(chainId: ChainId) {
    return await this.blockchainRepository.findOne({
      where: {
        chainId: chainId,
      },
    });
  }

  @Cacheable({ seconds: 5 * 60 })
  async _findCacheCollection(values: {
    chainShortName: string;
    contractAddress: string;
  }) {
    return await this.collectionDao.findOrCreateCollection(values);
  }

  @Cacheable({ seconds: 5 * 60 })
  async _findCacheContract(
    chainId: ChainId,
    contractAddress: string,
    contractInfo?: {
      name: string;
      symbol: string;
      contractType: string;
    },
    forceUpdate = false,
  ) {
    return await this.collectionDao.findOrCreateContract(
      chainId,
      contractAddress,
      contractInfo,
      forceUpdate,
    );
  }

  async _checkOrCreateAssertExtra(
    values: { assetId: string; collectionId?: string },
    options?: {
      contractAddress: string;
      chainShortName: string;
      isSpam: boolean;
    },
  ) {
    try {
      let assetExtra = await this.assetExtraRepository.findOne({
        where: {
          assetId: values.assetId,
        },
      });
      if (assetExtra) {
        return assetExtra;
      }
      if (!values.collectionId) {
        const collection = await this.collectionDao.findOrCreateCollection({
          contractAddress: options.contractAddress,
          chainShortName: options.chainShortName,
        });
        values.collectionId = collection.id;
      }
      // const assetExtra: AssetExtra = await this.assetExtraRepository.create(
      //   values,
      // );
      assetExtra = await this.extraDao.createDefaultAssetExtra(
        values.assetId,
        values.collectionId,
        options?.isSpam ?? false,
      );
      return assetExtra;
    } catch (e) {
      this.logger.error(`createAssertExtra ${e.toString()}`);
    }
  }

  /**
   * Review 9 S3: THE writer of an ERC-721 owner row. One statement: inserts
   * the row, or replaces the owner of the one row the asset has (partial
   * unique index `asset_as_eth_account_erc721_one_owner` on asset_id WHERE
   * erc721, migration 202612090010) - never a second row. `readBlock`: the
   * block the owner was read from chain at (null: unknown); the stored owner
   * is replaced only by a read at least as new (a stored NULL is the
   * oldest; an unknown read replaces only an unknown one). Returns whether
   * the row now holds this owner from this write. Model:
   * specs/AssetOwnership.tla ("ownerOneRow", "ownerNewerRead"), O5 / S58.
   */
  async replaceErc721Owner(
    assetId: string,
    ownerAddress: string,
    contractId: string | null | undefined,
    readBlock: number | null,
  ): Promise<boolean> {
    // review 10 T1: a chain read is valid for a real block; "unknown" is
    // null, never 0 (as found a reverting read came here as block 0 and
    // lost against every stored read)
    if (readBlock !== null && !(Number.isSafeInteger(readBlock) && readBlock > 0)) {
      throw new Error(`owner row of ${assetId}: ${readBlock} is not the block of a chain read (null = unknown age)`);
    }
    // V9 (review 5): a poller run told to stop writes no owner
    assertRunActive('owner row');
    const [rows] = await this.assetAsEthAccountRepository.sequelize.query(
      `INSERT INTO asset_as_eth_account AS t
              (id, asset_id, owner_address, quantity, contract_id, owner_read_block, created_at, updated_at)
       VALUES (uuid_generate_v1(), :assetId, :ownerAddress, '1', :contractId, :readBlock, now(), now())
       ON CONFLICT (asset_id) WHERE erc721 DO UPDATE
          SET owner_address = EXCLUDED.owner_address,
              quantity = '1',
              contract_id = COALESCE(EXCLUDED.contract_id, t.contract_id),
              owner_read_block = EXCLUDED.owner_read_block,
              updated_at = now()
        WHERE t.owner_read_block IS NULL
           OR (EXCLUDED.owner_read_block IS NOT NULL AND EXCLUDED.owner_read_block >= t.owner_read_block)
       RETURNING t.id`,
      {
        replacements: {
          assetId,
          ownerAddress: `${ownerAddress}`.toLowerCase(),
          contractId: contractId ?? null,
          readBlock: readBlock ?? null,
        },
      },
    );
    const written = (rows as unknown[]).length > 0;
    if (!written) {
      this.logger.debug(
        `owner row of ${assetId}: kept, it was read at a newer block than ${readBlock ?? 'an unknown block'}`,
      );
    }
    return written;
  }

  /** Serialize per holder. The observation survives a zero-balance deletion.
   * A provider without a block may only replace another unversioned result.
   * owner_read_block also protects the visible row from wallet refresh cleanup.
   */
  async replaceErc1155Balance(
    assetId: string, owner: string, contractId: string, quantity: string, readBlock: number | null,
  ): Promise<string | null> {
    if (readBlock !== null && !(Number.isSafeInteger(readBlock) && readBlock > 0)) {
      throw new Error('Invalid ERC-1155 observation block');
    }
    if (!/^\d+$/.test(quantity)) throw new Error('Invalid ERC-1155 quantity');
    const db = this.assetAsEthAccountRepository.sequelize;
    const replacements = { assetId, owner: owner.toLowerCase(), contractId, quantity, readBlock };
    return db.transaction(async (transaction) => {
      assertRunActive('balance observation');
      const [accepted] = await db.query(
        `INSERT INTO erc1155_balance_observation AS obs (asset_id, owner_address, read_block)
         VALUES (:assetId, :owner, :readBlock)
         ON CONFLICT (asset_id, owner_address) DO UPDATE SET read_block = EXCLUDED.read_block
           WHERE obs.read_block IS NULL OR EXCLUDED.read_block >= obs.read_block
         RETURNING asset_id`,
        { transaction, replacements },
      );
      if (!accepted.length) return null;
      assertRunActive('balance row');
      if (BigInt(quantity) === 0n) {
        await db.query(
          `DELETE FROM asset_as_eth_account WHERE asset_id = :assetId AND owner_address = :owner AND NOT erc721`,
          { transaction, replacements },
        );
        return null;
      }
      const [rows] = await db.query(
        `INSERT INTO asset_as_eth_account AS holder
           (asset_id, owner_address, quantity, contract_id, owner_read_block)
         VALUES (:assetId, :owner, :quantity, :contractId, :readBlock)
         ON CONFLICT (asset_id, owner_address) DO UPDATE
           SET quantity = EXCLUDED.quantity, contract_id = EXCLUDED.contract_id,
               owner_read_block = EXCLUDED.owner_read_block, updated_at = now()
           WHERE NOT holder.erc721
         RETURNING id`,
        { transaction, replacements },
      );
      return (rows[0] as { id: string }).id;
    });
  }

  /** Review 10 T1: the block the stored ERC-721 owner was read at (null: none / unknown). */
  async erc721OwnerReadBlock(assetId: string): Promise<number | null> {
    const [row] = (await this.assetAsEthAccountRepository.sequelize.query(
      `SELECT max(owner_read_block) AS block FROM asset_as_eth_account WHERE asset_id = :assetId`,
      { replacements: { assetId }, type: QueryTypes.SELECT },
    )) as { block: string | null }[];
    return row?.block == null ? null : Number(row.block);
  }

  /**
   * Review 10 T3: the end of a provider wallet refresh - its owner rows of
   * `ownerAddress` that the provider did not list (`ids`, recorded at its
   * start). The provider's answer has no block (unknown age), so only a
   * row that still names that wallet AND whose owner is of unknown age is
   * deleted: never one the NFT poller rewrote in place to another owner
   * meanwhile, never an owner read from chain (a lagging provider). The same rule
   * applies to versioned ERC-1155 balance rows. One
   * statement (compare-and-delete). Model: specs/AssetOwnership.tla
   * "provDeleteGuard".
   */
  async deleteUnlistedOwnerRows(ids: string[], ownerAddress: string): Promise<number> {
    if (ids.length === 0) return 0;
    const [, result] = (await this.assetAsEthAccountRepository.sequelize.query(
      `DELETE FROM asset_as_eth_account
        WHERE id IN (:ids) AND lower(owner_address) = lower(:ownerAddress) AND owner_read_block IS NULL`,
      { replacements: { ids, ownerAddress } },
    )) as [unknown, { rowCount?: number }];
    return result?.rowCount ?? 0;
  }

  /**
   * Brings the stored owner(s) of a token in line with the chain and
   * re-derives the listings that depend on them.
   *
   * `fromAddress` / `toAddress` only say *whose* ERC-1155 balances to look at;
   * every value written is read from the chain, never taken from the caller
   * (an old or foreign transaction can be handed to the public sync route),
   * a burn log the NFT poller read itself included (review 11 U1: a
   * contract may re-mint a burned id; the log proves only its own block).
   *
   * Throws when the chain can not be read; returns false when there is no
   * asset row to keep in sync (and none could be imported).
   *
   * `atLeastBlock` (the NFT poller: the head it read the logs up to; the
   * range conflicts: the multicall block when available; Seaport poller and
   * PUT orders/sync: the log's block): owner and balances
   * are read from a node that has reached that block, never an older state
   * (G14); a node behind it is a transient error. Without it (an operator
   * resync, a range without a block) reads are made at or past the latest block
   * the server has observed (review 6 X2: every read that decides an
   * order's state is pinned; core/order-state/read-at.ts), and so are the
   * re-derivations of the token's listings.
   */
  async syncOwnershipFromChain(
    param: TransferAssetOwnershipOnchain,
    option?: {
      rpcEnd?: RpcEnd;
      atLeastBlock?: number;
      rethrowTransient?: boolean;
      // review 8 Z10: a sync decision (PUT orders/sync) - never clamped
      strict?: boolean;
    },
  ): Promise<boolean> {
    const chainId = param.chainId as ChainId;
    const contractAddress = param.contractAddress.toLowerCase();
    const tokenId = param.tokenId;
    option = { rpcEnd: RpcEnd.default, ...option };

    const findAsset = () =>
      this.assetRepository.findOne({
        attributes: ['id', 'contractId'],
        where: { chainId, tokenId },
        include: [
          {
            attributes: ['schemaName'],
            model: Contract,
            where: { address: contractAddress, chainId },
          },
        ],
      });
    let asset = await findAsset();
    if (!asset) {
      // the import reads the ERC721 owner from chain itself
      const imported = await this.syncAssetOnChain(
        { contractAddress, chainId, tokenId },
        { rpcEnd: option.rpcEnd, rethrowTransient: option.rethrowTransient },
      );
      if (!imported) {
        return false;
      }
      asset = await findAsset();
    }
    const assetId = asset.id;
    const plainAt =
      option.atLeastBlock === undefined
        ? atObserved('ownership sync')
        : atBlock(option.atLeastBlock, 'ownership sync');
    const at = option.strict ? strictly(plainAt) : plainAt;

    if (asset.Contract.schemaName == ContractType.ERC721) {
      // review 9 S3 / review 10 T1 / review 11 U1: the owner with the
      // block it is valid for, never 0, read from a node at or past both
      // the required block and the stored read block (`floor`; a node below
      // it is "behind": transient, the event is retried and not marked
      // done) - a burn log too (a re-minted id has an owner again). A
      // reverting ownerOf is the zero address at the session's block. So
      // the write is never older than the stored owner; one that still
      // loses lost to a NEWER chain read written meanwhile (superseded,
      // not dropped). Model: specs/AssetOwnership.tla "revertBlock",
      // "readAtStored", "burnRead".
      const stored = await this.erc721OwnerReadBlock(assetId);
      const read = await this.orderStateService.getErc721OwnerAt(+chainId, contractAddress, tokenId, at, stored);
      await this.replaceErc721Owner(assetId, read.value, asset.contractId, read.block);
      // review 5 V1: each listing on its own; a failure is recorded and
      // retried, it does not fail this sync (the owner row is written).
      // Review 11 U1: also after a burn - each listing is re-derived from
      // the chain (invalidated when its maker does not own the token
      // there), never closed without a read.
      await this.orderStateService.revalidateListingsOfAsset(assetId, undefined, undefined, at);
      return true;
    }

    if (asset.Contract.schemaName == ContractType.ERC1155) {
      const holders = [
        ...new Set(
          [param.fromAddress, param.toAddress]
            .filter((address) => !!address)
            .map((address) => address.toLowerCase())
            // mint / burn: the zero address holds nothing
            .filter((address) => address !== CONTRACT_ADDRESS_UNKNOWN),
        ),
      ];
      for (const ownerAddress of holders) {
        const read = await this.orderStateService.getErc1155BalanceAt(
          +chainId, contractAddress, ownerAddress, tokenId, at,
        );
        await this.replaceErc1155Balance(assetId, ownerAddress, asset.contractId, read.value, read.block);
      }
      // too few units left -> not offered; enough again -> offered again
      // (review 5 V1: each listing on its own, a failure recorded and retried)
      assertRunActive('balance rows');
      await this.orderStateService.revalidateListingsOfAsset(assetId, holders, undefined, at);
      return true;
    }

    return false;
  }
}
