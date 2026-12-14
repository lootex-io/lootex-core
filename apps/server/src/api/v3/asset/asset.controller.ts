import { env } from '@/configuration/env';
import {
  Controller,
  Get,
  Post,
  HttpException,
  Query,
  Param,
  UseInterceptors,
  UseGuards,
  Logger,
  Put,
  Ip,
} from '@nestjs/common';

import { AssetService } from '@/api/v3/asset/asset.service';
import { CacheService } from '@/common/cache/cache.service';

import { LibsService } from '@/common/libs/libs.service';
import { ConfigService } from '@nestjs/config';
import {
  AuthJwtGuard,
  AuthJwtGuardOptional,
} from '@/api/v3/auth/auth.jwt.guard';
import { CurrentUser } from '@/api/v3/auth/auth.decorator';

import {
  QUEUE_STATUS,
  OWNER_UPDATE_ASSETS_QUEUE,
  QUEUE_ENV,
  ETH_ADDRESS_REGEX,
} from '@/common/utils';
import { CacheKeys } from '@/common/cache/cache.service';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import {
  getNftWhitelist,
  isImportableNftContract,
} from '@/common/utils/nft-whitelist';

import { Account, Wallet } from '@/model/entities';

import {
  AssetUpdateQueue,
  AssetListResponse,
} from '@/api/v3/asset/asset.interface';

import {
  AssetListQueryDTO,
  AssetParamsDTO,
  AssetChainFamilyParamsDTO,
  SyncAssetsByContractParamsDTO,
  GetAssetsByUsernameParamsDTO,
  GetAssetsByUsernameQueryDTO,
  AssetUserHoldingQueryDTO,
  AssetCountDTO,
  SyncCollectionDTO,
} from '@/api/v3/asset/asset.dto';
import { AssetList, AssetInfo } from '@/api/v3/asset/asset.interceptor';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { InjectModel } from '@nestjs/sequelize';
import { ChainId } from '@/common/utils/types';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { AssetDao } from '@/core/dao/asset-dao';
import { AssetExtraService } from './asset-extra.service';
import { AssetProxyService } from '@/api/v3/asset/proxy/asset-proxy.service';
import { ContractService } from '../contract/contract.service';
import { ReadOnly, Refreshes } from '@/common/decorators/http-safety.decorator';
import {
  ASSET_IMPORT,
  BEST_COLLECTION_OFFER,
  ORDER_REVALIDATION,
  queueRefresh,
  refreshScope,
  times,
} from '@/common/read-only/refresh-scopes';
import { QueueAsset } from '@/core/bull-queue/bull-queue.constant';
import { REVALIDATE_LISTINGS_MAX } from '@/core/order-state/order-state.service';
import { StrictThrottle } from '@/common/guards/throttle';

/** wallet refreshes (syncOwnerAssetsInBackground) running at once in one process */
const OWNER_SYNC_MAX_RUNNING = 4;
/** Redis keys of the deployment-wide wallet-refresh slots */
const OWNER_SYNC_SLOT_KEY = 'owner-assets-sync:slot';
/** without an NFT whitelist: the one contract-wide import allowed at a time */
const CONTRACT_IMPORT_ANY_LOCK = 'contract-assets-import:any';
/** one public metadata refresh per token per this many seconds */
const TOKEN_SYNC_LOCK_SECONDS = 30;


/**
 * Order re-checks one `GET assets/:chain/:contract/:tokenId` may run: the
 * asset page's best listing / best offer (AssetService.checkAssetOrderStatus,
 * 5 each) plus, when the asset is imported, the import's revalidation of its
 * open listings (AssetDao, at most REVALIDATE_LISTINGS_MAX).
 */
export const ASSET_PAGE_REVALIDATIONS_MAX = 10 + REVALIDATE_LISTINGS_MAX;

@ApiTags('Asset')
@ApiCookieAuth()
@Controller('api/v3')
export class AssetController {
  private readonly logger = new Logger(AssetController.name);
  constructor(
    @InjectModel(Account)
    private accountRepository: typeof Account,
    private readonly cacheService: CacheService,
    private readonly assetService: AssetService,
    private readonly assetProxyService: AssetProxyService,
    private readonly assetExtraService: AssetExtraService,
    private readonly contractService: ContractService,

    private readonly configService: ConfigService,
    private readonly libsService: LibsService,
    private readonly assetDao: AssetDao,
  ) {}

  @Get('assets')
  @ReadOnly() // review 3: getAssetCollection no longer creates / updates rows
  @UseInterceptors(AssetList)
  async getAssets(
    @Query() query: AssetListQueryDTO,
  ): Promise<AssetListResponse> {
    try {
      // get assets from database
      const { rows: existAssets, count: existAssetsTotal } =
        await this.assetService.find(query);

      // just return raw data, and response interceptor will handle it
      return {
        rows: existAssets,
        count: existAssetsTotal,
      };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  /**
   * 更新資料庫
   * @param user
   * @param dto
   * @returns
   */
  // POST (second review S5): starts / cancels a metadata sync for the caller
  @UseGuards(AuthJwtGuard)
  @Post('assets/syncCollection')
  @StrictThrottle()
  async syncCollection(
    @CurrentUser() user: Account,
    @Query() dto: SyncCollectionDTO,
  ) {
    return this.assetService.syncCollection(user, dto);
  }

  // POST (second review S5): starts refreshes of the caller's wallets
  @UseGuards(AuthJwtGuard)
  @Post('assets/fetch')
  @StrictThrottle()
  async fetchAssets(@CurrentUser() user: Account) {
    try {
      const account = await this.accountRepository.findOne({
        where: {
          username: user.username,
        },
        include: [
          {
            model: Wallet,
            required: false,
          },
        ],
      });

      if (!account) {
        throw new HttpException('account not found', 404);
      }

      // one entry per wallet, one status per chain (single-chain setup)
      return await Promise.all(
        account.wallets.map(async (wallet) => [
          await this.syncOwnerAssetsInBackground(
            wallet.address.toLowerCase(),
            ActiveChainConfig.id.toString() as ChainId,
          ),
        ]),
      );
    } catch (err) {
      // a 4xx we raised keeps its message; anything else is a
      // generic 500 from the exception filter (never err.message)
      throw err;
    }
  }

  /**
   * Refresh the NFTs of one wallet in this process, without blocking the
   * request. At most one refresh per wallet every QUEUE_OWNER_ASSETS_EXPIRED
   * seconds (default 300; an atomic Redis SET NX is the lock), and at most
   * OWNER_SYNC_MAX_RUNNING refreshes at once in this process (G15/R21: the
   * unguarded PUT assets/fetch takes any wallet address; each refresh reads up
   * to 50 contracts x 500 tokens over RPC). Beyond that: 429.
   */
  private static runningOwnerSyncs = 0;

  private async syncOwnerAssetsInBackground(
    ownerAddress: string,
    chainId: ChainId,
  ): Promise<AssetUpdateQueue> {
    const queueKey = `${OWNER_UPDATE_ASSETS_QUEUE}-${ownerAddress}-${chainId}`;
    const status: AssetUpdateQueue = {
      queueStatus: QUEUE_STATUS.PENDING,
      ownerAddress,
      chainId,
    };
    const ttl =
      +this.configService.get(QUEUE_ENV.QUEUE_OWNER_ASSETS_EXPIRED) || 300;
    const lockKey = `${queueKey}:lock`;
    if (AssetController.runningOwnerSyncs >= OWNER_SYNC_MAX_RUNNING) {
      throw new HttpException('too many wallet refreshes running, try again later', 429);
    }
    if (!(await this.cacheService.setIfAbsent(lockKey, ttl))) {
      return (
        (await this.cacheService.getCache<AssetUpdateQueue>(queueKey)) ?? {
          ...status,
          queueStatus: QUEUE_STATUS.RUNNING,
        }
      );
    }
    // B4 (review 3): the cap is deployment-wide, not per process: one of
    // OWNER_SYNC_MAX_RUNNING Redis slots (each expires with the refresh's
    // lock, so a crashed process can not keep one)
    const slot = await this.takeOwnerSyncSlot(ttl);
    if (slot === undefined) {
      await this.cacheService.delCache(lockKey);
      throw new HttpException('too many wallet refreshes running, try again later', 429);
    }
    await this.cacheService.setCache(queueKey, status, ttl);

    AssetController.runningOwnerSyncs++;
    this.assetService
      .updateAssetsByQueue({ ownerAddress, chainId })
      .then(() =>
        this.cacheService.setCache(
          queueKey,
          { ...status, queueStatus: QUEUE_STATUS.CONFIRM },
          ttl,
        ),
      )
      .catch((err) =>
        this.logger.error(
          `sync owner assets ${chainId}/${ownerAddress} failed: ${err.message}`,
        ),
      )
      .finally(() => {
        AssetController.runningOwnerSyncs--;
        this.cacheService
          .delCache(slot)
          .catch((err) => this.logger.warn(`owner sync slot ${slot}: ${err?.message}`));
      });

    return status;
  }

  /** a free deployment-wide wallet-refresh slot (its Redis key), or undefined */
  private async takeOwnerSyncSlot(ttl: number): Promise<string | undefined> {
    for (let i = 0; i < OWNER_SYNC_MAX_RUNNING; i++) {
      const key = `${OWNER_SYNC_SLOT_KEY}:${i}`;
      if (await this.cacheService.setIfAbsent(key, ttl)) return key;
    }
    return undefined;
  }

  // Public: refreshes the holdings of any wallet, in the background and under
  // the per-wallet lock and process-wide cap of syncOwnerAssetsInBackground.
  @Put('assets/fetch')
  @StrictThrottle()
  async fetchHoldingAssets(
    @Query('walletAddress') walletAddress: string,
    @Query('chainId') chainId: ChainId,
  ): Promise<AssetUpdateQueue> {
    if (!ETH_ADDRESS_REGEX.test(walletAddress || '') || !+chainId) {
      throw new HttpException('walletAddress and chainId are required', 400);
    }
    if (+chainId !== ActiveChainConfig.id) {
      throw new HttpException('chain not supported', 400);
    }
    return this.syncOwnerAssetsInBackground(
      walletAddress.toLowerCase(),
      ActiveChainConfig.id.toString() as ChainId,
    );
  }

  @Get('/assets/count')
  @ReadOnly()
  async getAssetCount(@Query() query: AssetCountDTO) {
    try {
      return this.assetService.getAssetCount(query);
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  @Get('assets/:id')
  @ReadOnly() // review 3: getAssetCollection no longer creates / updates rows
  @UseInterceptors(AssetInfo)
  async getAsset(@Param() params: AssetParamsDTO): Promise<any> {
    try {
      this.logger.debug(params.id);
      const asset = await this.assetService.findById(params.id);
      return asset;
    } catch (err) {
      // a 4xx we raised keeps its message; anything else is a
      // generic 500 from the exception filter (never err.message)
      throw err;
    }
  }

  @Get('assets/username/:username')
  @ReadOnly() // review 3: getAssetCollection no longer creates / updates rows
  @UseInterceptors(AssetList)
  async getAssetsByUsername(
    @Param() params: GetAssetsByUsernameParamsDTO,
    @Query() query: GetAssetsByUsernameQueryDTO,
  ): Promise<any> {
    try {
      const { rows, count } = await this.assetService.getAssetsByUsername(
        params.username,
        query.chainId,
        query.limit,
        query.page,
      );
      return {
        rows,
        count,
      };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  // 取得 or 更新 contract 所有 assets
  // Runs in this process, in the background: a whole collection takes far
  // longer than a request may. Public, so bounded (R21, decision 16):
  //  - only a contract isImportableNftContract allows (with a whitelist: its
  //    collections; without one any contract, see below), else 403;
  //  - one run per contract at a time (atomic Redis SET NX, released at the end,
  //    expires after QUEUE_CONTRACT_ASSETS_EXPIRED seconds);
  //  - without a whitelist, one contract import at a time in the whole
  //    deployment (CONTRACT_IMPORT_ANY_LOCK), so a stranger can not start
  //    imports of many contracts at once; each import reads at most 20000 NFTs.
  @Post('assets/:chainShortName/:contractAddress/sync')
  @StrictThrottle()
  async syncContractAssets(
    @Param() params: SyncAssetsByContractParamsDTO,
  ): Promise<{ queueStatus: QUEUE_STATUS }> {
    try {
      const chainId = (await this.libsService.findChainIdByChainShortName(
        params.chainShortName,
      )) as ChainId;
      if (!+chainId || +chainId !== ActiveChainConfig.id) {
        throw new HttpException('chain not supported', 400);
      }
      const contractAddress = params.contractAddress.toLowerCase();
      if (!isImportableNftContract(contractAddress)) {
        throw new HttpException('contract is not indexed by this marketplace', 403);
      }

      const ttl =
        +this.configService.get(QUEUE_ENV.QUEUE_CONTRACT_ASSETS_EXPIRED) ||
        3600;
      const queueKey = CacheKeys.contractAssetsQueueKey(
        +chainId,
        contractAddress,
      );
      if (!(await this.cacheService.setIfAbsent(queueKey, ttl))) {
        return { queueStatus: QUEUE_STATUS.RUNNING };
      }
      const anyLock = getNftWhitelist().length === 0;
      if (
        anyLock &&
        !(await this.cacheService.setIfAbsent(CONTRACT_IMPORT_ANY_LOCK, ttl))
      ) {
        await this.cacheService.delCache(queueKey);
        throw new HttpException(
          'another contract import is running, try again later',
          429,
        );
      }

      this.contractService
        .updateAssetsByQueue({ contractAddress, chainId })
        .catch((err) =>
          this.logger.error(
            `sync contract assets ${chainId}/${contractAddress} failed: ${err?.message}`,
          ),
        )
        .finally(async () => {
          await this.cacheService.delCache(queueKey);
          if (anyLock) await this.cacheService.delCache(CONTRACT_IMPORT_ANY_LOCK);
        });

      return { queueStatus: QUEUE_STATUS.PENDING };
    } catch (err) {
      // a 4xx we raised keeps its message; anything else is a
      // generic 500 from the exception filter (never err.message)
      throw err;
    }
  }

  // 強制更新 token metadata
  // Public: only for an importable contract (403 otherwise), and at most one
  // refresh per token every TOKEN_SYNC_LOCK_SECONDS (429 otherwise) (R21).
  @Post('assets/:chainShortName/:contractAddress/:tokenId/sync')
  @StrictThrottle()
  @UseInterceptors(AssetInfo)
  async syncAsset(@Param() params: AssetChainFamilyParamsDTO): Promise<void> {
    try {
      const chainId = await this.libsService.findChainIdByChainShortName(
        params.chainShortName,
      );
      if (!+chainId || +chainId !== ActiveChainConfig.id) {
        throw new HttpException('chain not supported', 400);
      }
      if (!isImportableNftContract(params.contractAddress, params.tokenId)) {
        throw new HttpException('contract is not indexed by this marketplace', 403);
      }
      const lockKey = `asset-sync-lock:${chainId}:${params.contractAddress.toLowerCase()}:${params.tokenId}`;
      if (!(await this.cacheService.setIfAbsent(lockKey, TOKEN_SYNC_LOCK_SECONDS))) {
        throw new HttpException('this token was refreshed a moment ago', 429);
      }
      // The dedicated per-token endpoint is the only metadata fetch in curated mode.
      const refreshed = await this.assetDao.syncAssetOnChain({
        contractAddress: params.contractAddress,
        chainId: chainId as any,
        tokenId: params.tokenId,
      }, { hardRefresh: true });
      if (!refreshed && env.curatedProjects()) {
        throw new HttpException('Metadata unavailable. Existing data was kept.', 502);
      }
      await this.assetService.updateAssetTotalOwners(
        params.contractAddress,
        params.tokenId,
        chainId as any,
      );
      // get asset
      const asset = await this.assetService.getAssetDetailInfo(params);

      return asset;
    } catch (err) {
      // a 4xx we raised keeps its message; anything else is a
      // generic 500 from the exception filter (never err.message)
      throw err;
    }
  }

  @Get('assets/:chainShortName/:contractAddress/:tokenId')
  @Refreshes(
    'imports a missing asset of an importable contract; re-checks its best orders (throttled)',
    refreshScope(
      1,
      ASSET_IMPORT,
      // W8 H2 (review 4): ≤ 10 throttled re-checks of the best orders, and
      // on an import ≤ REVALIDATE_LISTINGS_MAX open listings of the asset
      times(ASSET_PAGE_REVALIDATIONS_MAX, ORDER_REVALIDATION),
      BEST_COLLECTION_OFFER,
      queueRefresh(QueueAsset.name),
    ),
  )
  @UseInterceptors(AssetInfo)
  @UseGuards(AuthJwtGuardOptional)
  // @Cacheable({ seconds: 5 })
  async getAssetByParams(
    @Param() params: AssetChainFamilyParamsDTO,
    @CurrentUser() user: Account,
  ): Promise<any> {
    // const asset = await this.assetService.getAssetDetailInfo(params);
    const asset = await this.assetProxyService.getAssetInfo(params);

    return asset;
  }

  @Put('assets/user/holding')
  @StrictThrottle()
  @Cacheable({ key: 'asset:user:hold:sync', seconds: 30 })
  async syncAssetUserHolding(@Query() query: AssetUserHoldingQueryDTO) {
    try {
      return await this.assetService.syncAssetUserHolding(query);
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  @Get('assets/user/holding')
  @ReadOnly()
  async getAssetUserHolding(@Query() query: AssetUserHoldingQueryDTO) {
    try {
      return await this.assetService.getAssetUserHolding(query);
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }
}
