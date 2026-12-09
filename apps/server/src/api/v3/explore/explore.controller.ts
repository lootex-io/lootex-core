import {
  Controller,
  Get,
  Query,
  HttpException,
  Logger,
  UseInterceptors,
  UseGuards,
} from '@nestjs/common';

import {
  keywordsAssetsQueryDTO,
  collectionQueryDTO,
} from '@/api/v3/explore/explore.dto';
import { AssetService } from '@/api/v3/asset/asset.service';
import { AccountService } from '@/api/v3/account/account.service';
import { CollectionService } from '@/api/v3/collection/collection.service';
import {
  NewAssetList,
  NewAssetSimpleList,
} from '@/api/v3/asset/asset.interceptor';
import { CollectionListInterceptor } from '@/api/v3/collection/collection.interceptor';
import { ExploreService } from '@/api/v3/explore/explore.service';

import { AuthJwtGuard, AuthJwtGuardOptional } from '../auth/auth.jwt.guard';
import { CurrentUser } from '../auth/auth.decorator';
import { Account } from '@/model/entities';
import { Throttle } from '@nestjs/throttler';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { ExploreQuestService } from '@/api/v3/explore/explore-quest.service';
import { ExploreProxyService } from '@/api/v3/explore/proxy/explore-proxy.service';
import { ReadOnly, Refreshes } from '@/common/decorators/http-safety.decorator';
import {
  BEST_COLLECTION_OFFER,
  CONTRACT_TOTALS,
  queueRefresh,
  refreshScope,
} from '@/common/read-only/refresh-scopes';
import { RESTRICTED_LIMIT } from '@/common/utils/constants';
import { QueueExplore } from '@/core/bull-queue/bull-queue.constant';

@Controller('api/v3')
export class ExploreController {
  private readonly logger = new Logger(ExploreController.name);

  constructor(
    private readonly exploreService: ExploreService,
    private readonly exploreQuestService: ExploreQuestService,
    private readonly assetService: AssetService,
    private readonly exploreProxyService: ExploreProxyService,
    private readonly accountService: AccountService,
    private readonly collectionService: CollectionService,
  ) { }

  // B4 (review 3): GET explore/assets_old was removed. Unused by the client,
  // it loaded every asset matching the keyword, every fillable order and
  // every asset of up to 100 collections without a LIMIT on each request
  // (AssetService.exploreAssetsByOpts); GET explore/assets replaces it.

  // getUsers removed as exploreService.users was removed due to missing social features in Core

  @Get('/explore/collections')
  @Refreshes(
    'cached collection totals and best orders',
    refreshScope(RESTRICTED_LIMIT, CONTRACT_TOTALS),
  )
  @UseGuards(AuthJwtGuardOptional)
  @UseInterceptors(CollectionListInterceptor)
  async getCollections(
    @Query() query: collectionQueryDTO,
    @CurrentUser() user: Account,
  ) {
    try {
      const collections = await this.exploreService.collections(query, user);
      return collections;
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  @Get('/explore/assets')
  // review 3: it re-checks the best collection offer of the listed assets'
  // collections (OrderDao.getBestCollectionOffer) and queues a cache refresh
  @Refreshes(
    'best collection offer of the listed assets; cache-or-queue refresh',
    refreshScope(RESTRICTED_LIMIT, BEST_COLLECTION_OFFER, queueRefresh(QueueExplore.name)),
  )
  @UseInterceptors(NewAssetList)
  @Cacheable({ key: 'explore:assets', seconds: 5 })
  async assets(@Query() query: keywordsAssetsQueryDTO) {
    return this.exploreProxyService.assets(query);
    // return this.exploreService.assets(query);
  }

  @Get('/explore/assets/test')
  @Refreshes(
    'cached counts; best collection offer of the listed assets',
    refreshScope(RESTRICTED_LIMIT, BEST_COLLECTION_OFFER, queueRefresh(QueueExplore.name)),
  )
  @UseInterceptors(NewAssetList)
  @Cacheable({ key: 'explore:assets', seconds: 5 })
  async assetsTest(@Query() query: keywordsAssetsQueryDTO) {
    return this.exploreProxyService.assetsTest(query);
    // return this.exploreService.assets(query);
  }

  @Get('/explore/assets/simple')
  @Refreshes(
    'best collection offer and its cache',
    refreshScope(RESTRICTED_LIMIT, BEST_COLLECTION_OFFER),
  )
  @UseInterceptors(NewAssetSimpleList)
  @Cacheable({ key: 'explore:assets:simple', seconds: 5 })
  async assetsSimple(@Query() query: keywordsAssetsQueryDTO) {
    try {
      return await this.exploreService.assetsSimple(query);
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }

  @Get('/explore/assets-by-daily')
  @Refreshes(
    'cached daily list; best collection offer',
    refreshScope(RESTRICTED_LIMIT, BEST_COLLECTION_OFFER),
  )
  @UseGuards(AuthJwtGuard)
  @UseInterceptors(NewAssetList)
  async dailyAssets(@CurrentUser() user: Account) {
    try {
      return await this.exploreQuestService.dailyAssets(user.username);
      // return await this.exploreQuestService.dailyAssets('slider');
    } catch (err) {
      throw err; // never err.message (review 3)
    }
  }
}
