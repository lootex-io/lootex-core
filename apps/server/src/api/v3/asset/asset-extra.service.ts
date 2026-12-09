import { Injectable, Logger } from '@nestjs/common';
import { AssetExtra } from '@/model/entities';
import { InjectModel } from '@nestjs/sequelize';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { ResponseCacheService } from '@/common/cache/response-cache.service';

@Injectable()
export class AssetExtraService {
  private readonly logger = new Logger(AssetExtraService.name);

  constructor(
    @InjectModel(AssetExtra)
    private assetExtraRepository: typeof AssetExtra,


    private readonly extraDao: AssetExtraDao,
    // review 7, Y1: the view de-duplication keys (asset x IP x account) follow
    // request input: the evictable cache store. Evicted / cache down = a
    // view may be counted twice, nothing else.
    private readonly responseCache?: ResponseCacheService,
  ) {}

  async incrementAssetViews(
    assetId: string,
    views: number,
    opt: { ip: string; accountId: string },
  ) {
    const key = `asset_view_${assetId}_${opt.ip}_${opt.accountId}`;
    const isViewed = await this.responseCache?.getCache(key);

    if (isViewed) {
      return;
    }

    await this.responseCache?.setCache(key, '1', 60);

    return await this.assetExtraRepository.increment('viewCount', {
      by: views,
      where: { assetId: assetId },
    });
  }
}
