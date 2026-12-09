import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import BigNumber from 'bignumber.js';
import {
  Asset,
  AssetAsEthAccount,
  Blockchain,
  Collection,
  Contract,
  Currency,
  SeaportOrder,
  SeaportOrderAsset,
} from '@/model/entities';
import { InjectModel } from '@nestjs/sequelize';
import { Promise } from 'bluebird';
import { TransferAssetOwnershipOnchain } from '@/api/v3/asset/asset.interface';
import { AssetDao } from '@/core/dao/asset-dao';
import { ContractType } from '@/core/third-party-api/gateway/constants';
import { GatewayService } from '@/core/third-party-api/gateway/gateway.service';
import { ChainId } from '@/common/utils/types';
import { ethers } from 'ethers';
import { ChainIdMappingSymbol } from '@/common/libs/libs.service';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { Op, QueryTypes } from 'sequelize';
import {
  RpcCall,
  RpcHandlerService,
} from '@/core/third-party-api/rpc/rpc-handler.service';
import {
  ERC1155_TRANSFER_SINGLE_TOPIC0,
  Seaport_ABI,
} from '@/api/v3/order/constants';
import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { SERVICE_FEE_ADDRESS } from '@/common/utils';
import { CurrencyService } from '@/core/third-party-api/currency/currency.service';
import { TRANSFER_TOPIC0 } from '@/api/v3/wallet/constants';
import { ProviderTokens } from '@/model/providers';
import { Sequelize } from 'sequelize-typescript';
import { OrderStateService } from '@/core/order-state/order-state.service';
import { CacheService } from '@/common/cache';
import { ResponseCacheService } from '@/common/cache/response-cache.service';
import {
  COLLECTION_BEST_LISTING_KEY,
  COLLECTION_BEST_OFFER_KEY,
} from '@/api/v3/order/constants';
import { BestCollectionOfferOrder } from '@/api/v3/order/order.interface';
import { BlockStatus } from '@/model/entities/constant-model';
import { OrderState } from '@/core/order-state/order-state';
import { DecisionReadAt } from '@/core/order-state/read-at';
import { asUnavailable, rethrowInfrastructure } from '@/common/errors/infrastructure-errors';
import { OFFER_NET_PER_UNIT_SQL } from '@/core/order-shape/net-price';
import { OFFERABLE_SO_SQL } from '@/core/dao/offerable-order';
import {
  SOA_TOKEN_MATCH_SQL,
  tokenForms,
  tokenMatchReplacements,
} from '@/core/dao/token-match';

@Injectable()
export class OrderDao {
  private readonly logger = new Logger(OrderDao.name);
  constructor(
    @InjectModel(Asset)
    private assetRepository: typeof Asset,

    @InjectModel(Currency)
    private currencyRepository: typeof Currency,

    @InjectModel(AssetAsEthAccount)
    private assetAsEthAccountRepository: typeof AssetAsEthAccount,

    @InjectModel(SeaportOrderAsset)
    private seaportOrderAssetRepository: typeof SeaportOrderAsset,

    @InjectModel(SeaportOrder)
    private seaportOrderRepository: typeof SeaportOrder,

    @Inject(ProviderTokens.Sequelize)
    private readonly sequelizeInstance: Sequelize,

    private readonly rpcHandlerService: RpcHandlerService,
    private currencyService: CurrencyService,

    private readonly assetDao: AssetDao,
    private readonly assetExtraDao: AssetExtraDao,
    private gatewayService: GatewayService,
    private readonly orderStateService: OrderStateService,
    private readonly cacheService: CacheService,
    @InjectModel(Collection)
    private readonly collectionRepository: typeof Collection,
    // review 7, Y1: the best-order caches (per collection) are derived
    // values: the evictable cache store; absent (tests) = cache off
    private readonly responseCache?: ResponseCacheService,
  ) {
    // erc721
    // this.getAddressByTxLog({
    //   chainId: 5000,
    //   txHash:
    //     '0x67a019e58d7c30edd33476957c3f9c0fa1098ea7842354fd5c8fc6d5073699f5',
    //   contractAddress: '0x85bF0746F1D8B7968E760cf2537EA638c6C335B1',
    //   tokenId: '1826',
    // }).then((res) => console.log('res ', res));
    // erc1155
    // this.getAddressByTxLog({
    //   chainId: 137,
    //   txHash:
    //     '0x2a0247a4942f96173ef9a63d2c0a7059b270201e85a9e111e0fa690a8e31e5a8',
    //   contractAddress: '0xcf501ead3ebfa60f40725fca1d82fc05bff63bf2',
    //   tokenId:
    //     '21138977214090593364943312741448760104776551154800851424798826821816790417409',
    // }).then((res) => console.log('res ', res));
  }

  //
  async calListingOrderPrice(
    chainIdStr: string,
    considerations: {
      // endAmount: string;
      // identifierOrCriteria: string;
      itemType: number;
      // recipient: string;
      startAmount: string;
      token: string;
    }[],
  ): Promise<string> {
    let amount = new BigNumber(0);
    let decimals = -1;
    await Promise.map(considerations, async (offerOrConsideration) => {
      if (
        offerOrConsideration.itemType === 0 ||
        offerOrConsideration.itemType === 1
      ) {
        amount = amount.plus(offerOrConsideration.startAmount);
        if (decimals === -1) {
          try {
            const currency = await this.currencyRepository.findOne({
              where: {
                address: offerOrConsideration.token.toLowerCase(),
              },
              include: {
                model: Blockchain,
                where: { chain_id: chainIdStr },
              },
            });
            decimals = currency.decimals;
          } catch (e) {
            // review 8 A2: a database outage is not "not found"
            rethrowInfrastructure(e);
            throw new Error('Currency not found');
          }
        }
      }
    });
    return amount.shiftedBy(-decimals).toString();
  }

  async calListingOrderPerPrice(
    order: { offer: any[]; consideration: any[] },
    totalPrice: string,
  ) {
    let perPrice = totalPrice;
    // find nft amount
    let nftAmount = order.offer.filter((o) => o.itemType >= 2);
    if (nftAmount.length === 0) {
      nftAmount = order.consideration.filter((c) => c.itemType >= 2);
    }
    if (nftAmount.length === 0 || nftAmount.length > 1) {
      //TODO: if bundle order, cannot use partial order
      throw new HttpException(
        'partial order consideration nft amount error',
        400,
      );
    }
    perPrice = new BigNumber(totalPrice)
      .dividedBy(nftAmount[0].startAmount)
      .toString();
    this.logger.debug('order per price: ' + perPrice);
    return perPrice;
  }

  /**
   * 检测订单是否为Native/Wrap Token价格单位
   * @param chainId
   * @param considerations
   */
  async checkOrderNativeToken(
    chainId: number,
    considerations: {
      // endAmount: string;
      // identifierOrCriteria: string;
      itemType: number;
      // recipient: string;
      startAmount: string;
      token: string;
    }[],
  ) {
    const nativeSymbol = ChainIdMappingSymbol[chainId].toLowerCase();
    for (const item of considerations) {
      if (item.itemType === 0 || item.itemType === 1) {
        const currency = await this.currencyRepository.findOne({
          where: {
            address: item.token.toLowerCase(),
          },
          include: {
            model: Blockchain,
            where: { chainId: `${chainId}` },
          },
        });
        if (
          !currency ||
          currency.symbol.toLowerCase().indexOf(nativeSymbol) === -1
        ) {
          this.logger.debug(
            `checkOrderNativeToken ${currency?.symbol} ${chainId} ${item.token.toLowerCase()} `,
          );
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Seaport's own record of the order (see OrderStateService), at or past
   * the block `at` names (review 6 X2: required, no unpinned read).
   */
  getSeaportOrderStatusOnChain(
    hash: string,
    chainId: number | string,
    exchangeAddress: string,
    at: DecisionReadAt,
  ) {
    return this.orderStateService.getOrderStatusOnChain(
      hash,
      +chainId,
      exchangeAddress,
      at,
    );
  }

  /**
   * 清理系统中os的非native/ wrap native token订单
   */
  async cleanNonNativeOrders() {
    return;
  }

  async getOrderServiceFeeInfo(
    chainId: number,
    consideration: {
      token: string;
      amount: string;
      recipient: string;
      itemType: number;
    }[],
  ) {
    let serviceFeeAmount: string = null;
    let serviceFeeUsdPrice: BigNumber | null;
    let serviceFeePrice = new BigNumber(0);
    let serviceFeeToken: string;
    for (const item of consideration) {
      if (item.itemType < 2) {
        if (item.recipient?.toLowerCase() == SERVICE_FEE_ADDRESS) {
          serviceFeeAmount = item.amount.toString();
          serviceFeeToken = item.token.toLowerCase();
        }
      }
    }
    if (serviceFeeAmount) {
      const currency = await this.findCurrency({
        address: serviceFeeToken,
        chainId: chainId,
      });
      serviceFeePrice = new BigNumber(serviceFeeAmount).shiftedBy(
        -currency.decimals,
      );

      const symbolUsd = currency.symbol
        ? await this.currencyService.getSymbolPrice(
          currency.symbol.replace(/^W/i, '') + 'USD',
        )
        : null;
      const symbolUsdPrice = symbolUsd ? symbolUsd.price : 0;
      serviceFeeUsdPrice = serviceFeePrice.multipliedBy(symbolUsdPrice);
    }
    return {
      serviceFeeAmount: serviceFeeAmount,
      serviceFeeUsdPrice: serviceFeeUsdPrice,
    };
  }

  @Cacheable({ key: 'aggregator:core-dao:findCurrency', seconds: 3600 })
  async findCurrency(data: { address: string; chainId: number }) {
    const { address, chainId } = data;
    const currency = await this.currencyRepository.findOne({
      where: {
        address: address,
      },
      include: {
        model: Blockchain,
        where: { chainId: chainId },
      },
    });
    return currency;
  }

  async getAddressByTxLog(params: {
    chainId: number;
    txHash: string;
    contractAddress: string;
    tokenId: string;
  }) {
    const transactionReceipt = await this.gatewayService.getTransactionReceipt(
      params.chainId,
      params.txHash,
    );
    let toAddress = '';
    let fromAddress = '';
    for (const log of transactionReceipt.logs) {
      // handle ERC721 transfer
      if (
        log.address.toLowerCase() == params.contractAddress.toLowerCase() &&
        log.topics[0] === TRANSFER_TOPIC0 &&
        log.data == '0x' &&
        ethers.BigNumber.from(log.topics[3]).toString() === params.tokenId
      ) {
        fromAddress = '0x' + log.topics[1].slice(26);
        toAddress = '0x' + log.topics[2].slice(26);
        break;
      }
      // handle ERC1155 single transfer
      if (
        log.address.toLowerCase() == params.contractAddress.toLowerCase() &&
        log.topics[0] === ERC1155_TRANSFER_SINGLE_TOPIC0 &&
        ethers.BigNumber.from(log.data.slice(0, 66)).toString() ===
        params.tokenId
      ) {
        fromAddress = '0x' + log.topics[2].slice(26);
        toAddress = '0x' + log.topics[3].slice(26);
        break;
      }
    }
    return { fromAddress, toAddress };
  }

  /**
   * The collection's floor listing: same definition as an asset's best
   * listing (AssetExtraDao), over the whole contract.
   */
  async getCollectionBestListing(contractAddress: string, chainId: string) {
    return this.findOrderSummary(
      await this.assetExtraDao.findCollectionBestListingId(
        contractAddress,
        chainId,
      ),
    );
  }

  /** The collection's highest single-token offer. */
  async getCollectionBestOffer(contractAddress: string, chainId: string) {
    return this.findOrderSummary(
      await this.assetExtraDao.findCollectionBestOfferId(
        contractAddress,
        chainId,
      ),
    );
  }

  /**
   * The floor listing as the collection pages show it. Cached briefly; every
   * change of an order's state deletes the entry (OrderStateService), so the
   * cache can only be stale for an expiry that the sweep has not seen yet.
   */
  async getCollectionBestListingCached(
    contractAddress: string,
    chainId: string,
    force = false,
  ) {
    return this.cachedBestOrder(
      `${COLLECTION_BEST_LISTING_KEY}:${contractAddress.toLowerCase()}:${chainId}`,
      () => this.getCollectionBestListing(contractAddress, chainId),
      force,
    );
  }

  async getCollectionBestOfferCached(
    contractAddress: string,
    chainId: string,
    force = false,
  ) {
    return this.cachedBestOrder(
      `${COLLECTION_BEST_OFFER_KEY}:${contractAddress.toLowerCase()}:${chainId}`,
      () => this.getCollectionBestOffer(contractAddress, chainId),
      force,
    );
  }

  private async cachedBestOrder(
    key: string,
    find: () => Promise<SeaportOrder | undefined>,
    force: boolean,
  ) {
    const cached = force ? undefined : await this.responseCache?.getCache<any>(key);
    if (cached) {
      return cached === 'NULL' ? null : cached;
    }
    const order = await find();
    const value = order
      ? {
          id: order.id,
          hash: order.hash,
          price: order.price,
          perPrice: order.perPrice,
          startTime: order.startTime,
          endTime: order.endTime,
          chainId: order.chainId,
          exchangeAddress: order.exchangeAddress,
          platformType: order.platformType,
        }
      : null;
    await this.responseCache?.setCache(key, value ?? 'NULL', 60);
    return value;
  }

  private async findOrderSummary(orderId?: string) {
    if (!orderId) {
      return undefined;
    }
    return this.seaportOrderRepository.findOne({
      subQuery: false,
      attributes: [
        'id',
        'price',
        'perPrice',
        'startTime',
        'endTime',
        'category',
        'isFillable',
        'hash',
        'chainId',
        'exchangeAddress',
        'platformType',
      ],
      where: { id: orderId },
      include: [
        {
          attributes: ['token'],
          model: SeaportOrderAsset,
        },
      ],
    });
  }

  /**
   * THE best collection offer of a collection (second review S6: there were
   * two, and `CollectionService`'s copy skipped the end time and the chain
   * re-check and cached its answer for 7 days). Decision 8: shown only when
   * it is open (`active`, not past its end time) and, re-read from chain just
   * now, its bidder can pay (R11: `revalidateThrottled`; an offer that turns
   * out `unfunded` is skipped and the next best is tried). Ranked by what the
   * seller nets per unit (review 2, S4: OFFER_NET_PER_UNIT_SQL).
   *
   * The answer is cached for BEST_COLLECTION_OFFER_CACHE_SECONDS under
   * {@link bestCollectionOfferCacheKey}; OrderStateService drops that key
   * whenever a collection offer of the collection changes state
   * (refreshBestCollectionOffer), and a cached offer past its end time is
   * never served. `force` rebuilds, at most once per slug per
   * BEST_COLLECTION_OFFER_FORCE_SECONDS (R21).
   */
  async getBestCollectionOffer(
    slug: string,
    force = false,
  ): Promise<BestCollectionOfferOrder> {
    const none: BestCollectionOfferOrder = {
      hasBestCollectionOrder: false,
      bestSeaportOrder: null,
      priceSymbol: null,
    };
    try {
      const cacheKey = bestCollectionOfferCacheKey(slug);
      // the cache store: a failure there is a miss (ResponseCacheService)
      const cached =
        await this.responseCache?.getCache<BestCollectionOfferOrder>(cacheKey);
      const cachedEnd = Number(cached?.bestSeaportOrder?.endTime);
      const usable =
        !!cached && (!cached.hasBestCollectionOrder || cachedEnd > Date.now() / 1000);
      if (usable && !force) {
        return cached;
      }

      // Z12(a): the collection must exist before anything is written for it
      const collection = await this.collectionRepository.findOne({
        attributes: [
          'id',
          'slug',
          'contractAddress',
          'chainId',
          'bestCollectionOfferOrderId',
        ],
        where: { slug, block: { [Op.ne]: BlockStatus.BLOCKED } },
      });
      if (!collection) {
        throw new HttpException(
          `Collection ${slug} not found`,
          HttpStatus.NOT_FOUND,
        );
      }
      // R21: at most one forced rebuild per collection per
      // BEST_COLLECTION_OFFER_FORCE_SECONDS. Z11: a state store that can not
      // answer is a 503 (StateStoreUnavailableError), never "not forced".
      if (
        force &&
        !(await this.cacheService.setIfAbsent(
          `${cacheKey}:force`,
          BEST_COLLECTION_OFFER_FORCE_SECONDS,
        ))
      ) {
        force = false;
        if (usable) return cached;
      }
      if (force) {
        this.logger.debug(`[getBestCollectionOffer] ${slug} isForce:${force}`);
      }

      // U4: THE offerable definition (core/dao/offerable-order.ts). U13: the
      // token in both stored forms (core/dao/token-match.ts) — the read by
      // id below compared the checksummed form only, so an offer stored
      // lower-case was ranked best and then "not found": no best offer shown
      // and the collection's best_collection_offer_order_id cleared.
      const contractTokens = tokenMatchReplacements(collection.contractAddress);
      const findBest = async (skip: string[]) => {
        const [best] = (await this.sequelizeInstance.query(
          `SELECT so.id
             FROM seaport_order so
             JOIN seaport_order_asset soa ON soa.seaport_order_id = so.id
            WHERE so.chain_id = :chainId
              AND so.category = 'offer'
              AND so.offer_type = 'Collection'
              AND ${OFFERABLE_SO_SQL}
              AND soa.item_type IN (4, 5)
              AND ${SOA_TOKEN_MATCH_SQL}
              ${skip.length > 0 ? 'AND so.id NOT IN (:skip)' : ''}
            ORDER BY ${OFFER_NET_PER_UNIT_SQL} DESC NULLS LAST, so.created_at ASC, so.id ASC
            LIMIT 1`,
          {
            replacements: {
              chainId: +collection.chainId,
              ...contractTokens,
              skip,
            },
            type: QueryTypes.SELECT,
          },
        )) as { id: string }[];
        return best?.id ?? null;
      };

      // R11 / decision 8: re-read the bidder's balance and allowance before
      // presenting an offer; one that can not be paid is skipped
      const skipped: string[] = [];
      let bestId = await findBest(skipped);
      for (let tries = 0; bestId && tries < BEST_COLLECTION_OFFER_TRIES; tries++) {
        // null: re-checked less than a throttle period ago, and still
        // `active` in the database (findBest) since then
        // Review 8 Z11 / A2: an infrastructure error (state store, RPC,
        // Postgres) is not "not payable": it propagates (503) - the pointer
        // is not nulled and `none` is not cached. Only another failure of
        // this one candidate's re-check skips it.
        const state = await this.orderStateService
          .revalidateThrottled(bestId)
          .catch((error) => {
            rethrowInfrastructure(error);
            this.logger.warn(
              `getBestCollectionOffer: revalidate ${bestId}: ${error?.message}`,
            );
            return 'unknown' as const;
          });
        if (state === OrderState.ACTIVE || state === null) break;
        // not known to be payable (unfunded, closed, or the chain did not
        // answer): never shown as the best offer
        skipped.push(bestId);
        bestId = await findBest(skipped);
        if (tries === BEST_COLLECTION_OFFER_TRIES - 1) bestId = null;
      }

      const seaportOrder = bestId
        ? await this.seaportOrderRepository.findOne({
            where: { id: bestId },
            include: [
              {
                model: SeaportOrderAsset,
                where: {
                  token: tokenForms(collection.contractAddress),
                },
              },
            ],
          })
        : null;

      if (!seaportOrder) {
        await this.responseCache?.setCache(
          cacheKey,
          none,
          BEST_COLLECTION_OFFER_CACHE_SECONDS,
        );
        if (collection.bestCollectionOfferOrderId !== null) {
          collection.bestCollectionOfferOrderId = null;
          await collection.save();
        }
        return none;
      }

      const currencySymbol = (
        await this.seaportOrderRepository.findOne({
          attributes: ['id'],
          where: { id: seaportOrder.id },
          include: [
            {
              attributes: ['id'],
              required: true,
              model: SeaportOrderAsset,
              include: [
                {
                  required: true,
                  attributes: ['id', 'symbol'],
                  model: Currency,
                },
              ],
            },
          ],
        })
      )?.SeaportOrderAssets[0]?.Currency?.symbol;

      const value: BestCollectionOfferOrder = {
        hasBestCollectionOrder: true,
        bestSeaportOrder: seaportOrder,
        priceSymbol: currencySymbol,
      };
      await this.responseCache?.setCache(
        cacheKey,
        value,
        BEST_COLLECTION_OFFER_CACHE_SECONDS,
      );
      if (collection.bestCollectionOfferOrderId !== seaportOrder.id) {
        collection.bestCollectionOfferOrderId = seaportOrder.id;
        await collection.save();
      }
      return value;
    } catch (e) {
      // Review 8 Z11 / A2: as found every error here answered 200 `none`
      // (an unknown slug, a state store or database outage alike)
      if (e instanceof HttpException) throw e;
      this.logger.error(`get best collection offer error ${slug}: ${e}`);
      throw asUnavailable(`best collection offer ${slug}`, e);
    }
  }
}

/**
 * Seconds the best collection offer is cached (S6). Short: the answer also
 * goes stale without any event (an offer reaching its end time, a bidder
 * spending the offered currency), and the read re-checks the chain anyway.
 */
export const BEST_COLLECTION_OFFER_CACHE_SECONDS = 15;
/** a forced best-collection-offer rebuild runs at most once per slug per this many seconds (R21) */
export const BEST_COLLECTION_OFFER_FORCE_SECONDS = 30;
/** how many candidates the chain re-check tries before showing none */
const BEST_COLLECTION_OFFER_TRIES = 3;

/**
 * Cache key of a collection's best collection offer. OrderStateService drops
 * it when a collection offer of the collection changes state.
 */
export const bestCollectionOfferCacheKey = (slug: string) =>
  `collection:best:collection_offer:${slug}`;
