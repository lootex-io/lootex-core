import { curatedIdentity } from '@/common/utils/curated-projects';
import { isImportableNftContract } from '@/common/utils/nft-whitelist';
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { CollectionService } from '@/api/v3/collection/collection.service';

import { ContractService } from '@/api/v3/contract/contract.service';
import { CacheService } from '@/common/cache';
import { ConfigService } from '@nestjs/config';
import { OrderService } from '@/api/v3/order/order.service';
import { LibsService } from '@/common/libs/libs.service';
import { CollectionDao } from '@/core/dao/collection-dao';
import { OrderDao } from '@/core/dao/order-dao';
import { CollectionParamsDTO } from '@/api/v3/collection/collection.dto';

import * as promise from 'bluebird';
import { ChainId } from '@/common/utils/types';
import { InjectModel } from '@nestjs/sequelize';
import { CollectionTradingBoardOneDay } from '@/model/entities';

@Injectable()
export class CollectionDataService {
  private readonly logger = new Logger(CollectionDataService.name);
  constructor(
    @InjectModel(CollectionTradingBoardOneDay)
    private collectionTradingBoardOneDayRepository: typeof CollectionTradingBoardOneDay,
    private readonly collectionService: CollectionService,
    private readonly contractService: ContractService,
    private readonly cacheService: CacheService,
    private readonly configService: ConfigService,
    private readonly orderService: OrderService,
    private readonly libService: LibsService,
    private readonly collectionDao: CollectionDao,
    private readonly orderDao: OrderDao,
  ) {}

  async getCollectionInfo(params: CollectionParamsDTO) {
    try {
      this.logger.debug(params.slug);
      const start = Date.now();
      const collection = await this.collectionService.getCollectionBySlug(
        params.slug,
      );
      if (!collection) {
        throw new HttpException('collection not found', HttpStatus.BAD_REQUEST);
      }

      const [
        randomAssets,
        ownerAddress,
        orderStatistic,
        priceSymbol,
        totalOwners,
        totalItems,
        totalVolume,
        totalTradingCount,
        contractType,
        bestCollectionOffer,

        listingPercents,
        oneDayTradingVolume,
        bestListing,
      ] = await promise.all([
        this.collectionService.getRandomAssets(collection.id),
        collection.ownerAddress,
        // this.collectionService.getCollectionContractOwnerAddress(params.slug),
        this.collectionDao.getCollectionOrderStatistic(
          collection.contractAddress,
          collection.chainId.toString(),
        ),
        this.collectionService.getCollectionPriceSymbol(collection.id),
        this.collectionService.getCacheTotalOwnersByCollectionId(
          collection.id,
          false, // Use cache instead of forcing update on every page view
        ),
        this.collectionService.getCacheTotalItemsByCollectionId(collection.id),
        this.collectionService.totalVolume(collection.id),
        this.collectionService.totalTradingCount(collection.id),
        this.contractService.getContractType(
          collection.chainId.toString() as ChainId,
          collection.contractAddress,
        ),
        this.orderService.getBestCollectionOffer(collection.slug),

        this.collectionService.getCollectionListingPercents(collection.id),
        this.getCollectionOneDayVolume(
          collection.chainId,
          collection.contractAddress,
        ),
        this.collectionService.getCollectionBestListingFromCache(
          collection.contractAddress,
          collection.chainId.toString(),
        ),
      ]);

      // usage of missing autoUpdateCollectionLogoImage removed
      /*
      this.collectionService.autoUpdateCollectionLogoImage(collection.id);
      */
      // review 4 (W8 H2): a second, FORCED and un-awaited best-collection-
      // offer recompute ran after the awaited one on every page view (a chain
      // read per offer for any visitor, outside the declared write list). The
      // awaited call above is the one refresh.

      return {
        id: collection.id,
        chainId: collection.chainId.toString(),
        chainShortName: collection.chainShortName,
        priceSymbol,
        contractAddress: collection.contractAddress,
        contractType: contractType,
        bannerImageUrl: collection.bannerImageUrl,
        logoImageUrl: collection.logoImageUrl,
        featuredImageUrl: collection.featuredImageUrl,
        featuredVideoUrl: collection.featuredVideoUrl,
        name: collection.name,
        slug: collection.slug,
        description: collection.description,
        externalLinks: collection.externalLinks ? collection.externalLinks : [],
        isVerified: collection.isVerified,
        ...curatedIdentity(collection.contractAddress),
        isSensitive: collection.isSensitive,
        serviceFee: collection.serviceFee,
        collectionOffersAllowed: isImportableNftContract(collection.contractAddress),
        creatorFee: collection.creatorFee,
        isCreatorFee: collection.isCreatorFee,
        creatorFeeAddress: collection.creatorFeeAddress,
        officialAddress: collection.officialAddress,

        featured: randomAssets,
        listingPercents,
        // one definition of the floor everywhere (decision 8)
        floorPrice: bestListing?.perPrice || 0,
        bestListing: bestListing,
        bestOffer: orderStatistic.bestOffer,
        currentListing: orderStatistic.currentListing,
        currentOffer: orderStatistic.currentOffer,
        totalListing: orderStatistic.totalListing,
        totalOffer: orderStatistic.totalOffer,
        oneDayTradingVolume: +oneDayTradingVolume,
        totalOwners,
        totalItems,
        totalVolume,
        totalTradingCount,
        ownerAddress,
        bestCollectionOffer,
      };
    } catch (err) {
      // a 4xx we raised keeps its message; anything else is a
      // generic 500 from the exception filter (never err.message)
      throw err;
    }
  }

  async getCollectionOneDayVolume(chainId: number, contractAddress: string) {
    const oneDay = await this.collectionTradingBoardOneDayRepository.findOne({
      where: { contractAddress: contractAddress, chainId: chainId },
    });
    return oneDay?.tradingVolume ?? 0;
  }
}
