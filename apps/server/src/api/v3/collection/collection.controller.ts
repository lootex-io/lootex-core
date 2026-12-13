import { LibsService } from '@/common/libs/libs.service';
import { OrderService } from '@/api/v3/order/order.service';
import {
  Controller,
  Get,
  Put,
  HttpException,
  Query,
  Body,
  Param,
  UseInterceptors,
  Post,
  UploadedFile,
  Logger,
  UseGuards,
  HttpStatus,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Express } from 'express';

import {
  UploadFile,
  CollectionInfo,
  CollectionList,
  CollectionOwnerAddress,
  CollectionFindResponse,
} from '@/api/v3/collection/collection.interface';
import {
  CollectionParamsDTO,
  CollectionAssetsDTO,
  CollectionUpdateDTO,
  CollectionFloorPriceQueryDTO,
  CollectionListQueryDTO,
  CollectionsParamsDTO,
  GetTradingBoardDTO,
} from '@/api/v3/collection/collection.dto';
import {
  CollectionListInterceptor,
  TradingBoardListInterceptor,
} from '@/api/v3/collection/collection.interceptor';
import { AssetListResponse } from '@/api/v3/asset/asset.interface';
import { AssetList } from '@/api/v3/asset/asset.interceptor';
import { CollectionService } from '@/api/v3/collection/collection.service';
import {
  AuthJwtGuard,
  AuthJwtGuardOptional,
} from '@/api/v3/auth/auth.jwt.guard';
import { CurrentUser, CurrentWallet } from '@/api/v3/auth/auth.decorator';
import { Account, Wallet, Collection } from '@/model/entities';
import {
  formatFeePercent,
  parseFeePercent,
} from '@/core/order-shape/fee-percent';
// the creator fee cap (10 %) and the fee-recipient predicate: one definition
// with the order-shape check (W2 handoff #4, review 4)
import {
  CREATOR_FEE_MAX_BPS,
  isUsableFeeRecipient,
} from '@/core/order-shape/order-shape';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { ChainId } from '@/common/utils/types';
import { keywordsBaseQueryDTO } from '../explore/explore.dto';
import { ContractService } from '@/api/v3/contract/contract.service';
import { ResponseCacheService } from '@/common/cache/response-cache.service';
import { ConfigService } from '@nestjs/config';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';

import { CollectionDao } from '@/core/dao/collection-dao';
import { OrderDao } from '@/core/dao/order-dao';
import { CollectionProxyService } from '@/api/v3/collection/proxy/collection-proxy.service';
import { CollectionDataService } from '@/api/v3/collection/proxy/collection-data.service';
import { ReadOnly, Refreshes } from '@/common/decorators/http-safety.decorator';
import { StrictThrottle } from '@/common/guards/throttle';
import {
  BEST_COLLECTION_OFFER,
  COLLECTION_OWNER,
  CONTRACT_TOTALS,
  queueRefresh,
  refreshScope,
} from '@/common/read-only/refresh-scopes';
import { RESTRICTED_LIMIT } from '@/common/utils/constants';
import { QueueCollection } from '@/core/bull-queue/bull-queue.constant';
import { purgeCollectionFeeAnswers } from './collection-fee-cache';

@ApiTags('Collection')
@ApiCookieAuth()
@Controller('api/v3')
export class CollectionController {
  private readonly logger = new Logger(CollectionController.name);

  constructor(
    private readonly collectionService: CollectionService,
    private readonly contractService: ContractService,
    private readonly responseCache: ResponseCacheService,
    private readonly configService: ConfigService,
    private readonly orderService: OrderService,
    private readonly libService: LibsService,
    private readonly collectionDao: CollectionDao,
    private readonly collectionProxyService: CollectionProxyService,
    private readonly collectionDataService: CollectionDataService,
    private readonly orderDao: OrderDao,
  ) {}

  // ------------------ Upload ------------------

  // uploads removed

  @Get('collections')
  @Refreshes('cached collection totals', refreshScope(RESTRICTED_LIMIT, CONTRACT_TOTALS))
  @UseInterceptors(CollectionListInterceptor)
  @UseGuards(AuthJwtGuardOptional)
  async collectionList(
    @Query() query: CollectionListQueryDTO,
    @CurrentUser() user: Account,
  ): Promise<CollectionFindResponse> {
    try {
      const { rows: existCollections, count: existCollectionsTotal } =
        await this.collectionService.getCollectionsByQuery(query, user);
      return {
        rows: existCollections,
        count: existCollectionsTotal,
      };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  // R10: POST collections (create a collection row for any address, unguarded)
  // was removed: rows are created by the importer for importable contracts.

  @Get('collections/order/floor-price')
  @ReadOnly()
  async getCollectionOrderFloorPrice(
    // review 3 (W6-handoff §6): validated; without contractAddress this was a
    // TypeError (500)
    @Query() query: CollectionFloorPriceQueryDTO,
  ) {
    const { contractAddress, chainId } = query;
    try {
      const order = await this.orderDao.getCollectionBestListing(
        contractAddress,
        chainId,
      );

      if (!order) {
        return {
          contractAddress,
          chainId,
          floorPrice: 0,
        };
      }

      return {
        contractAddress,
        chainId,
        floorPrice: order.perPrice,
      };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  // recordTradingBoard removed

  @UseGuards(AuthJwtGuard)
  @Put('collections/:slug')
  @StrictThrottle()
  async updateCollection(
    @Param() params: CollectionParamsDTO,
    @Body() body: CollectionUpdateDTO,
    @CurrentUser() user: Account,
  ): Promise<CollectionInfo> {
    try {
      this.logger.debug(body);
      this.logger.debug(user);

      const existCollection: Collection =
        await this.collectionService.getCollectionBySlug(params.slug);

      if (!existCollection) {
        throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
      }

      /* Role check removed (admin only logic removed or simplified)
       if (
        (await this.collectionService.isAccountIsCollectionOwner(
          user.id,
          existCollection.id,
        )) === false
      ) {
         throw new HttpException(
          'you are not contract owner',
          HttpStatus.BAD_REQUEST,
        );
      }
      */
      // decision 60 (review 6, orchestrator default, NOT yet confirmed by
      // the product owner): a signed-in account that does not own the
      // collection is forbidden (403); it was a 400
      if (
        (await this.collectionService.isAccountIsCollectionOwner(
          user.id,
          existCollection.id,
        )) === false
      ) {
        throw new HttpException(
          'you are not contract owner',
          HttpStatus.FORBIDDEN,
        );
      }

      // UGC images must be plain web or IPFS links
      for (const [field, url] of [
        ['banner', body.bannerImageUrl],
        ['logo', body.logoImageUrl],
        ['featured', body.featuredImageUrl],
      ]) {
        if (url && !/^(https:\/\/|ipfs:\/\/)/i.test(url)) {
          throw new HttpException(`invalid ${field} url`, 400);
        }
      }

      // R10: only the presentation fields and the creator fee are edited here.
      // Which contract / chain / slug the row is, and the marketplace's own
      // fee fields (serviceFee, officialAddress), never come from a request.
      const editable = {
        bannerImageUrl: body.bannerImageUrl,
        logoImageUrl: body.logoImageUrl,
        featuredImageUrl: body.featuredImageUrl,
        featuredVideoUrl: body.featuredVideoUrl,
        name: body.name,
        description: body.description,
      };
      for (const [key, value] of Object.entries(editable)) {
        if (value !== undefined) existCollection.set(key as keyof Collection, value);
      }
      if (body.externalLinks !== undefined) {
        existCollection.set('externalLinks', body.externalLinks ?? []);
      }
      if (body.isSensitive !== undefined) {
        existCollection.set('isSensitive', !!body.isSensitive);
      }

      // T10: a fee field the body does not carry keeps its stored value; the
      // percentage is exact (basis points, at most two decimals) and stored in
      // its canonical form, never as a float ("1e-7")
      let feeBps: bigint;
      try {
        feeBps = parseFeePercent(
          body.creatorFee !== undefined
            ? body.creatorFee
            : String(existCollection.creatorFee ?? '0'),
        );
      } catch {
        // the DTO checked the body; this is a stored value of before the
        // fixed-decimal rule: the owner has to send a valid one
        throw new HttpException('creatorFee must be set again', 400);
      }
      if (feeBps > CREATOR_FEE_MAX_BPS) {
        throw new HttpException('creatorFee must be at most 10', 400);
      }
      const isCreatorFee =
        body.isCreatorFee !== undefined
          ? !!body.isCreatorFee
          : !!existCollection.isCreatorFee;
      const creatorFeeAddress =
        body.creatorFeeAddress !== undefined
          ? body.creatorFeeAddress
          : existCollection.creatorFeeAddress;
      // U2 (review 4): a recipient that is sent must be a usable one — the
      // zero address (or any non-address) was stored, and the client treats
      // it as "no fee" while the server requires the fee: every listing /
      // offer then failed. One predicate for every layer (order-shape.ts).
      const sentAddress = body.creatorFeeAddress as unknown;
      if (
        sentAddress !== undefined &&
        sentAddress !== null &&
        sentAddress !== '' &&
        !isUsableFeeRecipient(sentAddress)
      ) {
        throw new HttpException(
          'creatorFeeAddress must be a non-zero address',
          400,
        );
      }
      // orchestrator default (review 4 decision 40, review 5 decision 49;
      // NOT yet confirmed by the product owner): the Seaport contract, every
      // currency contract of the chain and the collection's own contract can
      // not receive the creator fee. Review 6, X15: checked for the address
      // that is sent AND, whenever the fee is active, for the EFFECTIVE one
      // (sent ?? stored): re-enabling or raising the fee without sending an
      // address re-activated a stored recipient that is refused.
      const feeActive = isCreatorFee && feeBps > 0n;
      // Review 8, Z13: switching the fee off (or to 0) must work when the
      // stored recipient is refused - decision 58 switches such a fee off at
      // start and asks the owner to act; the dialog and a full-form PUT send
      // the stored address back. A fee that is not active pays nobody, so
      // the deny-list is not applied to the STORED recipient sent back
      // unchanged; a different recipient that is sent is still checked, and
      // turning the fee on again checks the effective one (X15).
      const sentIsStored =
        typeof sentAddress === 'string' &&
        typeof existCollection.creatorFeeAddress === 'string' &&
        sentAddress.toLowerCase() === existCollection.creatorFeeAddress.toLowerCase();
      const checked = [
        ...(isUsableFeeRecipient(sentAddress) && (feeActive || !sentIsStored) ? [sentAddress] : []),
        ...(feeActive && isUsableFeeRecipient(creatorFeeAddress) ? [creatorFeeAddress] : []),
      ];
      if (checked.length > 0) {
        const denied = await this.collectionDao.forbiddenFeeRecipients(
          existCollection.contractAddress,
        );
        if (checked.some((address) => denied.has(address.toLowerCase()))) {
          throw new HttpException(
            sentAddress === undefined
              ? 'the stored creatorFeeAddress is a marketplace, currency or collection contract: send another creatorFeeAddress or switch the creator fee off'
              : 'creatorFeeAddress can not be a marketplace, currency or collection contract',
            400,
          );
        }
      }
      // a fee needs somebody to receive it (a stored zero address is none)
      if (feeActive && !isUsableFeeRecipient(creatorFeeAddress)) {
        throw new HttpException('creatorFeeAddress is required', 400);
      }
      if (body.isCreatorFee !== undefined) {
        existCollection.set('isCreatorFee', isCreatorFee);
      }
      if (body.creatorFee !== undefined) {
        // numeric column: the canonical decimal text is what is stored
        existCollection.set('creatorFee', formatFeePercent(feeBps));
      }
      if (body.creatorFeeAddress !== undefined) {
        // canonical lowercase; '' / null clear it
        existCollection.set(
          'creatorFeeAddress',
          isUsableFeeRecipient(creatorFeeAddress)
            ? creatorFeeAddress.toLowerCase()
            : null,
        );
      }

      await existCollection.save();

      // The asset and collection answers are cached for a long time and
      // carry the collection's fee settings, which new orders must now pay:
      // drop them so that the next order is built with the new fee.
      // review 7, Y1: those answers live in the cache store; review 8, Z13:
      // the one helper every writer of the fee columns uses (best effort
      // here: the change is saved; a store that did not answer drops them
      // within 24 h)
      await purgeCollectionFeeAnswers(this.responseCache);

      const collection = await this.collectionService.getCollectionBySlug(
        params.slug,
      );
      return collection;
    } catch (err) {
      // a 4xx we raised keeps its message; anything else is a
      // generic 500 from the exception filter (never err.message)
      throw err;
    }
  }

  // updateCollectionIsVerified removed

  @UseGuards(AuthJwtGuard)
  @Get('collections/me')
  @ReadOnly()
  async getMyCollections(
    @CurrentUser() user: Account,
  ): Promise<CollectionList> {
    try {
      const collections = await this.collectionService.myCollections(user.id);
      return {
        collections,
      };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  @UseGuards(AuthJwtGuard)
  @Get('collections/in-management')
  @ReadOnly()
  async getMyInManagementCollection(
    @CurrentUser() user: Account,
    @CurrentWallet() wallet: Wallet,
  ): Promise<CollectionList> {
    try {
      const collections = await this.collectionService.inManegementCollections(
        wallet.address,
      );
      return {
        collections,
      };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  @Get('collections/personal')
  @Refreshes(
    'cached collection totals and best orders',
    refreshScope(RESTRICTED_LIMIT, CONTRACT_TOTALS),
  )
  @UseInterceptors(CollectionListInterceptor)
  @UseGuards(AuthJwtGuardOptional)
  async getPersonalCollections(
    @Query() query: keywordsBaseQueryDTO,
    @CurrentUser() user: Account,
  ) {
    return await this.collectionService.exploreCollectionsByOpts(query, user);
  }

  @Get('collections/by-collection-slugs')
  // the static check finds no table write below it (cache entries only)
  @Refreshes('cached best orders', refreshScope(0))
  @UseGuards(AuthJwtGuardOptional)
  async getCollectionsPreviewInfo(
    @Query() query: CollectionsParamsDTO,
    @CurrentUser() user: Account,
  ): Promise<CollectionInfo[]> {
    return this.collectionService.getCollectionPreviewInfo(query.slugs, user);
  }

  @Get('/collections/trading-board')
  @Refreshes(
    'cached best orders and best collection offers',
    refreshScope(RESTRICTED_LIMIT, CONTRACT_TOTALS, BEST_COLLECTION_OFFER),
  )
  @UseInterceptors(TradingBoardListInterceptor)
  @Cacheable({ key: 'collections:trading-board', seconds: 15 })
  async getTradingBoard(@Query() query: GetTradingBoardDTO) {
    if (query.isAllCollection) {
      return await this.collectionService.getTradingBoardAllCollection({
        limit: query.limit,
        page: query.page,
        chainId: query.chainId,
        timeRange: query.timeRange,
      });
    } else {
      return await this.collectionService.getTradingBoard({
        limit: query.limit,
        page: query.page,
        chainId: query.chainId,
        timeRange: query.timeRange,
      });
    }
  }

  // syncCollectionStats removed

  //

  @Get('collections/:slug')
  @Refreshes(
    'best collection offer, cached totals',
    refreshScope(
      1,
      CONTRACT_TOTALS,
      BEST_COLLECTION_OFFER,
      queueRefresh(QueueCollection.name),
    ),
  )
  // @Cacheable({ seconds: 5 })
  getCollectionInfo(@Param() params: CollectionParamsDTO) {
    // return this.collectionDataService.getCollectionInfo(params);
    return this.collectionProxyService.getCollectionInfo(params);
  }

  @Get('collections/:slug/simple')
  @ReadOnly()
  @Cacheable({ key: 'collections:info:simple' })
  async getCollectionSimpleInfo(
    @Param() params: CollectionParamsDTO,
  ): Promise<CollectionInfo> {
    try {
      this.logger.debug(params.slug);
      const collection = await this.collectionService.getCollectionSimpleBySlug(
        params.slug,
      );

      if (!collection) {
        throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
      }
      return collection;
    } catch (err) {
      // a 4xx we raised keeps its message; anything else is a
      // generic 500 from the exception filter (never err.message)
      throw err;
    }
  }

  @Get('collections/:slug/all-assets')
  @ReadOnly()
  @UseInterceptors(AssetList)
  async getCollectionAssets(
    @Param() params: CollectionParamsDTO,
    @Query() query: CollectionAssetsDTO,
  ): Promise<AssetListResponse> {
    try {
      const collection: Collection =
        await this.collectionService.getCollectionBySlug(params.slug);

      if (!collection) {
        throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
      }

      const { rows: existAssets, count: existAssetsTotal } =
        await this.collectionService.getCollectionAssetsBySlug(
          params.slug,
          query.chainId,
          query.limit,
          query.page,
        );

      return {
        rows: existAssets,
        count: existAssetsTotal,
      };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  @Get('collections/:slug/owner')
  @Refreshes(
    'collections.owner_address from the contract owner()',
    refreshScope(1, COLLECTION_OWNER),
  )
  async getCollectionOwner(
    @Param() params: CollectionParamsDTO,
  ): Promise<CollectionOwnerAddress> {
    try {
      const ownerAddress =
        await this.collectionService.getCollectionContractOwnerAddress(
          params.slug,
        );
      return {
        ownerAddress,
      };
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }
}
