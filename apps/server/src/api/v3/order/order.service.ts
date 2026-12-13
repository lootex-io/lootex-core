import { AccountService } from '@/api/v3/account/account.service';
import { env } from '@/configuration/env';
import { GatewayService } from 'core/third-party-api/gateway/gateway.service';
import { CollectionService } from '@/api/v3/collection/collection.service';
import { AssetService } from '@/api/v3/asset/asset.service';
import { CurrencyService } from '@/core/third-party-api/currency/currency.service';
import { AssetEventCategory } from '@/api/v3/asset/asset.interface';
import { assertRunActive } from '@/common/utils/run-exclusive';
import { TraitService } from '@/api/v3/trait/trait.service';
import {
  BestCollectionOfferOrder,
  CacheBestListing,
  Category,
  OfferOrConsiderationItem,
  OfferType,
  OrderCancelledResponse,
  OrderCertification,
  OrderCurrency,
  OrderFulfilledResponse,
  OrderHistoryListResponse,
  OrderResponse,
  ReceivedItem,
  SpentItem,
} from './order.interface';
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import {
  Account,
  Asset,
  AssetAsEthAccount,
  AssetExtra,
  Blockchain,
  Collection,
  Contract,
  Currency,
  PollerProgress,
  SeaportOrder,
  SeaportOrderAsset,
  SeaportOrderHistory,
  Wallet,
} from '@/model/entities';
import BigNumber from 'bignumber.js';
import {
  ConsiderationDTO,
  CreateOrderDTO,
  DisableOrdersDTO,
  GetAccountOrderReceiveDTO,
  GetOrderDTO,
  GetOrderHistoryDTO,
  OfferDTO,
  SyncOrderDTO,
  CERTIFICATION_MAX_ORDERS,
  SyncTransactionDto,
} from './order.dto';
import { orderSortOf } from './order-sort';
import * as promise from 'bluebird';
import { Promise } from 'bluebird';
import { ethers } from 'ethers';
import { CountOptions, Op, QueryTypes, Transaction, literal } from 'sequelize';
import { OFFERABLE_MODEL_SQL, offerableWhere } from '@/core/dao/offerable-order';
import { uintOfTextSql } from '@/core/dao/castable';

/** X8 (WG-handoff H2): a history amount that is not a uint reads as NULL */
const HISTORY_AMOUNT_UINT_SQL = uintOfTextSql('seaport_order_history.amount');
import {
  SOA_TOKEN_MATCH_SQL,
  tokenForms,
  tokenMatchReplacements,
} from '@/core/dao/token-match';
import { Sequelize } from 'sequelize-typescript';
import {
  COLLECTION_BEST_LISTING_KEY,
  COLLECTION_BEST_OFFER_KEY,
  EIP_712_BULK_ORDER_TYPE,
  EIP_712_ORDER_TYPE,
  LOOTEX_SEAPORT_CANCEL_ORDER_TOPIC0,
  LOOTEX_SEAPORT_FULFILL_ORDER_TOPIC0,
  Seaport_ABI,
} from './constants';
import { BlockchainService } from '@/external/blockchain';
import { AssetExtraService } from '@/api/v3/asset/asset-extra.service';
import { InjectModel } from '@nestjs/sequelize';
import { ProviderTokens } from '@/model/providers';
import { logRunDuration } from '@/common/decorator/log-run-duration.decorator';
import { ConfigService } from '@nestjs/config';
import {
  chainBlocktime,
  POLLER_CONVERSION_RATE,
  PollingBatch,
  PollingInterval,
  SEAPORT_ABI,
  SeaportAddress,
  SupportedChains,
} from '@/microservice/event-poller/constants';
import { ChainMap, ChainPerBlockTime } from '@/common/libs/libs.service';
import { ChainId } from '@/common/utils/types';
import { BlockStatus, OrderStatus } from '@/model/entities/constant-model';

import { Cacheable } from '@/common/decorator/cacheable.decorator';
import { ERC1271ABI } from '@/external/smart-contracts/eth/erc1271';
import { ERC1271_MATCH_VALUE } from '../auth/auth.interface';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { CacheService } from '@/common/cache';
import {
  CONTRACT_ADDRESS_UNKNOWN,
  ContractType,
  SERVICE_FEE_ADDRESS,
  SERVICE_FEE_RATE,
} from '@/common/utils';
import { AssetDao } from '@/core/dao/asset-dao';
import { withTimeout } from '@/common/utils/utils.pure';
import * as serialize from 'serialize-javascript';
import { createHash } from 'crypto';
import { RpcEnd } from '@/core/third-party-api/rpc/interfaces';
import { LOG_TYPE, LogService } from '@/core/log/log.service';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import {
  RpcCall,
  RpcHandlerService,
} from '@/core/third-party-api/rpc/rpc-handler.service';
import { OrderDao } from '@/core/dao/order-dao';
// Values of the integer `platform_type` columns
const ORDER_PLATFORM_TYPE = {
  DEFAULT: 0, // this marketplace's own order book
  OPENSEA: 1,
};
import { encodeFunctionData } from 'viem';
import { CollectionDao } from '@/core/dao/collection-dao';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { ResponseCacheService } from '@/common/cache/response-cache.service';
import {
  CALL_ATTEMPTS,
  ChainOrderDraft,
  HEAD_ATTEMPTS,
  OrderStateService,
} from '@/core/order-state/order-state.service';
import { ReadSession } from '@/core/order-state/read-session';
import { ChainFacts, OrderState, decideOpenState, isFullyFilled } from '@/core/order-state/order-state';
import { atBlock, atObserved, strictly } from '@/core/order-state/read-at';
import { ZERO_ADDRESS } from '@/common/utils/constants';
import { inBackground } from '@/common/utils/background';
import { TransientRpcError, isTransientError, redactUrls } from '@/common/utils/poller-retry';
import {
  InfrastructureUnavailableError,
  isRpcUnreachable,
  rethrowInfrastructure,
} from '@/common/errors/infrastructure-errors';
import { fulfilmentItems, signedItems } from '@/core/order-shape/signed-items';
import { OFFER_NET_PER_UNIT_SQL } from '@/core/order-shape/net-price';
import {
  CheckedShape,
  FeeRule,
  ShapeContext,
  checkOrderShape,
  creatorFeeRule,
} from '@/core/order-shape/order-shape';
import { FeePercentError } from '@/core/order-shape/fee-percent';
import { isImportableNftContract } from '@/common/utils/nft-whitelist';
import {
  NftTransfer,
  nftTransfersOf,
  sendersOfNft,
} from './nft-transfer-logs';

/** An order that passed every check of createOrders, ready to be stored. */
type CheckedOrder = {
  order: CreateOrderDTO;
  shape: CheckedShape;
  price: string;
  perPrice: string;
  /** review 6 X2 / X17: the blocks the creation-time chain reads were made at */
  reads: CreationReads;
  /**
   * Review 7 Y3: the state derived from the creation-time chain read
   * (active, or unfunded: the maker has not approved / can not pay), stored
   * in the insert's transaction - no re-derivation after the insert whose
   * failure would leave the order `active`.
   */
  state: OrderState.ACTIVE | OrderState.UNFUNDED;
};

/** Review 7 Y3 / Y4: the creation-time chain read: one session, one block. */
type CreationChain = { facts: ChainFacts; block: number; blockTimestamp: number };

/**
 * Review 8 Z6: the read sessions of ONE request (POST orders, POST
 * orders/bulk): one session for every order of the request, and at most one
 * confirmation at a newer block for the whole request (as found each order
 * opened its own session, and each refused / unfunded one waited for its own
 * newer block: 50 unfunded offers = 50 sequential confirmations, 40-50 s and
 * 500-700 RPC calls). `newer`: undefined = not tried yet, null = no node had
 * a newer block (the first reads stand).
 */
export type CreationReadContext = { session?: ReadSession; newer?: ReadSession | null };

/**
 * Review 8 Z6 (implementer's choice, NOT a product decision): at most this
 * many OPEN `unfunded` orders per maker (a maker who has not approved / can
 * not pay); a request that would store more is refused (400) and stores
 * nothing. Such orders are not offered, cost a row each and are re-derived
 * by the pollers; without a cap a throwaway wallet stored any number.
 */
export const MAX_OPEN_UNFUNDED_PER_MAKER = 20;

/**
 * Review 9 S1 (orchestrator default, NOT yet confirmed by the product
 * owner): at most this many OPEN (active or unfunded) orders per (maker,
 * NFT, side) - listings of one token by one maker, or offers of one maker
 * for one token (a collection offer: for the collection). Units of an
 * ERC-1155 token are listed as ONE listing with a quantity (partial fills),
 * so a legitimate maker needs one, at most a few (price steps). Every open
 * listing of a token is re-derived when the token changes hands; without a
 * cap one maker could store any number of one-unit listings and make that
 * work unbounded. A request that would exceed it is refused (400) and
 * stores nothing. The sum of listed units against the units held is NOT
 * checked here (verification/backlog.md).
 */
export const MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE = 20;

/**
 * Review 8 Z6: the stated bound of RPC requests of POST orders / POST
 * orders/bulk (verification/public-endpoints.md), for a request of `orders`
 * orders with at most `itemsPerOrder` offer items each (the order shape
 * allows one NFT / currency item on the offer side):
 *   creation-time reads: 2 sessions x (HEAD_ATTEMPTS eth_blockNumber +
 *   CALL_ATTEMPTS block header) + per order and session (2 + 2 x items)
 *   eth_calls x CALL_ATTEMPTS;
 *   per order: getOrderHash 1, signature (POST orders: 1 EIP-1271 / bulk:
 *   one validate for the request), collection-offer target <= 2, missing
 *   asset import <= 4 (tokenURI, ownerOf / balanceOf, ERC-165 x 2).
 */
export const creationRpcBound = (orders: number, itemsPerOrder = 1): number =>
  2 * (HEAD_ATTEMPTS + CALL_ATTEMPTS) +
  orders * 2 * (2 + 2 * itemsPerOrder) * CALL_ATTEMPTS +
  orders * (1 + 1 + 2 + 4) +
  1;

/**
 * Review 6 X2 / X17: where the creation-time checks read the chain. Stored
 * on the order row: `chain_read_block` (the newest of these reads: every
 * later re-derivation of the order reads at or past it, so the re-derivation
 * right after storing can not hear "the maker does not own it yet" from a
 * node behind the one that said it does) and `counter_read_block` /
 * `counter_read_block_time` (the block at which the order's counter was
 * current: the counter-ahead settle rule counts chain time from it).
 */
type CreationReads = {
  chainReadBlock: number;
  counterReadBlock: number;
  counterReadBlockTime: number;
};

const CHAIN_NOT_READ =
  'Could not read the chain at the latest block yet (RPC node behind or unavailable); try again';

const isSeaportEoaSignature = (signature: string): boolean =>
  /^0x[0-9a-fA-F]{128}$/.test(signature) ||
  /^0x[0-9a-fA-F]{128}(1b|1c)$/i.test(signature);

/** PUT orders/best-listing recomputes a collection's floor at most once per this many seconds (R21) */
const BEST_LISTING_FORCE_SECONDS = 30;

/**
 * PUT orders/sync/:chainId/:txHash applies at most this many Seaport events of
 * one transaction (T5, review 3); the rest are left to the pollers (a larger
 * cart is still recorded, only later; the answer says how many were left).
 */
export const SYNC_TX_MAX_SEAPORT_EVENTS = 16;
/** ... and works on this many of them at a time */
export const SYNC_TX_CONCURRENCY = 2;

@Injectable()
export class OrderService {
  protected readonly logger = new Logger(OrderService.name);

  constructor(
    @Inject(ProviderTokens.Sequelize)
    private readonly sequelizeInstance: Sequelize,

    @InjectModel(Asset)
    private assetRepository: typeof Asset,

    @InjectModel(AssetAsEthAccount)
    private assetAsEthAccountRepository: typeof AssetAsEthAccount,

    @InjectModel(AssetExtra)
    private assetExtraRepository: typeof AssetExtra,

    @InjectModel(Account)
    private accountRepository: typeof Account,

    @InjectModel(Wallet)
    private walletRepository: typeof Wallet,

    @InjectModel(SeaportOrder)
    private seaportOrderRepository: typeof SeaportOrder,

    @InjectModel(SeaportOrderAsset)
    private seaportOrderAssetRepository: typeof SeaportOrderAsset,

    @InjectModel(SeaportOrderHistory)
    private seaportOrderHistoryRepository: typeof SeaportOrderHistory,

    @InjectModel(Collection)
    private collectionRepository: typeof Collection,

    @InjectModel(Currency)
    private currencyRepository: typeof Currency,

    @InjectModel(PollerProgress)
    private pollerProgressRepository: typeof PollerProgress,

    private readonly configService: ConfigService,

    private readonly blockchainService: BlockchainService,

    private readonly assetService: AssetService,

    private readonly assetExtraService: AssetExtraService,

    private readonly accountService: AccountService,

    private readonly gatewayService: GatewayService,

    private traitService: TraitService,

    private assetExtraDao: AssetExtraDao,

    private seaportOrderHistoryDao: SeaportOrderHistoryDao,

    private currencyService: CurrencyService,

    private orderDao: OrderDao,
    private collectionDao: CollectionDao,
    private assetDao: AssetDao,

    private collectionService: CollectionService,

    private readonly rpcHandlerService: RpcHandlerService,

    private readonly cacheService: CacheService,

    private readonly logService: LogService,

    private readonly orderStateService: OrderStateService,

    // review 7, Y1: counts per request are cached answers (cache store);
    // absent in unit tests that build the service by hand (= cache off)
    @Optional() private readonly responseCache?: ResponseCacheService,
  ) { }

  /**
   * Orders are only accepted for the chain and the Seaport contract(s) this
   * marketplace is configured for. Everything after this check (signature
   * validation, order hash) asks the contract at `exchangeAddress`, so an
   * unchecked address would let the caller choose who answers.
   */
  assertOrderTarget(order: CreateOrderDTO) {
    if (Number(order?.chainId) !== ActiveChainConfig.id) {
      throw new HttpException(
        `Unsupported chainId ${order?.chainId}, this marketplace runs on ${ActiveChainConfig.id}`,
        400,
      );
    }
    const exchangeAddress = `${order.exchangeAddress}`.toLowerCase();
    if (
      !ActiveChainConfig.contracts.seaport.some(
        (address) => address.toLowerCase() === exchangeAddress,
      )
    ) {
      throw new HttpException(
        `Unsupported exchangeAddress ${order.exchangeAddress}`,
        400,
      );
    }
  }

  /**
   * Review 7 Y3 / Y4: the creation-time chain read of an order not stored
   * yet - everything its state is derived from (Seaport status and counter,
   * owner / balance, approval / allowance; `OrderStateService.readChainIn`)
   * in ONE read session: one head at or past the latest block the server
   * has observed (review 6 X2: POST orders knows no block of its own; the
   * client's block is a claim), every read pinned to it, plus that block's
   * timestamp. A node that can not answer is retried at that block; when it
   * still can not, 503 "try again" and nothing is stored.
   */
  async readChainForCreation(
    order: CreateOrderDTO,
    request: CreationReadContext = {},
  ): Promise<CreationChain> {
    const draft: ChainOrderDraft = {
      hash: order.hash,
      offerer: order.offerer,
      exchangeAddress: order.exchangeAddress,
      conduitKey: order.conduitKey,
      SeaportOrderAssets: [
        ...order.offer.map((item) => ({ ...item, side: 0 })),
        ...order.consideration.map((item) => ({ ...item, side: 1 })),
      ].map((item) => ({
        side: item.side,
        itemType: Number(item.itemType),
        token: `${item.token}`,
        identifierOrCriteria: `${item.identifierOrCriteria}`,
        startAmount: `${item.startAmount}`,
      })),
    };
    try {
      // Z6: one session for the whole request (every order is for the
      // configured chain: assertOrderTarget)
      request.session ??= await this.orderStateService.openReadSession(
        +order.chainId,
        strictly(atObserved('POST orders: creation-time derivation')),
      );
      let session = request.session;
      let facts = await this.orderStateService.readChainIn(draft, session);
      if (!this.creationReadIsPositive(order, facts)) {
        // Review 7 Y3 / Y4 (implementer's choice): a refusal or an
        // `unfunded` verdict is confirmed once at a NEWER block when a node
        // has one. POST orders requires only the latest observed block, but
        // the maker's own last transaction (the approval or the purchase
        // the modal sent just before signing, a counter increment) may be
        // newer: behind a load-balanced endpoint the first head may come
        // from a backend that has not got it. Only ever a newer read (never
        // older than the first); when no node has a newer block within the
        // session's attempts (a healthy node at the head), the first read
        // stands.
        // Z6: at most one newer session per request, shared by every order
        // that needs the confirmation
        if (request.newer === undefined) {
          try {
            request.newer = await this.orderStateService.openReadSession(
              +order.chainId,
              strictly(atBlock(session.block + 1, 'POST orders: a refusal confirmed at a newer block')),
            );
          } catch (e) {
            if (!isTransientError(e)) throw e;
            request.newer = null;
          }
        }
        if (request.newer) {
          facts = await this.orderStateService.readChainIn(draft, request.newer);
          session = request.newer;
        }
      }
      return { facts, block: session.block, blockTimestamp: await session.blockTimestamp() };
    } catch (e) {
      this.logger.warn(
        `createOrder ${order.hash}: chain not read now: ${redactUrls(`${e?.message ?? e}`).slice(0, 300)}`,
      );
      if (isTransientError(e)) throw new HttpException(CHAIN_NOT_READ, 503);
      throw new HttpException('Could not read the order on chain', 503);
    }
  }

  /** Would the creation-time read let the order be stored `active`? */
  private creationReadIsPositive(order: CreateOrderDTO, facts: ChainFacts): boolean {
    try {
      this.assertOffererHoldsOfferedNfts(order, facts);
      this.assertNotDeadOnChain(order, facts);
    } catch {
      return false;
    }
    return (
      decideOpenState({ endTime: Number(order.endTime), counter: `${order.counter}` }, facts) ===
      OrderState.ACTIVE
    );
  }

  /**
   * A listing is only stored while its offerer holds what it offers. Read from
   * chain (the creation-time read, `readChainForCreation`) rather than from
   * the asset tables: those lag behind by a poll. A "not owner" from that read
   * (a node at or past the latest observed block) refuses this request only
   * (nothing is stored), so a buyer whose purchase is newer than that block
   * retries.
   */
  assertOffererHoldsOfferedNfts(order: CreateOrderDTO, facts: ChainFacts): void {
    const offered = facts.offerItems;
    order.offer.forEach((item, index) => {
      const read = offered[index];
      let held = true;
      if (item.itemType === 2) {
        held = read?.ownsToken === true;
      } else if (item.itemType === 3) {
        held = new BigNumber(read?.balance ?? 0).gte(item.startAmount);
      }
      if (!held) {
        throw new HttpException(
          `Offerer does not own ${item.token}/${item.identifierOrCriteria}`,
          400,
        );
      }
    });
  }

  /**
   * An order that Seaport will never fill is not stored: cancelled, already
   * completely filled, or signed with a counter the offerer has since
   * incremented (decision 10). The poller only hears about events from now
   * on, so nothing would ever correct such a row.
   */
  assertNotDeadOnChain(order: CreateOrderDTO, facts: ChainFacts): void {
    if (facts.status.isCancelled) {
      throw new HttpException('Order is cancelled on chain', 400);
    }
    if (isFullyFilled(facts.status)) {
      throw new HttpException('Order is already filled on chain', 400);
    }
    const chainCounter = new BigNumber(facts.counter);
    if (chainCounter.gt(order.counter)) {
      // counters only grow: the maker has incremented past this order
      throw new HttpException('Order counter is not the current one', 400);
    }
    if (!chainCounter.eq(order.counter)) {
      // a lower counter: the node may simply not have the maker's increment
      // yet (decision 37) - not a verdict on the order; refused for now
      throw new HttpException(
        'Order counter is ahead of the chain as read now (RPC node behind?); try again',
        503,
      );
    }
  }

  /**
   * What `checkOrderShape` needs to know about this marketplace: the
   * currencies of the configured chain, the operator's fee and the creator fee
   * of every collection in the order. Fees are shares of the order's whole
   * price (decimal arithmetic, `feeDue`), paid in the order's one currency.
   */
  async orderShapeContext(order: {
    offer?: unknown;
    consideration?: unknown;
  }): Promise<ShapeContext> {
    const currencies = await this.currencyRepository.findAll({
      attributes: ['address'],
      include: {
        model: Blockchain,
        attributes: [],
        where: { chain_id: ActiveChainConfig.id },
      },
    });
    const items = [
      ...(Array.isArray(order.offer) ? order.offer : []),
      ...(Array.isArray(order.consideration) ? order.consideration : []),
    ] as { itemType?: unknown; token?: unknown }[];
    const nftContracts = new Set(
      items
        .filter(
          (item) =>
            typeof item?.itemType === 'number' &&
            item.itemType >= 2 &&
            typeof item.token === 'string',
        )
        .map((item) => (item.token as string).toLowerCase()),
    );
    const creatorFees = new Map<string, FeeRule>();
    for (const contractAddress of nftContracts) {
      const collection = await this.collectionRepository.findOne({
        attributes: ['isCreatorFee', 'creatorFee', 'creatorFeeAddress'],
        where: { contractAddress, chainId: ActiveChainConfig.id.toString() },
      });
      // U2 / U17: the one creator-fee rule of core/order-shape (shared with
      // the client). `Number(creatorFee) > 0` let a negative or malformed
      // value through as "no fee"; now such a value refuses the order (fail
      // closed) until the owner sets the fee again. A missing / zero
      // recipient is a disabled fee, as on the client.
      let rule: FeeRule | null;
      try {
        rule = creatorFeeRule(
          collection && {
            isCreatorFee: !!collection.isCreatorFee,
            creatorFee: collection.creatorFee,
            creatorFeeAddress: collection.creatorFeeAddress,
          },
        );
      } catch (error) {
        if (!(error instanceof FeePercentError)) throw error;
        this.logger.warn(
          `collection ${contractAddress}: creator fee misconfigured (${error.message}); its orders are refused`,
        );
        throw new HttpException(
          'Order shape not accepted: the collection creator fee is misconfigured; no order can be accepted until its owner sets it again',
          400,
        );
      }
      if (rule) creatorFees.set(contractAddress, rule);
    }
    return {
      now: Date.now() / 1000,
      currencies: currencies.map((currency) => currency.address.toLowerCase()),
      fees: {
        marketplace:
          SERVICE_FEE_RATE > 0
            ? { recipient: SERVICE_FEE_ADDRESS.toLowerCase(), percent: SERVICE_FEE_RATE }
            : null,
        creator: (contract) => creatorFees.get(contract) ?? null,
      },
    };
  }

  /**
   * Only the shapes the marketplace's own client creates are stored
   * (core/order-shape/order-shape.ts): one NFT for one currency, fixed
   * amounts, fees to the configured recipients, no zone / conduit. The
   * category the caller states must match the shape.
   */
  async assertOrderShape(order: CreateOrderDTO): Promise<CheckedShape> {
    const result = checkOrderShape(order, await this.orderShapeContext(order));
    if (result.ok === false) {
      throw new HttpException(
        `Order shape not accepted: ${(result as { reason: string }).reason}`,
        400,
      );
    }
    const { shape } = result as { shape: CheckedShape };
    const category = shape.kind === 'listing' ? Category.LISTING : Category.OFFER;
    if (order.category !== category) {
      throw new HttpException(
        `Order shape not accepted: a ${shape.kind} is not a ${order.category}`,
        400,
      );
    }
    return shape;
  }

  /** Stores one order (all checks of {@link createOrders}). */
  async createOrder(
    order: CreateOrderDTO,
    options?: {
      apiKey?: string;
    },
  ) {
    const [created] = await this.createOrders([order], options);
    return created;
  }

  /**
   * Stores orders all or nothing (second review S15): every order is checked
   * (target, shape, hash, signature, expiry, ownership, Seaport status and
   * counter, duplicates in the database and in the request, collection-offer
   * target) before any is stored, and all rows are written in one
   * transaction. Derived state (revalidation, best orders) is refreshed after
   * the commit, per order.
   */
  async createOrders(
    orders: CreateOrderDTO[],
    _options?: {
      apiKey?: string;
    },
  ) {
    const seen = new Set<string>();
    const checked: CheckedOrder[] = [];
    // Z6: one read session (and at most one confirmation) for the request
    const reads: CreationReadContext = {};
    for (const order of orders) {
      const hash = `${order.hash}`.toLowerCase();
      if (seen.has(hash)) {
        throw new HttpException('The same order is in the request twice', 400);
      }
      seen.add(hash);
      checked.push(await this.checkOrderBeforeStoring(order, reads));
    }
    await this.assertUnfundedCap(checked);
    await this.assertPerAssetCap(checked);
    const stored = await this.sequelizeInstance.transaction(
      async (t: Transaction) => {
        const rows: { order: CreateOrderDTO; id: string; assetIds: string[] }[] = [];
        for (const one of checked) {
          rows.push(await this.insertCheckedOrder(one, t));
        }
        return rows;
      },
    );
    const responses = [];
    for (const row of stored) {
      responses.push(await this.afterOrderStored(row.order, row.id, row.assetIds));
    }
    return responses;
  }

  /**
   * Review 8 Z6: a maker may have at most MAX_OPEN_UNFUNDED_PER_MAKER open
   * `unfunded` orders, counting the ones this request would store.
   */
  private async assertUnfundedCap(checked: CheckedOrder[]) {
    const perMaker = new Map<string, number>();
    for (const one of checked) {
      if (one.state !== OrderState.UNFUNDED) continue;
      const maker = `${one.order.offerer}`.toLowerCase();
      perMaker.set(maker, (perMaker.get(maker) ?? 0) + 1);
    }
    for (const [maker, adding] of perMaker) {
      const open = await this.orderStateService.countOpenUnfundedOf(maker);
      if (open + adding > MAX_OPEN_UNFUNDED_PER_MAKER) {
        throw new HttpException(
          `At most ${MAX_OPEN_UNFUNDED_PER_MAKER} open orders the maker can not pay or deliver yet (unfunded): approve / fund them or cancel some first`,
          400,
        );
      }
    }
  }

  /**
   * Review 9 S1: a maker may have at most MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE
   * open orders per (NFT, side), counting the ones this request would store.
   */
  private async assertPerAssetCap(checked: CheckedOrder[]) {
    const groups = new Map<
      string,
      { maker: string; category: Category; token: string; identifier: string; adding: number }
    >();
    for (const { order, shape } of checked) {
      const maker = `${order.offerer}`.toLowerCase();
      const category = shape.kind === 'listing' ? Category.LISTING : Category.OFFER;
      const token = shape.nft.token.toLowerCase();
      const identifier = `${shape.nft.identifier}`;
      const key = `${maker}|${category}|${token}|${identifier}`;
      const group = groups.get(key) ?? { maker, category, token, identifier, adding: 0 };
      group.adding += 1;
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const open = await this.orderStateService.countOpenOrdersOfMakerAsset(group);
      if (open + group.adding > MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE) {
        throw new HttpException(
          `At most ${MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE} open ${group.category === Category.LISTING ? 'listings' : 'offers'} per maker for one item: list several units as one listing with a quantity, or cancel some first`,
          400,
        );
      }
    }
  }

  /**
   * S18: a collection offer is only stored for an NFT collection this
   * marketplace can import: an importable contract (the NFT whitelist, when
   * one is configured) that is a known collection or declares ERC-721 /
   * ERC-1155 through ERC-165 on the configured chain.
   */
  async assertCollectionOfferTarget(shape: CheckedShape) {
    if (shape.kind !== 'collection-offer') return;
    const contractAddress = shape.nft.token.toLowerCase();
    if (!isImportableNftContract(contractAddress)) {
      throw new HttpException(
        'Collection offers are only accepted for collections this marketplace indexes',
        400,
      );
    }
    const known = await this.collectionRepository.findOne({
      attributes: ['id'],
      where: { contractAddress, chainId: ActiveChainConfig.id.toString() },
    });
    if (known) return;
    let standard: string | null = null;
    try {
      standard = await this.gatewayService.nativeNftInterfaceOf(
        ActiveChainConfig.id.toString() as ChainId,
        contractAddress,
      );
    } catch (error) {
      // T2: never the upstream text (an RPC error carries the endpoint URL)
      this.logger.warn(
        `assertCollectionOfferTarget ${contractAddress}: ${redactUrls(`${error?.message ?? error}`)}`,
      );
      throw new HttpException('Could not check the collection contract', 503);
    }
    const expected = shape.nft.itemType === 4 ? 'ERC721' : 'ERC1155';
    if (standard !== expected) {
      throw new HttpException(
        `${contractAddress} is not an ${expected} collection on this chain`,
        400,
      );
    }
  }

  /** Every check {@link createOrders} makes before storing an order. */
  private async checkOrderBeforeStoring(
    order: CreateOrderDTO,
    requestReads: CreationReadContext = {},
  ): Promise<CheckedOrder> {
    this.assertOrderTarget(order);
    const shape = await this.assertOrderShape(order);
    if (shape.kind !== 'collection-offer' &&
        !isImportableNftContract(shape.nft.token, String(shape.nft.identifier))) {
      throw new HttpException('Token outside the indexed collections', 400);
    }
    await this.assertCollectionOfferTarget(shape);

    // T15 (review 3): always. The hash an order is stored under is the hash
    // Seaport computes from its parameters; there is no switch to skip this
    // (the former "verify order" setting let an order be stored under any hash: squatting
    // another order's hash, events applied to the wrong row).
    const validatedHash = await this.getOrderHash(order);
    if (order.hash !== validatedHash) {
      throw new HttpException('Invalid order hash', 400);
    }

    if (order.message) {
      const isSignatureValid = await this.verifySignature(
        order.message,
        order.signature,
        order.offerer,
        +order.chainId,
      );
      if (!isSignatureValid) {
        throw new HttpException('Invalid signature', 400);
      }
    }

    if (Number(order.endTime) <= Date.now() / 1000) {
      throw new HttpException('Order has already expired', 400);
    }
    // review 7 Y3 / Y4: one creation-time read; the checks and the state
    // the order is stored with come from it
    const chain = await this.readChainForCreation(order, requestReads);
    this.assertOffererHoldsOfferedNfts(order, chain.facts);
    this.assertNotDeadOnChain(order, chain.facts);
    const derived = decideOpenState(
      { endTime: Number(order.endTime), counter: `${order.counter}` },
      chain.facts,
    );
    if (derived === null) {
      throw new HttpException(CHAIN_NOT_READ, 503);
    }
    if (derived !== OrderState.ACTIVE && derived !== OrderState.UNFUNDED) {
      throw new HttpException(`Order can not be filled on chain (${derived})`, 400);
    }
    const reads: CreationReads = {
      chainReadBlock: chain.block,
      counterReadBlock: chain.block,
      counterReadBlockTime: chain.blockTimestamp,
    };

    // check hash is unique
    const exitsOrder = await this.seaportOrderRepository.findOne({
      where: { hash: order.hash },
    });
    this.logger.debug('exitsOrder: ' + exitsOrder);
    if (exitsOrder) {
      throw new HttpException('This order already exists', 400);
    }

    const price = await this.calculateSeaportOrderPrice(order);
    this.logger.debug('order price: ' + price);
    if (price === '0') {
      throw new HttpException('Order price is 0', 400);
    }

    let perPrice = price;
    // partial order 使用
    if (order.orderType === 1 || order.orderType === 3) {
      // find nft amount
      let nftAmount = [];
      nftAmount = order.offer.filter((o) => o.itemType >= 2);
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
      perPrice = new BigNumber(price)
        .dividedBy(nftAmount[0].startAmount)
        .toString();
      this.logger.debug('order per price: ' + perPrice);
    }

    await this.syncMissingOrderAssets(order);
    return { order, shape, price, perPrice, reads, state: derived };
  }

  /** Writes one checked order's rows inside the caller's transaction. */
  private async insertCheckedOrder(
    { order, shape, price, perPrice, reads, state }: CheckedOrder,
    t: Transaction,
  ): Promise<{ order: CreateOrderDTO; id: string; assetIds: string[] }> {
    // 定義相關 asset
    let assetIds: string[] = null;
    let isCollectionOffer = false;
    const nftContractAddress = [];
    const createdOrders: {
      hash: string;
      chainId: ChainId;
      exchangeAddress: string;
    } = { hash: null, chainId: null, exchangeAddress: null };
    const seaportOrder = await (async () => {
        // define offerType
        let offerType: OfferType;
        if (shape.kind === 'offer') offerType = OfferType.NORMAL;
        if (shape.kind === 'collection-offer') offerType = OfferType.COLLECTION;

        // add seaport_order
        const dbOrder = await this.seaportOrderRepository.create(
          {
            offerer: order.offerer.toLowerCase(),
            signature: order.signature,
            hash: order.hash,
            category: order.category,
            orderType: order.orderType,
            offerType,
            startTime: order.startTime,
            endTime: order.endTime,
            status: OrderState.ACTIVE,
            isFillable: true,
            isCancelled: false,
            isExpired: false,
            isValidated: false,
            totalOriginalConsiderationItems:
              order.totalOriginalConsiderationItems,
            zone: `${order.zone}`.toLowerCase(),
            zoneHash: order.zoneHash,
            counter: order.counter,
            conduitKey: order.conduitKey,
            exchangeAddress: order.exchangeAddress?.toLowerCase(),
            chainId: order.chainId,
            salt: order.salt,
            price: +price,
            perPrice: +perPrice,
          },
          { transaction: t },
        );
        // review 6 X2 / X17: the blocks of the creation-time reads
        await this.orderStateService.recordCreationReads(dbOrder.id, reads, t);
        createdOrders.hash = order.hash;
        createdOrders.chainId = order.chainId;
        createdOrders.exchangeAddress = order.exchangeAddress;

        // add seaport_order_asset
        type OfferAndConsideration = OfferOrConsiderationItem & {
          side: number;
          itemIndex: number;
        };
        // itemIndex: the position the maker signed the item at (G13)
        const offer = order.offer.map((o, itemIndex) => {
          return { ...o, side: 0, itemIndex };
        });
        const consideration = order.consideration.map((o, itemIndex) => {
          return { ...o, side: 1, itemIndex };
        });
        const offerAndConsiderations: OfferAndConsideration[] = [
          ...offer,
          ...consideration,
        ];
        const assets = [];
        let mainCurrency: Currency = null;
        const seaportOrderAsset = await Promise.map(
          offerAndConsiderations,
          async (offerAndConsideration: OfferAndConsideration) => {
            let asset: Asset = null;
            let currency: Currency = null;
            if (
              offerAndConsideration.itemType === 0 ||
              offerAndConsideration.itemType === 1
            ) {
              // native or ERC20
              try {
                currency = await this.currencyRepository.findOne({
                  where: {
                    address: Buffer.from(
                      offerAndConsideration.token.toLowerCase(),
                    ),
                  },
                  include: {
                    model: Blockchain,
                    where: { chain_id: order.chainId },
                  },
                });
                if (!mainCurrency) {
                  mainCurrency = currency;
                }
                this.logger.debug('currency: ' + currency.id);
              } catch (e) {
                // review 8 A2: a database outage is not "not found"
                rethrowInfrastructure(e);
                throw new HttpException(
                  'offer or consideration Currency not found',
                  400,
                );
              }
            } else if (
              offerAndConsideration.itemType === 2 ||
              offerAndConsideration.itemType === 3
            ) {
              // erc721 or erc1155
              try {
                asset = await this.assetRepository.findOne({
                  where: {
                    token_id: offerAndConsideration.identifierOrCriteria,
                    chain_id: order.chainId,
                  },
                  include: {
                    model: Contract,
                    where: {
                      address: Buffer.from(
                        offerAndConsideration.token.toLowerCase(),
                      ),
                    },
                  },
                });
                this.logger.debug('asset: ' + asset.id);
                assets.push({
                  contractAddress: offerAndConsideration.token.toLowerCase(),
                  tokenId: offerAndConsideration.identifierOrCriteria,
                  amount: offerAndConsideration.startAmount,
                });
                nftContractAddress.push(
                  offerAndConsideration.token.toLowerCase(),
                );
              } catch (e) {
                rethrowInfrastructure(e);
                throw new HttpException(
                  'offer or consideration Asset not found',
                  400,
                );
              }
            } else if (
              offerAndConsideration.itemType === 4 ||
              offerAndConsideration.itemType === 5
            ) {
              // erc721/erc1155 collection/specify offer
              try {
                assets.push({
                  contractAddress: offerAndConsideration.token.toLowerCase(),
                  tokenId: offerAndConsideration.identifierOrCriteria,
                  amount: offerAndConsideration.startAmount,
                });
                isCollectionOffer = true;
                nftContractAddress.push(
                  offerAndConsideration.token.toLowerCase(),
                );
              } catch (e) {
                throw new HttpException(
                  'offer or consideration Asset not found',
                  400,
                );
              }
            }
            const newSeaportOrderAsset = {
              seaportOrderId: dbOrder.id,
              side: offerAndConsideration.side,
              itemIndex: offerAndConsideration.itemIndex,
              itemType: offerAndConsideration.itemType,
              assetId: asset ? asset.id : null,
              currencyId: currency ? currency.id : null,
              // U13: addresses are stored in their canonical lower-case form
              token: `${offerAndConsideration.token}`.toLowerCase(),
              identifierOrCriteria: offerAndConsideration.identifierOrCriteria,
              startAmount: offerAndConsideration.startAmount,
              endAmount: offerAndConsideration.endAmount,
              availableAmount: offerAndConsideration.startAmount,
              recipient:
                offerAndConsideration.recipient === undefined ||
                offerAndConsideration.recipient === null
                  ? offerAndConsideration.recipient
                  : `${offerAndConsideration.recipient}`.toLowerCase(),
            };
            return newSeaportOrderAsset;
          },
        );

        // add seaport_order_asset
        await this.seaportOrderAssetRepository.bulkCreate(seaportOrderAsset, {
          transaction: t,
        });

        // add seaport_order_history
        const seaportOrderHistory = [];
        let eventCategory: AssetEventCategory;
        if (order.category === Category.OFFER) {
          eventCategory = AssetEventCategory.OFFER;
          if (offerType === OfferType.COLLECTION) {
            eventCategory = AssetEventCategory.COLLECTION_OFFER;
          }
        } else {
          eventCategory = AssetEventCategory.LIST;
        }
        const orderSymbolPrice = +(await price);
        const symbolPriceCache = await this.currencyService.getSymbolPrice(
          mainCurrency.symbol.replace(/^W/i, '') + 'USD',
        );
        const symbolUsdPrice = symbolPriceCache ? +symbolPriceCache.price : 0;

        assets.map((asset) => {
          seaportOrderHistory.push({
            contractAddress: asset.contractAddress,
            tokenId: asset.tokenId,
            chainId: +order.chainId,
            amount: asset.amount,
            category: eventCategory,
            startTime: new Date(order.startTime * 1000),
            endTime: new Date(order.endTime * 1000),
            price: orderSymbolPrice,
            currencySymbol: mainCurrency.symbol,
            usdPrice: orderSymbolPrice * symbolUsdPrice,
            fromAddress: order.offerer.toLowerCase(),
            hash: order.hash,
          });
        });

        // Review 8 Z6: an order stored not offerable (`unfunded`: the maker
        // has not approved / can not pay) is not an activity: no LIST /
        // OFFER row in the feed (as found 50 unfunded offers of a throwaway
        // wallet wrote 50 OFFER rows)
        if (state !== OrderState.UNFUNDED) {
          await this.seaportOrderHistoryRepository.bulkCreate(
            seaportOrderHistory,
            {
              transaction: t,
            },
          );
        }

        // review 7 Y3: the state derived from the creation-time read, in the
        // insert's transaction (T1 then T9 in one commit: nobody sees the
        // order `active` while the chain says the maker can not deliver)
        if (state === OrderState.UNFUNDED) {
          await this.orderStateService.transition([dbOrder.id], OrderState.UNFUNDED, { transaction: t });
        }

        assetIds = seaportOrderAsset
          .map((e) => e.assetId)
          .filter((e) => e != null);

        return dbOrder;
    })();
    return { order, id: seaportOrder.id, assetIds };
  }

  /** What follows a committed order: revalidation and derived state. */
  private async afterOrderStored(
    order: CreateOrderDTO,
    orderId: string,
    assetIds: string[],
  ) {
    const seaportOrder = { id: orderId };
    // R11 / review 7 Y3: the order was stored with the state the creation-
    // time chain read gives (active, or unfunded: decision 9) - derived
    // before the insert, so there is no re-derivation here whose failure
    // could leave an unpayable order `active`.
    // The order is committed: recompute what is derived from the set of
    // active orders (asset best listing / offer, collection floor and best
    // offer caches, best collection offer).
    await this.orderStateService.refreshDerived([seaportOrder.id]);

    if (order.category === Category.LISTING && assetIds?.length > 0) {
      await this.assetExtraRepository.update(
        { lastCreatedListingAt: new Date() },
        { where: { assetId: assetIds } },
      );
    }

    inBackground(this.logger, 'updateCollectionTotalByAssets', this.collectionDao.updateCollectionTotalByAssets(assetIds, order.category));

    const reloadedOrder = await this.seaportOrderRepository.findOne({
      where: { id: seaportOrder.id },
      include: [
        {
          model: SeaportOrderAsset,
          as: 'SeaportOrderAssets',
          include: [
            { model: Currency, include: [{ model: Blockchain }] },
            { model: Asset, include: [{ model: Contract }] },
          ],
        },
      ],
    });

    return await this.parseOrderResponse(reloadedOrder);
  }

  /**
   * An order can only be stored for NFTs that have a row in the DB. The NFT
   * poller may not have reached a token yet (fresh install, range sync still
   * running), so tokens that are missing are read from chain on demand.
   */
  async syncMissingOrderAssets(order: CreateOrderDTO) {
    const nftItems = [...order.offer, ...order.consideration].filter(
      (item) => item.itemType === 2 || item.itemType === 3,
    );
    for (const item of nftItems) {
      try {
        const asset = await this.assetRepository.findOne({
          attributes: ['id'],
          where: {
            token_id: item.identifierOrCriteria,
            chain_id: order.chainId,
          },
          include: {
            attributes: ['id'],
            model: Contract,
            where: {
              address: Buffer.from(item.token.toLowerCase()),
            },
          },
        });
        if (!asset) {
          await this.assetDao.syncAssetOnChain({
            contractAddress: item.token.toLowerCase(),
            tokenId: item.identifierOrCriteria,
            chainId: order.chainId,
          });
        }
      } catch (err) {
        // createOrder answers "Asset not found" when it is still missing
        this.logger.warn(
          `syncMissingOrderAssets ${order.chainId}/${item.token}/${item.identifierOrCriteria} ${err?.message}`,
        );
      }
    }
  }

  async parseOrderResponse(orderAsset: SeaportOrder): Promise<OrderResponse> {
    // review 7 Y2 (W3 H2): an order is served for filling only in the item
    // order its maker signed; one with an item without item_index (not, or
    // not yet, repaired: core/order-shape/signed-order-repair.ts) carries no
    // Seaport parameters (the client's getOrderShape refuses it) and is not
    // fillable. Not a 409: a list answer would fail a whole page for one
    // closed legacy row kept for its history.
    const items = fulfilmentItems(orderAsset.SeaportOrderAssets);
    const seaportOrder = items
      ? {
          parameters: {
            offerer: orderAsset.offerer,
            offer: items.offer,
            consideration: items.consideration,
            zone: orderAsset.zone,
            zoneHash: orderAsset.zoneHash,
            salt: orderAsset.salt,
            conduitKey: orderAsset.conduitKey,
            totalOriginalConsiderationItems: orderAsset.totalOriginalConsiderationItems,
            counter: orderAsset.counter,
            orderType: orderAsset.orderType,
            startTime: orderAsset.startTime,
            endTime: orderAsset.endTime,
          },
          signature: orderAsset.signature,
        }
      : null;
    // native currency and ERC20
    const currencies: OrderCurrency[] = orderAsset.SeaportOrderAssets.filter(
      (asset) => asset.itemType === 0 || asset.itemType === 1,
    ).map((asset) => {
      return {
        startAmount: new BigNumber(asset.startAmount)
          .shiftedBy(-asset.Currency.decimals)
          .toString(),
        endAmount: new BigNumber(asset.startAmount)
          .shiftedBy(-asset.Currency.decimals)
          .toString(),
        address: asset.Currency.address,
        name: asset.Currency.name,
        symbol: asset.Currency.symbol,
        decimals: asset.Currency.decimals,
        isNative: asset.Currency.isNative,
        isWrapped: asset.Currency.isWrapped,
        chainId: asset.Currency.Blockchain.chainId,
      };
    });
    // ERC721 and ERC1155
    const assetIds = orderAsset.SeaportOrderAssets.filter(
      (asset) => asset.itemType >= 2,
    ).map((asset) => asset.assetId);

    const assets = [];
    this.logger.debug(`parseOrderResponse: assetIds = ${JSON.stringify(assetIds)}`);
    for (const assetId of assetIds) {
      if (assetId) {
        try {
          // Check if already included
          const includedAsset = orderAsset.SeaportOrderAssets.find(soa => soa.assetId === assetId)?.Asset;
          if (includedAsset) {
            this.logger.debug(`parseOrderResponse: asset ${assetId} found in includes`);
            assets.push(includedAsset);
          } else {
            this.logger.debug(`parseOrderResponse: fetching asset ${assetId} via findById`);
            const asset = await this.assetService.findById(assetId);
            assets.push(asset);
          }
        } catch (error) {
          this.logger.error(`parseOrderResponse: error fetching asset ${assetId}: ${error.message}`);
          // collection offer will not have asset
        }
      }
    }
    this.logger.debug(`parseOrderResponse: assets count = ${assets.length}`);

    const formattedAssets = assets.map((asset) => {
      return this.assetService.parseAsset(asset);
    });

    const collections = [];
    for (const asset of orderAsset.SeaportOrderAssets) {
      if (asset.itemType >= 2) {
        try {
          const collection =
            await this.collectionService.getCollectionSimpleByAddressAndChainId(
              asset.token.toLowerCase(),
              orderAsset.chainId.toString() as ChainId,
            );

          collections.push(collection);
        } catch (error) {
          // if collection been ban or delete, will not have collection
        }
      }
    }

    const account = await this.accountService.getSimpleAccountByQuery({
      walletAddress: orderAsset.offerer,
    });

    const order = {
      id: orderAsset.id,
      category: orderAsset.category,
      offerType: orderAsset.offerType,
      hash: orderAsset.hash,
      orderType: orderAsset.orderType,
      chainId: orderAsset.chainId,
      offerer: orderAsset.offerer,
      startTime: orderAsset.startTime,
      endTime: orderAsset.endTime,
      price: orderAsset.price,
      perPrice: orderAsset.perPrice,
      priceSymbol: currencies?.[0]?.symbol || 'ETH',
      isFillable: items ? orderAsset.isFillable : false,
      isCancelled: orderAsset.isCancelled,
      isExpired: orderAsset.isExpired,
      isValidated: orderAsset.isValidated,
      assets: formattedAssets,
      collections,
      currencies,
      seaportOrder,
      exchangeAddress: orderAsset.exchangeAddress,
      account,
      platformType: orderAsset.platformType,
      createdAt: orderAsset.createdAt,
      updatedAt: orderAsset.updatedAt,
    };
    return order;
  }

  @Cacheable({
    seconds: 10,
  })
  async isAccountEqualOfferer(
    accountId: string,
    offerer: string,
  ): Promise<boolean> {
    const account = await this.accountRepository.findOne({
      attributes: ['id'],
      where: { id: accountId },
      include: {
        attributes: ['address'],
        model: Wallet,
        required: false,
      },
    });

    let isEqual = false;
    account.wallets.map((wallet) => {
      if (wallet.address.toLowerCase() === offerer.toLowerCase()) {
        isEqual = true;
      }
    });

    return isEqual;
  }

  public getSeaportOrderStructureByCreateOrderDTO(
    createOrderDTO: CreateOrderDTO,
  ) {
    return {
      parameters: {
        offerer: createOrderDTO.offerer,
        zone: createOrderDTO.zone,
        zoneHash: createOrderDTO.zoneHash,
        startTime: createOrderDTO.startTime,
        endTime: createOrderDTO.endTime,
        orderType: createOrderDTO.orderType,
        offer: createOrderDTO.offer,
        consideration: createOrderDTO.consideration,
        totalOriginalConsiderationItems:
          createOrderDTO.totalOriginalConsiderationItems,
        salt: createOrderDTO.salt,
        conduitKey: createOrderDTO.conduitKey,
        counter: createOrderDTO.counter,
      },
      signature: createOrderDTO.signature,
    };
  }

  // Review 4: the deprecated, unused `validateOrdersSignatures` was removed —
  // it called Seaport `validate` without `from` (the zero-address bypass R14
  // closes in isValidateSeaportOrdersSignature) and logged raw viem errors.
  public async isValidateSeaportOrdersSignature(
    chainId: number,
    exchangeAddress: string,
    seaportOrders: {
      parameters: {
        offerer: string;
        zone: string;
        zoneHash: string;
        startTime: number;
        endTime: number;
        orderType: number;
        offer: OfferDTO[];
        consideration: ConsiderationDTO[];
        totalOriginalConsiderationItems: number;
        salt: string;
        conduitKey: string;
        counter: string;
      };
      signature: string;
    }[],
  ): Promise<boolean> {
    // 1. Try Local Validation (EOA)
    try {
      const domainData = {
        name: 'Seaport',
        // must be the version of the configured contract (the client signs
        // with it), otherwise no signature ever verifies locally
        version: ActiveChainConfig.contracts.seaportVersion,
        chainId,
        verifyingContract: exchangeAddress,
      };

      let allValidLocally = true;
      for (const order of seaportOrders) {
        const seaportOrder = {
          offerer: order.parameters.offerer,
          zone: order.parameters.zone,
          offer: order.parameters.offer,
          consideration: order.parameters.consideration,
          orderType: order.parameters.orderType,
          startTime: order.parameters.startTime,
          endTime: order.parameters.endTime,
          zoneHash: order.parameters.zoneHash,
          salt: order.parameters.salt,
          conduitKey: order.parameters.conduitKey,
          counter: order.parameters.counter,
          totalOriginalConsiderationItems:
            order.parameters.totalOriginalConsiderationItems,
        };

        try {
          // Only the forms Seaport itself accepts for an EOA: 65 bytes with
          // v = 27 / 28, or a 64-byte compact signature. ethers would also
          // take v = 0 / 1, which Seaport rejects when the order is filled.
          if (!isSeaportEoaSignature(order.signature)) {
            allValidLocally = false;
            break;
          }
          const signer = ethers.utils.verifyTypedData(
            domainData,
            EIP_712_ORDER_TYPE,
            seaportOrder,
            order.signature,
          );
          if (signer.toLowerCase() !== order.parameters.offerer.toLowerCase()) {
            allValidLocally = false;
            break;
          }
        } catch (e) {
          // verifyTypedData failed (e.g. smart contract signature or bulk signature)
          allValidLocally = false;
          break;
        }
      }

      if (allValidLocally) {
        return true;
      }
    } catch (e) {
      this.logger.warn(`Local validation failed: ${e.message}`);
      // Fallback to RPC
    }

    // 2. Fallback to RPC Validation (Smart Account / Bulk Order)
    // review 8, A1: the one RPC factory (core/clients/rpc-clients.ts)
    const client = this.rpcHandlerService.createViemPublicClient(chainId);

    try {
      // ABI 編碼 Seaport `validate` 方法 (Batch)
      const encodedData = encodeFunctionData({
        abi: Seaport_ABI,
        functionName: 'validate',
        args: [seaportOrders], // **批次驗證**
      });

      // Seaport validate returns true if valid, or reverts if invalid.
      // `validate` skips the signature check when the caller IS the offerer,
      // and an eth_call without `from` comes from the zero address (R14). The
      // shape check refuses a zero offerer; calling from Seaport's own address,
      // which never signs an order, closes the bypass for any offerer.
      if (
        seaportOrders.some(
          (order) =>
            `${order.parameters.offerer}`.toLowerCase() ===
            exchangeAddress.toLowerCase(),
        )
      ) {
        return false;
      }
      await client.call({
        account: exchangeAddress as `0x${string}`,
        to: exchangeAddress as `0x${string}`,
        data: encodedData,
      });

      return true;
    } catch (error) {
      // U20: a viem error carries the RPC URL (which may hold an API key) and
      // the request body; log through the Nest logger, URLs cut. A revert
      // refuses the order. Review 8 A2: an RPC endpoint that failed (node /
      // network, classified at the RPC boundary) is not "invalid signature":
      // it propagates (503, the client retries); as found it was a 400.
      if (isRpcUnreachable(error)) {
        throw new InfrastructureUnavailableError('eth_call Seaport validate', error);
      }
      this.logger.warn(
        `Seaport order validation failed: ${redactUrls(`${(error as Error)?.message ?? error}`)}`,
      );
      return false;
    }
  }

  /**
   * @async
   * @function calculateSeaportOrderPrice
   * @param {CreateOrderDTO} seaportOrder
   * @returns {Promise<string>} price
   * @example consideration currency += 8,700,000,000,000,000,000(ETH) well return '8.7'
   */
  async calculateSeaportOrderPrice(order: CreateOrderDTO) {
    let amount = new BigNumber(0);
    let decimals = -1;
    if (order.offer.length === 1) {
      let offerOrConsiderations: OfferDTO[] | ConsiderationDTO[];
      if (order.offer[0].itemType === 0 || order.offer[0].itemType === 1) {
        // if it's a buy order (offer currency)
        offerOrConsiderations = order.offer;
      } else {
        // if it's a listing order (offer asset)
        offerOrConsiderations = order.consideration;
      }
      await Promise.map(offerOrConsiderations, async (offerOrConsideration) => {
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
                  where: { chain_id: order.chainId },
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
    } else {
      // if it's a bundle order
      // use first currency as the base currency of price
      let currencyAddress = '';
      await Promise.map(order.consideration, async (c) => {
        if (c.itemType === 0 || c.itemType === 1) {
          if (currencyAddress === '') {
            currencyAddress = c.token;
          }
          if (currencyAddress != c.token) {
            // skip if currency is different
            return false;
          }
          amount = amount.plus(c.startAmount);
          if (decimals === -1) {
            try {
              const currency = await this.currencyRepository.findOne({
                where: {
                  address: c.token.toLowerCase(),
                },
                include: {
                  model: Blockchain,
                  where: { chain_id: order.chainId },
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
  }

  /**
   * @async
   * @function getOrderHash
   * @param {CreateOrderDTO} seaportOrder
   * @returns {Promise<string>} orderHash
   * @description Get order hash from exchange seaport contract
   */
  @RpcCall({
    chainIdFn: (args) => args[0].chainId,
  })
  async getOrderHash(order: CreateOrderDTO): Promise<string> {
    const seaportOrder = {
      offerer: order.offerer,
      offer: order.offer,
      consideration: order.consideration,
      startTime: order.startTime,
      endTime: order.endTime,
      orderType: order.orderType,
      zone: order.zone,
      zoneHash: order.zoneHash,
      salt: order.salt,
      conduitKey: order.conduitKey,
      totalOriginalConsiderationItems: order.totalOriginalConsiderationItems,
      counter: order.counter,
    };
    const provider = this.rpcHandlerService.createStaticJsonRpcProvider(
      Number(order.chainId),
    );
    const seaportContract = new ethers.Contract(
      order.exchangeAddress,
      Seaport_ABI,
      provider,
    );
    const orderHash: string = await seaportContract.getOrderHash(seaportOrder);
    return orderHash;
  }

  // TODO: no support bulk order, so delete this function
  /**
   * @param {CreateOrderDTO} seaportOrder
   * @returns {Promise<boolean>}
   * @description Get the order signer is offerer or not
   * @notice
   */
  async isOrderSignerEqualOfferer(
    order: CreateOrderDTO,
    allOrders?: any,
  ): Promise<boolean> {
    const signature = order.signature;

    const verifyingContract = order.exchangeAddress;
    const chainId = order.chainId;
    const domainData = {
      name: 'Seaport',
      version: ActiveChainConfig.contracts.seaportVersion,
      verifyingContract,
      chainId,
    };
    const seaportOrder = allOrders ?? {
      offerer: order.offerer,
      zone: order.zone,
      offer: order.offer,
      consideration: order.consideration,
      orderType: order.orderType,
      startTime: order.startTime,
      endTime: order.endTime,
      zoneHash: order.zoneHash,
      salt: order.salt,
      conduitKey: order.conduitKey,
      counter: order.counter,
      totalOriginalConsiderationItems: order.totalOriginalConsiderationItems,
    };

    try {
      const signer = ethers.utils.verifyTypedData(
        domainData,
        allOrders ? EIP_712_BULK_ORDER_TYPE : EIP_712_ORDER_TYPE,
        seaportOrder,
        signature,
      );

      return signer.toLowerCase() === order.offerer.toLowerCase();
    } catch (e) {
      try {
        return await this.getSAIsValidSignatureByRpc(
          order.chainId,
          order.offerer,
          domainData,
          seaportOrder,
          signature,
        );
      } catch (e) {
        // review 8 A2: an RPC endpoint that can not be reached is not "wrong
        // signature" (503, the client retries)
        if (isRpcUnreachable(e)) {
          throw new InfrastructureUnavailableError('eth_call isValidSignature', e);
        }
        this.logger.error(e);
        throw new HttpException('isOrderSignerEqualOfferer wrong', 400);
      }
    }
  }

  async verifySignature(
    message: string,
    signature: string,
    address: string,
    chainId: number,
  ): Promise<boolean> {
    // 用 viem 驗證 message 跟 signature 是不是 wallet 簽的
    const client = this.rpcHandlerService.createViemPublicClient(chainId);

    const valid = await client.verifyMessage({
      address: address as any,
      message: message,
      signature: signature as any,
    });

    return valid;
  }

  @RpcCall()
  async getSAIsValidSignatureByRpc(
    chainId: ChainId,
    offerer: string,
    domainData: any,
    order: any,
    signature: string,
  ): Promise<boolean> {
    const provider = this.rpcHandlerService.createStaticJsonRpcProvider(
      Number(chainId),
    );
    const smartAccountContract: ethers.Contract = new ethers.Contract(
      offerer,
      ERC1271ABI,
      provider,
    );

    const isValidSignature =
      (await smartAccountContract.isValidSignature(
        ethers.utils._TypedDataEncoder.hash(
          domainData,
          EIP_712_ORDER_TYPE,
          order,
        ),
        signature,
      )) === ERC1271_MATCH_VALUE;

    return isValidSignature;
  }

  /**
   * @async
   * @function getSeaportOrder
   * @param {GetOrderDTO} seaportOrder
   * @returns {Promise<string>}
   */
  async getOrder(options: GetOrderDTO) {
    this.logger.debug(options);
    const orderWhereCondition = {};
    // U4 (review 4): "fillable" is THE offerable definition
    // (core/dao/offerable-order.ts: active, not past its end time, not
    // shape-failing). Default and `isFillable=true`: offerable orders only;
    // `isFillable=false`: the others; `isFulfilled`: filled orders.
    let offerable: boolean | undefined = true;
    if (options.hash) {
      orderWhereCondition['hash'] = Buffer.from(options.hash);
    }
    if (options.hashes) {
      orderWhereCondition['hash'] = options.hashes.map((h) => Buffer.from(h));
    }
    if (options.chainId) {
      orderWhereCondition['chainId'] = options.chainId;
    }
    if (options.offerer) {
      orderWhereCondition['offerer'] = Buffer.from(
        options.offerer.toLowerCase(),
      );
    }
    if (options.offererUsername) {
      const account = await this.accountRepository.findOne({
        attributes: ['id'],
        where: { username: options.offererUsername },
        include: {
          attributes: ['address'],
          model: Wallet,
          required: false,
        },
      });
      // an unknown username has no orders (it used to be a 500: null account)
      if (!account || !account.wallets?.length) {
        return { orders: [], count: 0 };
      }
      orderWhereCondition['offerer'] = account.wallets.map((wallet) =>
        Buffer.from(wallet.address.toLowerCase()),
      );
    }
    if (options.orderType) {
      orderWhereCondition['orderType'] = options.orderType;
    }
    if (options.exchangeAddress) {
      orderWhereCondition['exchangeAddress'] = Buffer.from(
        options.exchangeAddress.toLowerCase(),
      );
    }
    if (options.category) {
      orderWhereCondition['category'] = options.category;
    }
    if (options.category == Category.OFFER && options.offerType) {
      orderWhereCondition['offerType'] = options.offerType;
    }

    // time filter
    if (options.startTimeGt) {
      orderWhereCondition['startTime'] = {
        [Op.gt]: options.startTimeGt,
      };
    }
    if (options.startTimeLt) {
      orderWhereCondition['startTime'] = {
        [Op.lt]: options.startTimeLt,
      };
    }
    if (options.endTimeGt) {
      orderWhereCondition['endTime'] = {
        [Op.gt]: options.endTimeGt,
      };
    }
    if (options.endTimeLt) {
      orderWhereCondition['endTime'] = {
        [Op.lt]: options.endTimeLt,
      };
    }

    // price filter
    if (options.priceGt) {
      orderWhereCondition['per_price'] = { [Op.gt]: options.priceGt };
    }
    if (options.priceGte) {
      orderWhereCondition['per_price'] = { [Op.gte]: options.priceGte };
    }
    if (options.priceLt) {
      orderWhereCondition['per_price'] = { [Op.lt]: options.priceLt };
    }
    if (options.priceLte) {
      orderWhereCondition['per_price'] = { [Op.lte]: options.priceLte };
    }
    if (options.priceBetween) {
      const [low, high] = options.priceBetween.split(',');
      orderWhereCondition['per_price'] = {
        [Op.between]: [low, high],
      };
    }
    if (options.priceNotBetween) {
      const [low, high] = options.priceNotBetween.split(',');
      orderWhereCondition['per_price'] = {
        [Op.notBetween]: [low, high],
      };
    }

    // booleans since the DTO parses them (a query 'false' used to be a
    // truthy string): an explicit false is a filter too
    if (options.isFillable !== undefined) {
      offerable = options.isFillable;
    }
    if (options.isCancelled !== undefined) {
      orderWhereCondition['isCancelled'] = options.isCancelled;
    }
    if (options.isExpired !== undefined) {
      orderWhereCondition['isExpired'] = options.isExpired;
    }
    if (options.isFulfilled) {
      orderWhereCondition['status'] = OrderState.FILLED;
      offerable = undefined;
    }

    // contract (and tokenId) filter, and currency filter. B4 (review 3): a
    // sub-select the database evaluates with the page, instead of loading the
    // id of every order the collection ever had into memory (and into an
    // IN (...) list) on each public request. Values are bound
    // (`filterReplacements`, passed to every query below); the columns are
    // bytea holding the text.
    const idFilters = [];
    const filterReplacements: Record<string, unknown> = {};
    if (options.contractAddress) {
      // U13: both stored forms of the address (core/dao/token-match.ts)
      Object.assign(
        filterReplacements,
        tokenMatchReplacements(options.contractAddress),
      );
      const ids = options.tokenId
        ? [options.tokenId]
        : options.category === Category.OFFER && options.tokenIds
          ? options.tokenIds
          : [];
      // a single-token item without a token id never matched (the column is
      // NOT NULL): kept as it was
      let sameTokenSql = 'false';
      if (ids.length > 0) {
        filterReplacements.filterTokenIds = ids.map((id) => `${id}`);
        sameTokenSql = `soa.identifier_or_criteria IN (
          SELECT convert_to(id, 'utf8') FROM unnest(ARRAY[:filterTokenIds]::text[]) AS id)`;
      }
      const tokenSql = SOA_TOKEN_MATCH_SQL;
      let conditionSql: string;
      if (options.category === Category.OFFER) {
        // offers include collection offers
        conditionSql = `(${tokenSql} AND soa.item_type BETWEEN 2 AND 3 AND ${sameTokenSql})
              OR (soa.item_type BETWEEN 4 AND 5 AND ${tokenSql})`;
      } else {
        conditionSql = `${tokenSql} AND soa.item_type BETWEEN 2 AND 5 AND ${sameTokenSql}`;
      }
      idFilters.push({
        [Op.in]: literal(
          `(SELECT soa.seaport_order_id FROM seaport_order_asset soa WHERE ${conditionSql})`,
        ),
      });
    }
    if (options.currencySymbol) {
      filterReplacements.filterSymbol = `${options.currencySymbol}`;
      idFilters.push({
        [Op.in]: literal(
          `(SELECT soa.seaport_order_id FROM seaport_order_asset soa
              JOIN currency c ON c.id = soa.currency_id
             WHERE c.symbol = :filterSymbol)`,
        ),
      });
    }
    if (idFilters.length > 0) {
      orderWhereCondition['id'] = { [Op.and]: idFilters };
    }

    // The offers shown for one token (asset page): ask the chain whether the
    // best of them can still be paid before presenting them as acceptable.
    // A bidder spending the offered currency produces no event we index.
    if (
      options.category === Category.OFFER &&
      options.contractAddress &&
      options.tokenId &&
      offerable === true
    ) {
      // unfunded ones too: the bidder may have the money again
      const candidateWhere = orderWhereCondition;
      const candidates = await this.seaportOrderRepository.findAll({
        replacements: filterReplacements,
        attributes: ['id'],
        where: {
          ...candidateWhere,
          status: [OrderState.ACTIVE, OrderState.UNFUNDED],
        },
        order: orderSortOf(options.sortBy, options.category),
        limit: Math.min(options.limit || 10, 10),
        offset: (options.page - 1) * options.limit,
      });
      await Promise.map(
        candidates,
        (candidate) =>
          this.orderStateService
            .revalidateThrottled(candidate.id)
            .catch((err) =>
              this.logger.warn(
                `getOrder: offer ${candidate.id} not re-checked: ${err.message}`,
              ),
            ),
        { concurrency: 5 },
      );
    }

    const where =
      offerable === true
        ? offerableWhere(orderWhereCondition)
        : offerable === false
          ? { ...orderWhereCondition, [Op.and]: [literal(`NOT ${OFFERABLE_MODEL_SQL}`)] }
          : orderWhereCondition;

    // query order by condition
    const seaportOrders = await this.seaportOrderRepository.findAll({
      replacements: filterReplacements,
      where,
      include: [
        {
          model: SeaportOrderAsset,
          include: [{ model: Currency, include: [{ model: Blockchain }] }],
        },
      ],
      order: orderSortOf(options.sortBy, options.category),
      limit: options.limit,
      offset: (options.page - 1) * options.limit,
    });

    // `replacements` reaches the query (Sequelize passes the options on);
    // CountOptions does not declare it
    const count = await this.seaportOrderRepository.count({
      replacements: filterReplacements,
      where,
    } as Omit<CountOptions, 'group'>);

    // tidy up the result
    const orders = await Promise.map(
      seaportOrders,
      async (orderAsset) => {
        return this.parseOrderResponse(orderAsset);
      },
      { concurrency: 10 },
    );

    return { orders, count };
  }

  getCollectionBestOffer(contractAddress: string, chainId: string) {
    return this.orderDao.getCollectionBestOffer(contractAddress, chainId);
  }

  async getCollectionTotalOffer(contractAddress: string, chainId: string) {
    return await this.seaportOrderRepository.count({
      where: {
        chainId,
        category: Category.OFFER,
      },
      include: [
        {
          attributes: ['token'],
          model: SeaportOrderAsset,
          where: {
            // U13: both stored forms (core/dao/token-match.ts)
            token: tokenForms(contractAddress),
          },
        },
      ],
    });
  }

  async getCollectionTotalListing(contractAddress: string, chainId: string) {
    return await this.seaportOrderRepository.count({
      where: {
        chainId,
        category: Category.LISTING,
      },
      include: [
        {
          attributes: ['token'],
          model: SeaportOrderAsset,
          where: {
            // U13: both stored forms (core/dao/token-match.ts)
            token: tokenForms(contractAddress),
          },
        },
      ],
    });
  }

  async getCollectionCurrentOffer(contractAddress: string, chainId: string) {
    return await this.seaportOrderRepository.count({
      // U4: offerable orders (core/dao/offerable-order.ts); one count per
      // order, not per joined item row
      where: offerableWhere({
        chainId,
        category: Category.OFFER,
      }),
      distinct: true,
      col: 'id',
      include: [
        {
          attributes: ['token'],
          model: SeaportOrderAsset,
          where: {
            // U13: both stored forms (core/dao/token-match.ts)
            token: tokenForms(contractAddress),
          },
        },
      ],
    });
  }

  async getCollectionCurrentListing(contractAddress: string, chainId: string) {
    return await this.seaportOrderRepository.count({
      // U4: offerable orders (core/dao/offerable-order.ts); one count per
      // order, not per joined item row
      where: offerableWhere({
        chainId,
        category: Category.LISTING,
      }),
      distinct: true,
      col: 'id',
      include: [
        {
          attributes: ['token'],
          model: SeaportOrderAsset,
          where: {
            // U13: both stored forms (core/dao/token-match.ts)
            token: tokenForms(contractAddress),
          },
        },
      ],
    });
  }

  async getCollectionTotalVolume(collectionId) {
    void collectionId;
    return 0;
  }

  // 跟上面的 getCollectionOrderStatistic 一樣，這個理論上在大量訂單的 collection 會有比較好的效能，
  // 但是在小量訂單的 collection 會比較慢，目前沒必要用
  // async getCollectionOrderStatus(contractAddress: string, chainId: string) {
  //   const collection = await this.collectionRepository.findOne({
  //     attributes: ['id', 'slug'],
  //     where: {
  //       contractAddress: contractAddress,
  //       chainId: chainId,
  //     },
  //   });
  //
  //   if (!collection) {
  //     return {
  //       floorPrice: 0,
  //       bestOffer: 0,
  //       currentOffer: 0,
  //       currentListing: 0,
  //       totalOffer: 0,
  //       totalListing: 0,
  //       totalVolume: 0,
  //     };
  //   }
  //
  //   const [
  //     bestListing,
  //     bestOffer,
  //     // totalOffer,
  //     // totalListing,
  //     // currentOffer,
  //     // currentListing,
  //     totalVolume,
  //   ] = await Promise.all([
  //     this.getCollectionBestListingFromCache(contractAddress, chainId),
  //     this.getCollectionBestOfferFromCache(contractAddress, chainId),
  //     // this.getCollectionTotalOffer(contractAddress, chainId),
  //     // this.getCollectionTotalListing(contractAddress, chainId),
  //     // this.getCollectionCurrentOffer(contractAddress, chainId),
  //     // this.getCollectionCurrentListing(contractAddress, chainId),
  //     this.getCollectionTotalVolume(collection.id),
  //   ]);
  //
  //   return {
  //     floorPrice: bestListing?.perPrice || 0,
  //     bestOffer: bestOffer?.perPrice || 0,
  //     // currentOffer: currentOffer,
  //     // currentListing: currentListing,
  //     // totalOffer: totalOffer,
  //     // totalListing: totalListing,
  //     totalVolume,
  //   };
  // }

  getCollectionBestListingFromCache(
    contractAddress: string,
    chainId: string,
  ): Promise<CacheBestListing> {
    return this.orderDao.getCollectionBestListingCached(contractAddress, chainId);
  }

  /**
   * Recomputes the collection's floor listing now (`PUT orders/best-listing`).
   */
  async updateCollectionBestListingToCache(
    contractAddress: string,
    chainId: string,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    options?: { newListing?: SeaportOrder; force?: boolean },
  ): Promise<CacheBestListing> {
    // Public route (R21): a valid address on the configured chain, and at
    // most one recomputation per collection per BEST_LISTING_FORCE_SECONDS;
    // a caller inside that window gets the cached floor.
    if (!ethers.utils.isAddress(`${contractAddress}`) || +chainId !== ActiveChainConfig.id) {
      throw new HttpException('contractAddress and chainId of this marketplace are required', 400);
    }
    const force = await this.cacheService.setIfAbsent(
      `collection:best-listing:force:${contractAddress.toLowerCase()}`,
      BEST_LISTING_FORCE_SECONDS,
    );
    return this.orderDao.getCollectionBestListingCached(
      contractAddress,
      `${ActiveChainConfig.id}`,
      force,
    );
  }

  getCollectionBestOfferFromCache(
    contractAddress: string,
    chainId: string,
  ): Promise<CacheBestListing> {
    return this.orderDao.getCollectionBestOfferCached(contractAddress, chainId);
  }

  /**
   * Marks every open order whose end time has passed (all of them, in
   * batches); history labels and best orders follow from the transition.
   */
  @logRunDuration(new Logger(OrderService.name))
  async syncExpiredOrders(): Promise<boolean> {
    try {
      const expired = await this.orderStateService.expireDue();
      if (expired > 0) {
        this.logger.log(`syncExpiredOrders: ${expired} orders expired`);
      }
      return true;
    } catch (e) {
      this.logger.error(e);
      return false;
    }
  }

  async getAccountOrderReceived(options: GetAccountOrderReceiveDTO) {
    let wallets = [];
    if (options.userAddress) {
      wallets = options.userAddress;
    } else if (options.username) {
      wallets = (
        await this.accountRepository.findAll({
          attributes: ['id', 'username'],
          where: {
            username: options.username,
          },
          // review 6 X8 / X23 (WG-handoff H2): a quarantined wallet row (a
          // duplicate of another account's address, migration 202612080043)
          // is not this account's (Wallet's default scope, review 9 S2)
          include: {
            attributes: ['address'],
            model: Wallet,
            required: false,
          },
        })
      ).map((account) => account.wallets.map((wallet) => wallet.address))[0];
    }

    // an unknown username has no wallets
    if (!wallets || wallets.length === 0) {
      return { orders: [], count: 0 };
    }

    // B4 (review 3): the holdings of the wallets are a sub-select of the page
    // query (they used to be loaded into memory and sent back as an IN list
    // of every asset the wallets hold, on each public request)
    const receivedReplacements = {
      receivedWallets: wallets.map((wallet: string) => `${wallet}`.toLowerCase()),
      receivedChainId: options.chainId ? Number(options.chainId) : null,
    };
    const heldAssetIdsSql = `(SELECT aa.asset_id FROM asset_as_eth_account aa
        JOIN asset a ON a.id = aa.asset_id
       WHERE lower(aa.owner_address) IN (:receivedWallets)
         AND (CAST(:receivedChainId AS integer) IS NULL OR a.chain_id = :receivedChainId))`;

    const assetExtra = await this.assetExtraRepository.findAndCountAll({
      replacements: receivedReplacements,
      where: {
        assetId: { [Op.in]: literal(heldAssetIdsSql) },
      },
      include: [
        {
          required: true,
          model: SeaportOrder,
          as: 'bestOfferOrder',
          // X23: the stored pointer may name an order closed / quarantined since
          where: offerableWhere({}, 'bestOfferOrder'),
          include: [
            {
              attributes: ['id', 'startAmount', 'availableAmount'],
              model: SeaportOrderAsset,
              where: {
                itemType: { [Op.in]: [2, 3, 4, 5] },
              },
            },
          ],
        },
        {
          required: false,
          model: SeaportOrder,
          as: 'bestListingOrder',
          where: offerableWhere({}, 'bestListingOrder'),
          include: [
            {
              required: false,
              attributes: ['id', 'startAmount', 'availableAmount'],
              model: SeaportOrderAsset,
              where: {
                itemType: { [Op.in]: [2, 3, 4, 5] },
              },
            },
          ],
        },
        {
          model: Asset,
        },
        {
          model: Collection,
        },
        {
          model: Contract,
        },
      ],
      limit: options.limit,
      offset: (options.page - 1) * options.limit,
      // review 8: a total order (pages neither repeat nor skip; was none)
      order: [['assetId', 'ASC']],
    });

    return assetExtra;
  }

  @Cacheable({ seconds: 30 })
  async getOrderHistory(
    options: GetOrderHistoryDTO,
  ): Promise<OrderHistoryListResponse> {
    const category =
      options.category?.map((cat) => `${cat.toLowerCase()}`) || null;
    const toAddress = options.toAddress || null;
    const fromAddress = options.fromAddress || null;
    const userAddress = options.userAddress || null;
    const contractAddress = options.contractAddress || null;
    const tokenId = options.tokenId || null;
    const chainId = options.chainId || null;
    const recentDays =
      new Date(new Date().setDate(new Date().getDate() - options.recentDays)) ||
      null;

    const startTimeGt = options.startTimeGt || null;
    const startTimeLt = options.startTimeLt || null;
    const platformType = options.platformType || null;
    const limit = options.limit || null;
    const offset = (options.page - 1) * options.limit || null;

    const ordersHistory = await this.sequelizeInstance.query(
      `
      SELECT
        seaport_order_history.contract_address AS "contractAddress",
        seaport_order_history.from_address AS "fromAddress",
        seaport_order_history.to_address AS "toAddress",
        seaport_order_history.hash AS "hash",
        seaport_order_history.tx_hash AS "txHash",
        seaport_order_history.id AS "id",
        seaport_order_history.token_id AS "tokenId",
        seaport_order_history.amount AS "amount",
        seaport_order_history.chain_id AS "chainId",
        seaport_order_history.category AS "category",
        seaport_order_history.start_time AS "startTime",
        seaport_order_history.end_time AS "endTime",
        seaport_order_history.price AS "price",
        REGEXP_REPLACE(
            TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM
                (seaport_order_history.price::NUMERIC(78, 17) / NULLIF(${HISTORY_AMOUNT_UINT_SQL}, 0))::TEXT
            )),
            '^$', '0'
          ) AS "perPrice",
        seaport_order_history.currency_symbol AS "currencySymbol",
        seaport_order_history.usd_price AS "usdPrice",
        seaport_order_history.created_at AS "createdAt",
        seaport_order_history.updated_at AS "updatedAt",
        seaport_order_history.deleted_at AS "deletedAt",
        seaport_order_history.order_status AS "orderStatus",
        seaport_order_history.platform_type AS "platformType",
        asset.name AS "assetName",
        asset.image_url AS "assetImageUrl",
        asset.image_preview_url AS "assetImagePreviewUrl",
        collections.id AS "collectionId",
        collections.chain_short_name AS "collectionChainShortName",
        collections.slug AS "collectionSlug",
        collections.name AS "collectionName",
        collections.contract_address AS "collectionContractAddress",
        collections.service_fee AS "collectionServiceFee",
        collections.creator_fee AS "collectionCreatorFee",
        collections.owner_address AS "collectionOwnerAddress",
        collections.logo_image_url AS "collectionLogoImageUrl",
        collections.external_links AS "collectionExternalLinks",
        collections.is_verified AS "collectionIsVerified"
      FROM seaport_order_history
      LEFT JOIN collections
        ON collections.contract_address = encode(seaport_order_history.contract_address, 'escape')
          AND collections.chain_id = seaport_order_history.chain_id
      LEFT JOIN contract
        ON contract.address = seaport_order_history.contract_address
          AND contract.chain_id = seaport_order_history.chain_id
      LEFT JOIN asset
        ON asset.token_id = seaport_order_history.token_id
          AND contract.id = asset.contract_id
          AND seaport_order_history.category != 'collection_offer'
      LEFT JOIN asset_extra
        ON asset.id = asset_extra.asset_id
      -- own-W8-6 (review 4): hidden when the collection OR the asset is
      -- blocked; no collections row / no asset (collection offer) is shown
      WHERE collections.block IS DISTINCT FROM 'Blocked'
        AND asset_extra.block IS DISTINCT FROM 'Blocked'
        ${options.category ? `AND seaport_order_history.category IN (:category)` : ''}
        ${options.toAddress ? 'AND seaport_order_history.to_address = :toAddress' : ''}
        ${options.fromAddress ? 'AND seaport_order_history.from_address = :fromAddress' : ''}
        ${options.userAddress
        ? 'AND (seaport_order_history.to_address = :userAddress OR seaport_order_history.from_address = :userAddress)'
        : ''
      }
        ${options.contractAddress
        ? 'AND seaport_order_history.contract_address = :contractAddress'
        : ''
      }
        ${options.tokenId
        ? `AND seaport_order_history.token_id = :tokenId AND seaport_order_history.category != 'collection_offer'`
        : ''
      }
        ${options.chainId ? 'AND seaport_order_history.chain_id = :chainId' : ''}
        ${options.recentDays
        ? 'AND seaport_order_history.start_time >= :recentDays'
        : ''
      }
        ${options.startTimeGt
        ? 'AND seaport_order_history.start_time > :startTimeGt'
        : ''
      }
        ${options.startTimeLt
        ? 'AND seaport_order_history.start_time < :startTimeLt'
        : ''
      }
        ${options.platformType
        ? 'AND seaport_order_history.platform_type = :platformType'
        : ''
      }
      ORDER BY seaport_order_history.created_at DESC
      LIMIT :limit
      OFFSET :offset
    `,
      {
        replacements: {
          category,
          toAddress,
          fromAddress,
          userAddress,
          contractAddress,
          tokenId,
          chainId,
          recentDays,
          startTimeGt,
          startTimeLt,
          platformType,
          limit,
          offset,
        },
        type: QueryTypes.SELECT,
      },
    );

    // convert buffer to string
    ordersHistory.map((e: any) => {
      e.contractAddress = e.contractAddress?.toString('utf8');
      e.fromAddress = e.fromAddress?.toString('utf8');
      e.toAddress = e.toAddress?.toString('utf8');
      e.hash = e.hash?.toString('utf8');
      e.txHash = e.txHash?.toString('utf8');
    });

    if (!options.contractAddress && !options.userAddress) {
      return { ordersHistory, count: 9999 };
    }

    const serializedRequestKey = serialize(options);
    // enHash
    const requestCountKey = `req:getOrderHistory:${createHash('md5')
      .update(serializedRequestKey)
      .digest('hex')}:count`;
    const cacheRequestCount =
      await this.responseCache?.getCache<number>(requestCountKey);
    // this.logger.debug(`cacheRequestCount ${cacheRequestCount}`);
    if (cacheRequestCount != null) {
      return { ordersHistory, count: cacheRequestCount };
    }

    const countPromise = this.sequelizeInstance.query(
      `
      SELECT count(*)
      FROM seaport_order_history
      LEFT JOIN collections
        ON collections.contract_address = encode(seaport_order_history.contract_address, 'escape')
          AND collections.chain_id = seaport_order_history.chain_id
      LEFT JOIN contract
        ON contract.address = seaport_order_history.contract_address
          AND contract.chain_id = seaport_order_history.chain_id
      LEFT JOIN asset
        ON asset.token_id = seaport_order_history.token_id
          AND contract.id = asset.contract_id
          AND seaport_order_history.category != 'collection_offer'
      LEFT JOIN asset_extra
        ON asset.id = asset_extra.asset_id
      -- own-W8-6 (review 4): hidden when the collection OR the asset is
      -- blocked; no collections row / no asset (collection offer) is shown
      WHERE collections.block IS DISTINCT FROM 'Blocked'
        AND asset_extra.block IS DISTINCT FROM 'Blocked'
        ${options.category ? `AND seaport_order_history.category IN (:category)` : ''}
        ${options.toAddress ? 'AND to_address = :toAddress' : ''}
        ${options.fromAddress ? 'AND from_address = :fromAddress' : ''}
        ${options.userAddress
        ? 'AND (to_address = :userAddress OR from_address = :userAddress)'
        : ''
      }
        ${options.contractAddress
        ? 'AND seaport_order_history.contract_address = :contractAddress'
        : ''
      }
        ${options.tokenId
        ? `AND seaport_order_history.token_id = :tokenId AND seaport_order_history.category != 'collection_offer'`
        : ''
      }
        ${options.chainId ? 'AND seaport_order_history.chain_id = :chainId' : ''
      }
        ${options.recentDays
        ? 'AND seaport_order_history.created_at >= :recentDays'
        : ''
      }
    `,
      {
        replacements: {
          category,
          toAddress,
          fromAddress,
          userAddress,
          contractAddress,
          tokenId,
          chainId,
          recentDays,
        },
        type: QueryTypes.SELECT,
      },
    );
    let count = 0;
    try {
      const countRes = await withTimeout(countPromise, 800);
      count = +(countRes as [{ count: string }])[0].count;
    } catch (e) {
      // review 8 A2: only the deadline gives the approximate answer; a
      // database that could not be asked is a 503
      rethrowInfrastructure(e);
      count = 9999;
      // the count took too long: answer 9999 now, cache the real one for an hour
      inBackground(
        this.logger,
        'order history count',
        countPromise.then((r) =>
          this.responseCache?.setCache<number>(
            requestCountKey,
            +(r as [{ count: string }])[0].count,
            3600,
          ),
        ),
      );
    }

    return { ordersHistory, count };
  }

  /**
   * `GET orders/sync`: re-derives one order's state from the chain. Public,
   * so it can only do what any reader of the chain could conclude: an order
   * in a closed or final state stays there, and the chain is read through
   * the Seaport contract the order was stored for, never one named by the
   * caller.
   */
  async syncOrderByHash(hash: string, chainId: ChainId): Promise<string[]> {
    const dbOrder = await this.seaportOrderRepository.findOne({
      attributes: ['id', 'status'],
      where: { hash, chainId },
    });
    if (!dbOrder) {
      throw new HttpException('Order not found', HttpStatus.NOT_FOUND);
    }
    const state = await this.orderStateService.revalidate(dbOrder.id, strictly(atObserved('GET orders/sync')));
    const message = `[syncOrderByHash] chain: ${chainId}, hash: ${hash} status: ${dbOrder.status}->${state ?? 'unchanged'}`;
    this.logger.log(message);
    return [message];
  }

  async getEventPollerStatus() {
    const chainNames = Object.values(SupportedChains);
    const result = [];
    for (const chainName of chainNames) {
      try {
        const rpcName = ChainMap[chainName].RPC;
        const chainId = ChainMap[chainName].id;
        const seaportAddress = SeaportAddress[chainName];
        const blocktime = chainBlocktime[chainName];
        const chainPerBlockTime = ChainPerBlockTime[chainId];
        const conversionRate = POLLER_CONVERSION_RATE;
        let pollingBatch = PollingBatch[chainName];
        const pollingInterval = PollingInterval[chainName];

        const block = await this.gatewayService.getBlock(+chainId, 'latest');
        const latestBlock = block.number;

        const polledBlock = (
          await this.pollerProgressRepository.findOne({
            attributes: ['lastPolledBlock'],
            where: {
              chainId: chainId,
            },
          })
        ).lastPolledBlock;
        // {
        //   "chainName": "mantle",
        //   "seaportAddress": "0x37507a230Cd7b2180842b46F536410493a923DAB",
        //   "latestBlock": 15912063, //最新區塊高度
        //   "polledBlock": 15912058, //event-poller最後拉取高度
        //   "pollingInterval": 0.8, //event-poller每次拉取間隔（秒）
        //   "pollingBatch": 10, //event-poller每次拉取區塊
        //   "pollingPerBlockTime": 0.08, //event-poller平均每block拉取速度（秒）
        //   "chainPerBlockTime": 0.35, //該區塊平均出塊速度（秒）
        //   "catchupLatestBlockSeconds": 0.13999999999999999 //需要多久能追到最新塊（秒）
        // }
        if (latestBlock - polledBlock > 2000) {
          pollingBatch = +this.configService.get(
            'EVENT_POLLER_MAX_CATCH_BLOCK_NUMBER',
          );
        }
        result.push({
          chainName,
          seaportAddress,
          latestBlock,
          polledBlock,
          pollingInterval: pollingInterval / 1000,
          pollingBatch,
          pollingPerBlockTime: pollingInterval / 1000 / pollingBatch,
          chainPerBlockTime,
          catchupLatestBlockSeconds:
            ((latestBlock - polledBlock) *
              pollingInterval *
              chainPerBlockTime) /
            (1000 * pollingBatch),
        });
      } catch (e) {
        // T2 (review 3): a public route. The error object itself was answered,
        // and an ethers error carries the RPC URL (CHAIN_RPC_URL_* may hold an
        // API key) and the request body; only a fixed flag goes out.
        this.logger.warn(
          `getEventPollerStatus ${chainName}: ${redactUrls(`${e?.message ?? e}`)}`,
        );
        result.push({ chainName, unavailable: true });
      }
    }
    return result;
  }

  async syncSeaportOrderByTxHash(
    chainId: ChainId,
    txHash: string,
    dto: SyncTransactionDto,
  ) {
    if (+chainId !== ActiveChainConfig.id) {
      throw new HttpException(
        `Unsupported chainId ${chainId}, this marketplace runs on ${ActiveChainConfig.id}`,
        400,
      );
    }
    // Anybody can hand any transaction to this route. A log only counts as a
    // Seaport event when the configured Seaport contract emitted it.
    const isConfiguredSeaport = (address: string) =>
      ActiveChainConfig.contracts.seaport.some(
        (seaport) => seaport.toLowerCase() === `${address}`.toLowerCase(),
      );

    if (!/^0x[0-9a-fA-F]{64}$/.test(`${txHash}`)) {
      throw new HttpException('txHash must be a 32-byte hex string', 400);
    }

    // R8: the receipt is read once; a hash the chain does not know (yet) is
    // answered at once instead of being waited for.
    const transaction = await this.gatewayService.getTransactionReceipt(
      +chainId,
      txHash,
      RpcEnd.default,
    );
    if (!transaction || transaction.blockNumber === null || transaction.blockNumber === undefined) {
      throw new HttpException('transaction not found or not mined yet', 404);
    }
    // G15: the pollers stay EVENT_POLLER_CONFIRMATIONS blocks behind the head
    // (decision 11, reorg margin); this route applies nothing they would not
    // apply yet. The client may ask again later; the pollers apply it anyway.
    const required = env.pollerConfirmations();
    if (required > 0) {
      const head = await this.gatewayService.getBlock(+chainId, 'latest', RpcEnd.default);
      const confirmations = Math.max(0, Number(head?.number) - transaction.blockNumber);
      if (!(confirmations >= required)) {
        return { status: 'unconfirmed' as const, confirmations, required };
      }
    }

    // operator log of the call (no chain read for it: T5)
    const logArgs =
      dto.type === 'swap'
        ? {
            transactionAction: 'Swap',
            ip: dto.ip,
            chainId,
            txHash,
            tokenIn: dto.data?.tokenIn,
            tokenOut: dto.data?.tokenOut,
            amountIn: dto.data?.amountIn,
            amountOut: dto.data?.amountOut,
          }
        : { transactionAction: 'Sync', ip: dto.ip, chainId, txHash };
    this.logService.log(LOG_TYPE.COMMON, 'syncSeaportOrderByTxHash', logArgs);

    // T5 (review 3): bounded work for a public route. Anybody can hand the
    // hash of any transaction (an airdrop with thousands of transfers) to it.
    // Only OrderFulfilled / OrderCancelled logs emitted by the configured
    // Seaport are applied, at most SYNC_TX_MAX_SEAPORT_EVENTS of them,
    // SYNC_TX_CONCURRENCY at a time; every other log of the transaction is
    // ignored (the pollers apply what concerns this marketplace anyway). The
    // NFT transfers reported back are the ones of the tokens these fills
    // named, decoded from the receipt already read: no chain read for them.
    //
    // R17: the caller's IP is not written into the history rows of a sale.
    const seaportLogs = (transaction.logs ?? []).filter(
      (log) =>
        (log.topics?.[0] === LOOTEX_SEAPORT_FULFILL_ORDER_TOPIC0 ||
          log.topics?.[0] === LOOTEX_SEAPORT_CANCEL_ORDER_TOPIC0) &&
        isConfiguredSeaport(log.address),
    );
    const applied = seaportLogs.slice(0, SYNC_TX_MAX_SEAPORT_EVENTS);
    const answer: string[] = [];
    if (applied.length === 0) return answer;

    // one header read for the block time of every log of the transaction
    const block = await this.gatewayService.getBlock(
      +chainId,
      transaction.blockHash,
    );
    const blockTime = new Date(block.timestamp * 1000);
    const transfers = nftTransfersOf(transaction.logs);
    const seaportInterface = new ethers.utils.Interface(SEAPORT_ABI);

    const lines = await promise.map(
      applied,
      async (log): Promise<string[]> => {
        try {
          if (log.topics[0] === LOOTEX_SEAPORT_FULFILL_ORDER_TOPIC0) {
            const parsed = seaportInterface.parseLog(log);
            const orderFulfilledResponse: OrderFulfilledResponse = {
              orderHash: parsed.args.orderHash,
              offerer: parsed.args.offerer,
              zone: parsed.args.zone,
              recipient: parsed.args.recipient,
              offer: parsed.args.offer,
              consideration: parsed.args.consideration,
            };
            const traded = await this.handleOrderFulfilledEvent(
              txHash,
              log.address.toLowerCase(),
              orderFulfilledResponse,
              +chainId,
              blockTime,
              log.logIndex,
              undefined, // R17: no caller ip in history rows
              undefined,
              // T11: Seaport, owners and balances are read from a node that
              // has reached the transaction's block
              transaction.blockNumber,
              transaction,
              true, // review 8 Z10: a sync decision, never clamped
            );
            // the client reads the token ids of the transfers it caused from
            // these lines (apps/client/src/utils/transaction.ts)
            const transferLines = transfers
              .filter((t) =>
                traded.some(
                  (h) =>
                    h.contractAddress.toLowerCase() === t.contract &&
                    h.tokenId === t.tokenId,
                ),
              )
              .map(
                (t) =>
                  `[${t.standard}:transfer] contractAddress: ${t.contract} from: ${t.from} to: ${t.to} tokenId: ${t.tokenId}`,
              );
            return [
              `[seaport:fulfilled] orderHash: ${orderFulfilledResponse.orderHash} offerer: ${orderFulfilledResponse.offerer} zone: ${orderFulfilledResponse.zone} recipient: ${orderFulfilledResponse.recipient}`,
              ...transferLines,
            ];
          }

          const parsed = seaportInterface.parseLog(log);
          const orderCancelledResponse: OrderCancelledResponse = {
            orderHash: parsed.args.orderHash,
            offerer: `${parsed.args.offerer}`.toLowerCase(),
            zone: `${parsed.args.zone}`.toLowerCase(),
          };
          await this.handleOrderCancelledEvent(
            txHash,
            blockTime,
            orderCancelledResponse,
            +chainId,
            log.logIndex,
            undefined, // R17: no caller ip in history rows
            undefined,
            transaction.blockNumber, // T11
            true, // review 8 Z10: a sync decision, never clamped
          );
          return [
            `[seaport:cancel] orderHash: ${orderCancelledResponse.orderHash} offerer: ${orderCancelledResponse.offerer} zone: ${orderCancelledResponse.zone}`,
          ];
        } catch (e) {
          // public answer: no error text (an ethers RPC error carries the
          // request URL, which may hold an API key); the detail is logged
          // without URLs. The pollers apply the log anyway.
          this.logger.warn(
            `syncSeaportOrderByTxHash ${txHash} log ${log?.logIndex}: ${redactUrls(`${e?.message ?? e}`)}`,
          );
          return [`log ${log?.logIndex}: not applied now (the pollers will apply it)`];
        }
      },
      { concurrency: SYNC_TX_CONCURRENCY },
    );
    answer.push(...lines.flat());
    if (seaportLogs.length > applied.length) {
      answer.push(
        `${seaportLogs.length - applied.length} more Seaport event(s) not applied now (at most ${SYNC_TX_MAX_SEAPORT_EVENTS} per request; the pollers will apply them)`,
      );
    }
    return answer;
  }

  async getOrdersCertification(orders: SyncOrderDTO[]) {
    // Public route: a bounded batch, and only orders this server has are
    // certified through the (cached) getOrderCertification, so a request can
    // not leave Redis keys behind for made-up hashes.
    if (!Array.isArray(orders) || orders.length > CERTIFICATION_MAX_ORDERS) {
      throw new HttpException(
        `send an array of at most ${CERTIFICATION_MAX_ORDERS} orders`,
        400,
      );
    }
    const known = new Set(
      (
        await this.seaportOrderRepository.findAll({
          attributes: ['hash'],
          where: {
            hash: orders.map((o) => `${o?.hash}`.toLowerCase()),
            chainId: ActiveChainConfig.id,
          },
        })
      ).map((o) => `${o.hash}`.toLowerCase()),
    );
    const result: OrderCertification[] = await promise.map(
      orders,
      async (order: SyncOrderDTO) => {
        if (!known.has(`${order?.hash}`.toLowerCase())) {
          return {
            certification: {
              chainId: order?.chainId,
              orderHash: order?.hash,
              exchangeAddress: order?.exchangeAddress,
              offererUsername: null,
              offererWalletAddress: null,
              isOrderFind: false,
              isOffererFind: false,
              isOffererBlocked: false,
              isAssetFind: false,
              isAssetBlocked: false,
              isCollectionFind: false,
              isCollectionBlocked: false,
            },
            orderStatus: null,
          };
        }
        return {
          certification: await this.getOrderCertification(order),
          orderStatus: await this.getDbOrderStatus(order),
        };
      },
      { concurrency: 5 },
    );

    return result;
  }

  async getDbOrderStatus(orders: SyncOrderDTO) {
    return await this.seaportOrderRepository.findOne({
      attributes: [
        'id',
        'isFillable',
        'isCancelled',
        'isExpired',
        'isValidated',
      ],
      where: {
        hash: orders.hash,
        chainId: orders.chainId,
        exchangeAddress: orders.exchangeAddress,
      },
    });
  }

  /**
   * Review 4, U1: no `debug` field and no try/catch here. What is missing is
   * told by the `is…Find` flags; an unexpected error (a database error with
   * its SQL) is thrown to the global filter, which logs it and answers a
   * generic 500 — and `@Cacheable` does not cache a throw.
   */
  @Cacheable({
    key: 'orderCertification',
    seconds: 60 * 60, // 1 h
  })
  async getOrderCertification(
    order: SyncOrderDTO,
  ): Promise<OrderCertification> {
    const result: OrderCertification = {
      chainId: order.chainId,
      orderHash: order.hash,
      exchangeAddress: order.exchangeAddress,
      offererUsername: null,
      offererWalletAddress: null,
      isOrderFind: false,
      isOffererFind: false,
      isOffererBlocked: false,
      isAssetFind: false,
      isAssetBlocked: false,
      isCollectionFind: false,
      isCollectionBlocked: false,
    };

    const seaportOrderId = (
      await this.seaportOrderRepository.findOne({
        attributes: ['id'],
        where: {
          hash: order.hash.toLowerCase(),
          exchangeAddress: order.exchangeAddress.toLowerCase(),
          chainId: order.chainId,
        },
      })
    )?.id;
    if (!seaportOrderId) {
      return result;
    }
    const seaportOrder = await this.seaportOrderRepository.findOne({
      where: {
        id: seaportOrderId,
      },
      include: [
        {
          model: SeaportOrderAsset,
          include: [
            {
              model: Asset,
              attributes: ['id'],
              required: true,
              include: [
                {
                  model: AssetExtra,
                  attributes: ['id', 'block'],
                  include: [
                    {
                      model: Collection,
                      attributes: ['id', 'block'],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    if (!seaportOrder) {
      return result;
    }
    result.isOrderFind = true;

    if (!seaportOrder.SeaportOrderAssets[0]) {
      return result;
    }
    result.isAssetFind = true;

    if (!seaportOrder.SeaportOrderAssets[0].Asset.AssetExtra) {
      return result;
    }
    result.isAssetBlocked =
      seaportOrder.SeaportOrderAssets[0].Asset.AssetExtra.block ===
      BlockStatus.BLOCKED;

    if (!seaportOrder.SeaportOrderAssets[0].Asset.AssetExtra.Collection) {
      return result;
    }
    result.isCollectionFind = true;
    result.isCollectionBlocked =
      seaportOrder.SeaportOrderAssets[0].Asset.AssetExtra.Collection.block ===
      BlockStatus.BLOCKED;

    // An offerer without a wallet row has no account: do not look one up by
    // an empty id (Postgres refuses '' as a uuid — U1).
    const accountId = (
      await this.walletRepository.findOne({
        attributes: ['accountId'],
        where: {
          address: seaportOrder.offerer.toLowerCase(),
        },
      })
    )?.accountId;
    const offerer = accountId
      ? await this.accountRepository.findOne({
          attributes: ['id', 'username', 'block'],
          where: {
            id: accountId,
          },
        })
      : null;
    result.isOffererFind = !!offerer;

    if (!offerer) {
      return result;
    }
    result.offererUsername = offerer.username;
    result.offererWalletAddress = seaportOrder.offerer.toLowerCase();
    result.isOffererBlocked = offerer.block === BlockStatus.BLOCKED;

    return result;
  }

  /**
   * The best collection offer of a collection (decision 8). One
   * implementation: OrderDao.getBestCollectionOffer (second review S6).
   * force: rebuild now (at most once per slug per 30 s).
   */
  getBestCollectionOffer(
    slug: string,
    force = false,
  ): Promise<BestCollectionOfferOrder> {
    return this.orderDao.getBestCollectionOffer(slug, force);
  }

  // ====================================================
  // ================== Order Fulfill ===================
  // ====================================================
  /**
   * An `OrderFulfilled` log of the configured Seaport, from the poller or
   * from `PUT orders/sync/:chainId/:txHash`; both may deliver the same log,
   * any number of times, and either may have failed half-way before.
   *
   * Nothing here decides "already done" from a marker: the sale rows are
   * unique per chain log, the remaining quantity and the state come from
   * Seaport itself (OrderStateService.applyFill, one database transaction),
   * and the ownership step reads the chain. Running it again completes
   * whatever an earlier run left undone. Throws when it could not finish.
   */
  async handleOrderFulfilledEvent(
    txHash: string,
    exchangeAddress: string,
    orderFulfilledResponse: OrderFulfilledResponse,
    chainId: number,
    blockTime: Date,
    logIndex: number,
    ip = null,
    area = null,
    // the log's block: Seaport, owners and balances are read from a node that
    // has reached it (poller; and PUT orders/sync/:chainId/:txHash, T11)
    atLeastBlock?: number,
    // the transaction's receipt when the caller has read it already
    receipt?: { logs: any[] },
    // review 8 Z10 (W2 H5): PUT orders/sync - a sync decision, never the
    // progress-ahead clamp (read-at.ts `strictly`); the pollers pass nothing
    strict = false,
  ): Promise<{ contractAddress: string; tokenId: string; fromAddress: string; toAddress: string }[]> {
    const dbOrder = await this.seaportOrderRepository.findOne({
      attributes: ['id', 'hash', 'chainId', 'exchangeAddress', 'category'],
      where: {
        hash: orderFulfilledResponse.orderHash,
        chainId: chainId,
      },
    });
    // not an order of this order book, or not filled on the contract it was
    // signed for
    if (
      !dbOrder ||
      dbOrder.exchangeAddress?.toLowerCase() !== exchangeAddress.toLowerCase()
    ) {
      this.logger.debug(
        `chainId ${chainId} OrderFulfilled ${txHash} orderHash ${orderFulfilledResponse.orderHash}: no such order for ${exchangeAddress}`,
      );
      return [];
    }

    const { orderHistories, senders } = await this.buildFulfilledOrderHistory(
      dbOrder,
      txHash,
      exchangeAddress,
      orderFulfilledResponse,
      chainId,
      blockTime,
      logIndex,
      ip,
      area,
      receipt,
    );
    const status = await this.orderStateService.getOrderStatusOnChain(
      dbOrder.hash,
      chainId,
      dbOrder.exchangeAddress,
      ((at) => (strict ? strictly(at) : at))(
        atLeastBlock === undefined
          ? atObserved('OrderFulfilled without a block')
          : atBlock(atLeastBlock, 'OrderFulfilled'),
      ),
    );
    const { isFullyFilled: fullyFilled } =
      await this.orderStateService.applyFill(dbOrder, status, orderHistories);

    // who holds the traded tokens now, and which other listings of them can
    // still be filled: both read from chain, from a node that has reached the
    // event's block (decision 13; T4: the addresses only select whose
    // ERC-1155 balances are re-read, so every party of the transfer is named)
    for (const [i, orderHistory] of orderHistories.entries()) {
      for (const fromAddress of senders[i]) {
        await this.assetDao.syncOwnershipFromChain(
          {
            contractAddress: orderHistory.contractAddress,
            tokenId: orderHistory.tokenId,
            chainId: chainId.toString() as ChainId,
            fromAddress,
            toAddress: orderHistory.toAddress,
          },
          { atLeastBlock, strict },
        );
      }
    }

    this.logger.debug(
      `chainId: ${chainId} order hash: ${orderFulfilledResponse.orderHash} fill applied, order category: ${dbOrder.category} isFullyFilled: ${fullyFilled}`,
    );
    return orderHistories.map(({ contractAddress, tokenId, fromAddress, toAddress }) => ({
      contractAddress,
      tokenId,
      fromAddress,
      toAddress,
    }));
  }

  /**
   * The SALE rows of the activity feed for one `OrderFulfilled` log, and for
   * each row the address(es) that handed the NFT over (`senders`: whose
   * balance is re-read besides the receiver's).
   *
   * Seller and buyer come from the order and the event (T4, review 3): a
   * listing's NFT goes from the offerer to the event's recipient; an offer's
   * NFT goes to the offerer (the bidder), from whoever sent it in this
   * transaction, read from the receipt's decoded NFT transfer logs (ERC-721
   * Transfer, ERC-1155 TransferSingle / TransferBatch) of that contract and
   * token id to the bidder. The event's `recipient` (who receives the
   * payment) is never taken for the seller.
   */
  private async buildFulfilledOrderHistory(
    dbOrder: SeaportOrder,
    txHash: string,
    exchangeAddress: string,
    orderFulfilledResponse: OrderFulfilledResponse,
    chainId: number,
    blockTime: Date,
    logIndex: number,
    ip = null,
    area = null,
    receipt?: { logs: any[]; from?: string },
  ) {
    // 把訂單的 asset 跟 currency 分開
    const orderAssets: {
      contractAddress: string;
      tokenId: ethers.BigNumber;
      amount: ethers.BigNumber;
    }[] = [];
    const orderCurrencies: {
      contractAddress: string;
      amount: ethers.BigNumber;
    }[] = [];
    if (dbOrder.category == Category.LISTING) {
      // SpentItem
      // - NFT
      // ReceivedItem
      // - Seller payment
      // - Participation 1
      // - Participation ...
      orderFulfilledResponse.offer.forEach((item: SpentItem) => {
        if (item.itemType > 1) {
          orderAssets.push({
            contractAddress: item.token,
            tokenId: item.identifier,
            amount: item.amount,
          });
        }
      });
      orderFulfilledResponse.consideration.forEach((item: ReceivedItem) => {
        if (item.itemType < 2) {
          orderCurrencies.push({
            contractAddress: item.token,
            amount: item.amount,
          });
        }
      });
    } else if (dbOrder.category == Category.OFFER) {
      // SpentItem
      // - Full payment
      // ReceivedItem
      // - NFT (to fulfiller)
      // - Participation 1
      // - Participation ...
      orderFulfilledResponse.offer.forEach((item: SpentItem) => {
        if (item.itemType < 2) {
          orderCurrencies.push({
            contractAddress: item.token,
            amount: item.amount,
          });
        }
      });
      orderFulfilledResponse.consideration.forEach((item: ReceivedItem) => {
        if (item.itemType > 1) {
          orderAssets.push({
            contractAddress: item.token,
            tokenId: item.identifier,
            amount: item.amount,
          });
        }
      });
    } else {
      orderFulfilledResponse.offer.forEach((item: SpentItem) => {
        if (item.itemType < 2) {
          orderCurrencies.push({
            contractAddress: item.token,
            amount: item.amount,
          });
        } else {
          orderAssets.push({
            contractAddress: item.token,
            tokenId: item.identifier,
            amount: item.amount,
          });
        }
      });
      orderFulfilledResponse.consideration.forEach((item: ReceivedItem) => {
        if (item.itemType < 2) {
          orderCurrencies.push({
            contractAddress: item.token,
            amount: item.amount,
          });
        } else {
          orderAssets.push({
            contractAddress: item.token,
            tokenId: item.identifier,
            amount: item.amount,
          });
        }
      });
    }

    // calculate order price
    // e.g., seller get 0.9 ETH
    // + platform fee 0.025 ETH
    // +  creator fee 0.075 ETH
    // =      order price 1 ETH
    let orderPrice = new BigNumber(0);
    let currencySymbol = '';
    let currencyDecimals = 0;
    await Promise.map(orderCurrencies, async (orderCurrency) => {
      if (currencySymbol === '') {
        const currency = await this.currencyRepository.findOne({
          where: {
            address: orderCurrency.contractAddress.toLowerCase(),
          },
          include: [
            {
              model: Blockchain,
              where: { chainId: chainId },
            },
          ],
        });
        // if use not in DB currency will be null
        if (currency) {
          currencySymbol = currency.symbol;
          currencyDecimals = currency.decimals;
        }
      }
      orderPrice = orderPrice.plus(orderCurrency.amount.toString());
    });
    orderPrice = orderPrice.shiftedBy(-currencyDecimals);

    // if WETH need to replace to ETH, because CurrencyService don't have warped token price
    const symbolUsd = currencySymbol
      ? await this.currencyService.getSymbolPrice(
        currencySymbol.replace(/^W/i, '') + 'USD',
      )
      : null;
    const symbolUsdPrice = symbolUsd ? symbolUsd.price : 0;
    const orderUsdPrice = orderPrice.multipliedBy(symbolUsdPrice);

    const orderHistories = [];
    const senders: string[][] = [];

    // Check if the exchange address is one of the configured Seaport contracts
    const platformType = ActiveChainConfig.contracts.seaport.some(
      (address) => address.toLowerCase() === exchangeAddress.toLowerCase(),
    )
      ? ORDER_PLATFORM_TYPE.DEFAULT
      : ORDER_PLATFORM_TYPE.OPENSEA;

    // offer items
    // 代表成交 list
    for (const item of orderFulfilledResponse.offer) {
      if (item.itemType > 1) {
        orderHistories.push({
          contractAddress: item.token.toLowerCase(),
          tokenId: item.identifier.toString(),
          amount: item.amount.toString(),
          chainId: chainId,
          category: AssetEventCategory.SALE,
          startTime: blockTime,
          price: orderPrice.toNumber(),
          currencySymbol: currencySymbol,
          usdPrice: orderUsdPrice.toNumber(),
          fromAddress: orderFulfilledResponse.offerer.toLowerCase(),
          toAddress: orderFulfilledResponse.recipient.toLowerCase(),
          hash: orderFulfilledResponse.orderHash,
          txHash: txHash,
          logIndex,
          exchangeAddress: exchangeAddress.toLowerCase(),
          platformType,
          ip,
          area,
        });
        // a listing: the NFT leaves the offerer (and goes to the recipient)
        senders.push([orderFulfilledResponse.offerer.toLowerCase()]);
      }
    }

    // consideration items: an accepted offer, the NFT goes to the bidder (the
    // offerer); who sent it is read from the receipt (T4)
    let transfers: NftTransfer[] | undefined;
    let txSender: string | undefined;
    const transfersOfTx = async () => {
      if (!transfers) {
        const transactionReceipt =
          receipt ??
          (await this.gatewayService.getTransactionReceipt(chainId, txHash));
        if (!transactionReceipt) {
          // the gateway answers undefined when every node failed or none
          // knows the transaction yet: the RPC endpoint's failure, retried (S17)
          throw new TransientRpcError(
            `receipt of ${txHash} not available from the RPC endpoint`,
          );
        }
        transfers = nftTransfersOf(transactionReceipt.logs);
        txSender = transactionReceipt.from?.toLowerCase();
      }
      return transfers;
    };
    const buyer = orderFulfilledResponse.offerer.toLowerCase();

    for (const item of orderFulfilledResponse.consideration) {
      if (item.itemType > 1) {
        const fromAddresses = sendersOfNft(
          await transfersOfTx(),
          { contract: item.token, tokenId: item.identifier.toString() },
          buyer,
        );
        // No decodable transfer of that token to the bidder in the receipt
        // (an NFT contract that emits no standard event): the transaction's
        // sender stands for the seller in the activity feed, and both the
        // bidder's and the sender's holdings are re-read from chain. Never
        // the event's `recipient`: that is who was paid.
        // decision (d), review 4: such a row is flagged `seller_inferred`
        const sellerInferred = fromAddresses.length === 0;
        if (fromAddresses.length === 0 && txSender) {
          this.logger.warn(
            `OrderFulfilled ${txHash} log ${logIndex}: no transfer of ${item.token}/${item.identifier} to ${buyer} in the receipt; seller taken as the transaction sender`,
          );
          fromAddresses.push(txSender);
        }
        const fromAddress = fromAddresses[0] ?? CONTRACT_ADDRESS_UNKNOWN;
        // the zero address selects no balance; the bidder's is re-read anyway
        senders.push(fromAddresses.length > 0 ? fromAddresses : [CONTRACT_ADDRESS_UNKNOWN]);

        orderHistories.push({
          contractAddress: item.token.toLowerCase(),
          tokenId: item.identifier.toString(),
          amount: item.amount.toString(),
          chainId,
          category: AssetEventCategory.SALE,
          startTime: blockTime,
          price: orderPrice.toNumber(),
          currencySymbol,
          usdPrice: orderUsdPrice.toNumber(),
          fromAddress, // the seller: who sent the NFT to the bidder
          sellerInferred, // true: no transfer in the receipt, the sender stands in
          toAddress: buyer, // the bidder
          hash: orderFulfilledResponse.orderHash,
          txHash,
          logIndex,
          exchangeAddress: exchangeAddress.toLowerCase(),
          platformType,
          ip,
          area,
        });
      }
    }

    return { orderHistories, senders };
  }

  // ====================================================
  // ================== Order Cancel ====================
  // ====================================================

  /**
   * An `OrderCancelled` log of the configured Seaport (poller or
   * `PUT orders/sync/:chainId/:txHash`). Safe to repeat; throws when it could
   * not finish.
   */
  async handleOrderCancelledEvent(
    txHash: string,
    blockTime: Date,
    orderCancelledResponse: OrderCancelledResponse,
    chainId: number,
    logIndex: number,
    ip = null,
    area = null,
    // the log's block (poller): Seaport is read from a node that has reached it
    atLeastBlock?: number,
    // review 8 Z10: PUT orders/sync - never the progress-ahead clamp
    strict = false,
  ) {
    const dbOrder = await this.seaportOrderRepository.findOne({
      attributes: ['id', 'hash', 'chainId', 'exchangeAddress'],
      where: {
        hash: orderCancelledResponse.orderHash,
        offerer: orderCancelledResponse.offerer.toLowerCase(),
        chainId: chainId,
      },
    });
    if (!dbOrder) {
      this.logger.debug(
        `chainId ${chainId} poll: orderHash ${orderCancelledResponse.orderHash} is not exist in database order`,
      );
      return;
    }

    // S20: the CANCEL row follows the outcome of the state change. applyCancel
    // throws when Seaport does not show the cancel (node behind: retried; log
    // replaced by a reorg: parked), and then nothing is recorded. Seaport
    // showing it cancelled, or completely filled (decision 6: filled wins, the
    // cancel is still recorded in the activity feed), is a cancel that
    // happened on chain.
    const outcome = await this.orderStateService.applyCancel(dbOrder, {
      atLeastBlock,
      strict,
    });
    if (outcome === OrderState.CANCELLED || outcome === OrderState.FILLED) {
      await this.createCancelledOrderHistory(
        txHash,
        blockTime,
        orderCancelledResponse,
        chainId,
        logIndex,
        ip,
        area,
      );
    }
  }

  async createCancelledOrderHistory(
    txHash: string,
    blockTime: Date,
    orderCancelledResponse: OrderCancelledResponse,
    chainId: number,
    logIndex: number,
    ip = null,
    area = null,
  ) {
    // V9 (review 5): a poller run told to stop writes no history row
    assertRunActive('cancel history row');
    // Review 5 V5: the CANCEL row(s) of this order and transaction. As found
    // ANY row of the order and transaction ended the handler, whatever its
    // log index: a cancel re-mined at another log index by a reorg inside
    // the confirmation window wrote nothing, and the clean-up of that re-read
    // (deleteSupersededEventRows: other log indexes of the tx go) then
    // deleted the only row. Now the row of this log stays as it is; a cancel
    // row of an earlier answer (another log index, or none: legacy) is given
    // this log's index - one row per cancel, updated in place.
    // Model: specs/PollerProgress.tla "cancelLogIndex".
    const dbCancelHistory = await this.seaportOrderHistoryRepository.findAll({
      attributes: ['id', 'logIndex'],
      where: {
        hash: orderCancelledResponse.orderHash,
        txHash: txHash,
        chainId: chainId,
        category: AssetEventCategory.CANCEL,
      },
    });
    if (dbCancelHistory.length > 0) {
      const sameLog = dbCancelHistory.some(
        (row) => row.logIndex !== null && row.logIndex !== undefined && Number(row.logIndex) === Number(logIndex),
      );
      if (!sameLog && logIndex !== null && logIndex !== undefined) {
        await this.seaportOrderHistoryRepository.update(
          { logIndex },
          { where: { id: dbCancelHistory.map((row) => row.id) } },
        );
        this.logger.warn(
          `chainId ${chainId}: OrderCancelled ${orderCancelledResponse.orderHash} of tx ${txHash} now at log index ${logIndex} (re-mined): its CANCEL row moved to it`,
        );
      }
      return;
    }

    const orderCurrency = await this.seaportOrderAssetRepository.findOne({
      attributes: ['id'],
      where: {
        assetId: null,
      },
      include: [
        {
          attributes: ['id'],
          model: SeaportOrder,
          where: {
            hash: orderCancelledResponse.orderHash,
          },
        },
        {
          attributes: ['symbol'],
          required: true,
          model: Currency,
        },
      ],
    });
    if (!orderCurrency) {
      this.logger.debug(
        `chainId ${chainId} poll: OrderCancelled event ${txHash} orderHash ${orderCancelledResponse.orderHash} currency not found in database currency`,
      );
      return;
    }

    const orderAssets = await this.seaportOrderAssetRepository.findAll({
      where: { assetId: { [Op.not]: null } },
      include: [
        {
          model: SeaportOrder,
          where: {
            chainId: chainId,
            hash: orderCancelledResponse.orderHash,
          },
        },
        {
          attributes: ['tokenId'],
          model: Asset,
          include: [
            {
              attributes: ['address'],
              model: Contract,
            },
          ],
        },
      ],
    });

    if (orderAssets.length === 0) {
      // try to find collection offer
      const dbOrder = await this.seaportOrderRepository.findOne({
        attributes: ['category', 'offerType', 'price'],
        where: {
          hash: orderCancelledResponse.orderHash,
          chainId: chainId,
        },
        include: [
          {
            model: SeaportOrderAsset,
            where: {
              side: 1,
              itemType: { [Op.in]: [4, 5] },
            },
          },
        ],
      });

      if (
        dbOrder?.category === Category.OFFER &&
        dbOrder?.offerType === OfferType.COLLECTION
      ) {
        const cancelHistory = {
          contractAddress: dbOrder.SeaportOrderAssets[0].token.toLowerCase(),
          tokenId: '',
          amount: dbOrder.SeaportOrderAssets[0].availableAmount,
          chainId: chainId,
          category: AssetEventCategory.CANCEL,
          startTime: blockTime,
          price: dbOrder.price,
          currencySymbol: orderCurrency.Currency.symbol,
          fromAddress: orderCancelledResponse.offerer?.toLowerCase(),
          hash: orderCancelledResponse.orderHash,
          txHash: txHash,
          logIndex,
          ip,
          area,
        };

        await this.seaportOrderHistoryRepository.bulkCreate([cancelHistory], {
          ignoreDuplicates: true,
        });

        return;
      }

      this.logger.debug(
        `chainId ${chainId} poll: OrderCancelled event ${txHash} orderHash ${orderCancelledResponse.orderHash} is not exist in database seaport_order_asset`,
      );
      return;
    }
    if (orderAssets[0].Asset.tokenId === null) {
      this.logger.debug(
        `chainId ${chainId} poll: OrderCancelled event ${txHash} orderHash ${orderCancelledResponse.orderHash} asset not found in database asset`,
      );
      return;
    }

    const cancelHistories = (await Promise.all(
      orderAssets.map(async (orderAsset) => {
        return {
          contractAddress: orderAsset.Asset.Contract.address,
          tokenId: orderAsset.Asset.tokenId,
          amount: orderAsset.startAmount,
          chainId: chainId,
          category: AssetEventCategory.CANCEL,
          startTime: blockTime,
          price: orderAsset.SeaportOrder.price,
          currencySymbol: orderCurrency.Currency.symbol,
          fromAddress: orderCancelledResponse.offerer?.toLowerCase(),
          hash: orderCancelledResponse.orderHash,
          txHash: txHash,
          logIndex,
          ip,
          area,
        };
      }),
    )) as {
      contractAddress: string;
      tokenId: string;
      amount: string;
      chainId: number;
      category: AssetEventCategory;
      startTime: Date;
      price: string;
      currencySymbol: string;
      fromAddress: string;
      hash: string;
      txHash: string;
    }[];

    // the label of the order in the feed and every derived best order follow
    // from the state change (OrderStateService), not from this row
    await this.seaportOrderHistoryRepository.bulkCreate(cancelHistories, {
      ignoreDuplicates: true,
    });

    return cancelHistories;
  }

  /**
   * `PUT orders/disable`: the signed-in account withdraws orders off chain.
   * Acts on the open orders of the account's own wallets only, narrowed by
   * `ids` (exactly those), `chainId` and `contractAddress`; without any of
   * them, on all of them. Final: nothing re-activates a disabled order.
   */
  async disableOrder(accountId: string, options: DisableOrdersDTO) {
    let contractTokens: [string, string] | undefined;
    if (options.contractAddress) {
      try {
        contractTokens = tokenForms(options.contractAddress);
      } catch {
        throw new HttpException('contractAddress is not an address', 400);
      }
    }
    // review 9 S2: the account's own wallets only. Wallet's default scope
    // leaves out a row a migration quarantined: it holds another account's
    // address in another spelling, and lowercased here it named that
    // account's orders
    const wallets = await this.walletRepository.findAll({
      attributes: ['address'],
      where: {
        accountId,
      },
    });
    const walletAddresses = wallets.map((e) => e.address.toLowerCase());
    if (walletAddresses.length === 0) {
      return [];
    }

    const where: Record<string, unknown> = {
      status: [OrderState.ACTIVE, OrderState.UNFUNDED],
      offerer: walletAddresses,
    };
    if (options.ids) {
      const ids = options.ids.filter((id) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        ),
      );
      if (ids.length === 0) {
        return [];
      }
      where.id = ids;
    }
    if (options.chainId) {
      where.chainId = options.chainId;
    }
    const orders = await this.seaportOrderRepository.findAll({
      attributes: ['id', 'hash', 'exchangeAddress', 'perPrice', 'chainId'],
      where,
      include: contractTokens
        ? [
            {
              attributes: ['id'],
              model: SeaportOrderAsset,
              where: {
                // U13: both stored forms; a checksummed-only match
                // disabled nothing for orders stored lower-case
                token: contractTokens,
              },
            },
          ]
        : [],
    });

    const disabled = new Set(
      (
        await this.orderStateService.disable(orders.map((order) => order.id))
      ).map((order) => order.id),
    );
    return orders
      .filter((order) => disabled.has(order.id))
      .map((order) => {
        return {
          id: order.id,
          hash: order.hash,
          exchangeAddress: order.exchangeAddress,
          perPrice: order.perPrice,
          chainId: order.chainId,
        };
      });
  }

  /**
   * The operator's marketplace fee, from SERVICE_FEE_ADDRESS / SERVICE_FEE_RATE.
   * platformFee is a percentage ("2" = 2%); "0" and the zero address mean
   * that no fee is charged.
   */
  getPlatformFee() {
    return {
      platformFee: SERVICE_FEE_RATE.toString(),
      platformFeeAddress: SERVICE_FEE_RATE
        ? SERVICE_FEE_ADDRESS
        : CONTRACT_ADDRESS_UNKNOWN,
    };
  }
}
