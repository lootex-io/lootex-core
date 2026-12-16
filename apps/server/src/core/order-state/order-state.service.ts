import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { ethers } from 'ethers';
import BigNumber from 'bignumber.js';
import { QueryTypes, Transaction } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import {
  SeaportOrder,
  SeaportOrderAsset,
  SeaportOrderHistory,
} from '@/model/entities';
import { OrderStatus } from '@/model/entities/constant-model';
import { CacheService } from '@/common/cache';
import { ResponseCacheService } from '@/common/cache/response-cache.service';
import {
  PollerEvent,
  TransientError,
  applyRound,
  isTransientError,
  redactUrls,
  rpcRequest,
} from '@/common/utils/poller-retry';
import { JobLockLostError, assertRunActive } from '@/common/utils/run-exclusive';
import { isContractRevert, rethrowInfrastructure } from '@/common/errors/infrastructure-errors';
import { reportSideFailure, sideBudgetForEvent } from '@/common/utils/side-failures';
import { PollerDeadLetterDao, PollerName } from '@/core/dao/poller-dead-letter-dao';
import { env } from '@/configuration/env';
import { RpcHandlerService } from '@/core/third-party-api/rpc/rpc-handler.service';
import { AssetExtraDao } from '@/core/dao/asset-extra-dao';
import { SeaportOrderHistoryDao } from '@/core/dao/seaport-order-history-dao';
import { OFFER_NET_PER_UNIT_SQL } from '@/core/order-shape/net-price';
import { OFFERABLE_SO_SQL } from '@/core/dao/offerable-order';
import { SOA_TOKEN_MATCH_SQL, tokenMatchReplacements } from '@/core/dao/token-match';
import {
  COLLECTION_BEST_LISTING_KEY,
  COLLECTION_BEST_OFFER_KEY,
} from '@/api/v3/order/constants';
import {
  ChainFacts,
  ChainOrderStatus,
  COUNTER_SETTLE_SECONDS,
  OrderState,
  counterReadIsBehind,
  counterReadIsSettled,
  decideOpenState,
  flagsOf,
  isFullyFilled,
  isOpen,
  remainingAmount,
  sourcesOf,
} from './order-state';
import { isCanonicalUint256Decimal, isUint256Salt } from './canonical-uint';
import { addressInSql, addressIsSql, addressOfSql, byteaTextSql, uintOfByteaSql, uintOfTextSql } from '@/core/dao/castable';
import {
  DecisionReadAt,
  ReadAt,
  ReadResult,
  atAnyHead,
  atBlock,
  atObserved,
  isHeadRead,
  namedBlock,
  strictly,
} from './read-at';
import { ChainOrderDraft, ReadSession } from './read-session';

export { ChainOrderDraft, ReadSession };

/**
 * Review 5 V1: where a failed side re-derivation of an order is recorded
 * (table poller_dead_letter, key = the order id): retried by the Seaport
 * poller's rounds (`retryFailedRevalidations`) with backoff, parked after
 * EVENT_POLLER_MAX_ATTEMPTS deterministic failures, reported STALLED after
 * EVENT_POLLER_STALL_ALERT_AFTER transient ones, listed with the other
 * dead letters (GET api/v3/orders/event-poller/dead-letters).
 */
export const REVALIDATE_DEAD_LETTER: PollerName = 'order-revalidate';

const CHAIN_ABI = new ethers.utils.Interface([
  'function getOrderStatus(bytes32 orderHash) view returns (bool isValidated, bool isCancelled, uint256 totalFilled, uint256 totalSize)',
  'function getCounter(address offerer) view returns (uint256 counter)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
  'function balanceOf(address owner, uint256 id) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);
const ERC20_BALANCE_ABI = new ethers.utils.Interface([
  'function balanceOf(address owner) view returns (uint256)',
]);
const ERC165_ABI = new ethers.utils.Interface([
  'function supportsInterface(bytes4 interfaceId) view returns (bool)',
]);
const ERC721_INTERFACE_ID = '0x80ac58cd';
const ERC1155_INTERFACE_ID = '0xd9b67a26';
const ZERO_CONDUIT_KEY = ethers.constants.HashZero;
const RPC_ATTEMPTS = 3;
const RPC_TIMEOUT_MS = 10_000;
const REVALIDATE_ATTEMPTS = 3;
/**
 * B4: listings of one asset re-derived per request on a read path (the
 * cheapest first: they decide best listing and floor). Pollers are uncapped:
 * a transfer must reach every listing.
 */
export const REVALIDATE_LISTINGS_MAX = 50;
/**
 * Review 6 X16: the per-round budget of `retryFailedRevalidations` (run by
 * the Seaport poller after its event range): rows tried, total time, time
 * per row, and how long a contract whose re-derivation timed out is not
 * retried (circuit breaker).
 */
export const REVAL_RETRY_MAX_ROWS = 10;
export const REVAL_RETRY_BUDGET_MS = 30_000;
export const REVAL_RETRY_ROW_TIMEOUT_MS = 15_000;
export const REVAL_RETRY_BREAKER_OPEN_MS = 10 * 60_000;
/** review 6 X2: how long the observed block of a chain is cached */
const OBSERVED_BLOCK_CACHE_MS = 2_000;

/**
 * Review 7 Y4: attempts of the head read of a read session and of each
 * pinned call, with a jittered exponential pause between attempts
 * (READ_RETRY.baseMs, 2x, at most READ_RETRY.maxMs; 0.5-1x jitter): a
 * load-balanced backend that is a block behind catches up within a block
 * time, and the next request may go to another backend. Worst case of one
 * read ~ 150 + 300 + 600 ms. Tests set READ_RETRY.baseMs = 0.
 */
export const HEAD_ATTEMPTS = 4;
export const CALL_ATTEMPTS = 4;
export const READ_RETRY = { baseMs: 150, maxMs: 1_000 };
const readPause = async (attempt: number): Promise<void> => {
  if (attempt === 0 || READ_RETRY.baseMs <= 0) return;
  const ms = Math.min(READ_RETRY.maxMs, READ_RETRY.baseMs * 2 ** (attempt - 1));
  await new Promise((resolve) => setTimeout(resolve, Math.round(ms * (0.5 + Math.random() / 2))));
};

/**
 * Review 7 Y6: how long every head the RPC endpoint answers may stay below
 * the saved poller progress before the observed part of a decision read's
 * required block is clamped to the highest head seen (logged at error level
 * each time). Shorter than that it is a node behind (transient).
 */
export const OBSERVED_AHEAD_CLAMP_MS = 2 * 60_000;
/**
 * Review 8 Z10: the lag must be CONTINUOUS. A read session that finds every
 * head below the saved progress more than this long after the previous one
 * that did starts a new lag (the time in between is not known to be lag: as
 * found the start of an earlier lag survived idle periods, and a brief lag
 * minutes later clamped at once). A head that reaches the saved progress
 * ends the lag. Implementer's choice: 30 s (a quarter of the clamp window).
 * Model: specs/ReadSession.tla "continuousLag", R6.
 */
export const OBSERVED_AHEAD_CONTINUITY_MS = 30_000;
/** Y6 / Z10: per chain, the current lag (this process): when it began, when it was last seen */
const aheadSince = new Map<number, { since: number; last: number }>();

// Review 6 X8 (WG-handoff H1): every decode / cast of a stored value goes
// through core/dao/castable.ts (never raises on a quarantined row); the
// fragments are constants so that R7 can see they carry no request data.
const HASH_TEXT_SQL = byteaTextSql('hash');
const SOA_TOKEN_TEXT_SQL = byteaTextSql('soa.token');
// review 9 S1: the per (maker, asset, side) cap count
const SO_OFFERER_IS_SQL = addressIsSql('so.offerer', ':offerer');
const SOA_TOKEN_IS_SQL = addressIsSql('soa.token', ':token');
const SOA_IDENTIFIER_UINT_SQL = uintOfTextSql(byteaTextSql('soa.identifier_or_criteria'));
const START_AMOUNT_TEXT_SQL = byteaTextSql('start_amount');
const AVAILABLE_AMOUNT_UINT_SQL = uintOfByteaSql('available_amount');
const EXCHANGE_IS_SQL = addressIsSql('exchange_address', ':exchangeAddress');
const OFFERER_IS_SQL = addressIsSql('offerer', ':offerer');
const COUNTER_UINT_SQL = uintOfTextSql('counter');
const OFFERER_TEXT_SQL = byteaTextSql('offerer');
const EXCHANGE_TEXT_SQL = byteaTextSql('exchange_address');
const SO_OFFERER_IN_SQL = addressInSql('so.offerer', ':offerers');
const AND_SO_OFFERER_IN_SQL = `AND ${SO_OFFERER_IN_SQL}`;
/**
 * Review 6 (product default): an address of a quarantined order that is not
 * an address (migration 202612080043: offerer, zone, Seaport; an item's token
 * or recipient) - Seaport can never execute such an order.
 */
const SO_OFFERER_ADDRESS_SQL = addressOfSql('so.offerer');
const SO_ZONE_ADDRESS_SQL = addressOfSql('so.zone');
const SO_EXCHANGE_ADDRESS_SQL = addressOfSql('so.exchange_address');
const ITEM_TOKEN_ADDRESS_SQL = addressOfSql('a.token');
const ITEM_RECIPIENT_ADDRESS_SQL = addressOfSql('a.recipient');
const JUNK_ADDRESS_SQL = `(${SO_OFFERER_ADDRESS_SQL} IS NULL
               OR ${SO_ZONE_ADDRESS_SQL} IS NULL
               OR ${SO_EXCHANGE_ADDRESS_SQL} IS NULL
               OR EXISTS (SELECT 1 FROM seaport_order_asset a
                           WHERE a.seaport_order_id = so.id
                             AND (${ITEM_TOKEN_ADDRESS_SQL} IS NULL
                                  OR (a.recipient IS NOT NULL AND ${ITEM_RECIPIENT_ADDRESS_SQL} IS NULL))))`;

/** X16: a retried re-derivation cut off by its time budget (transient) */
class RetryTimeoutError extends TransientError {}

export interface TransitionedOrder {
  id: string;
  hash: string;
  chainId: number;
}

/**
 * The only writer of `seaport_order.status` (and of the three flags derived
 * from it). Everything that learns something about an order - a Seaport
 * event, a transfer, the clock, the maker, a public sync request - comes
 * here; nothing else updates those columns.
 *
 * Two rules make concurrent writers safe:
 *  - a state is entered with one conditional UPDATE (`WHERE status IN (...)`),
 *    so a closed or final state is never left, whatever was read before;
 *  - a decision that needs a chain read (`revalidate`) is written only if the
 *    row's `version` is still the one that was read before the chain was
 *    asked, and every such write increments it. A write based on an older
 *    chain read than one already applied is therefore dropped and redone.
 */
@Injectable()
export class OrderStateService {
  private readonly logger = new Logger(OrderStateService.name);
  /** orders marked expired per statement */
  expiryBatch = 200;

  constructor(
    @InjectModel(SeaportOrder)
    private readonly seaportOrderRepository: typeof SeaportOrder,
    @InjectModel(SeaportOrderAsset)
    private readonly seaportOrderAssetRepository: typeof SeaportOrderAsset,
    @InjectModel(SeaportOrderHistory)
    private readonly seaportOrderHistoryRepository: typeof SeaportOrderHistory,
    private readonly sequelize: Sequelize,
    private readonly rpcHandlerService: RpcHandlerService,
    private readonly assetExtraDao: AssetExtraDao,
    private readonly seaportOrderHistoryDao: SeaportOrderHistoryDao,
    private readonly cacheService: CacheService,
    // review 5 V1: absent in unit tests that build the service by hand
    @Optional() private readonly pollerDeadLetterDao?: PollerDeadLetterDao,
    // review 7, Y1: the best-order caches live in the cache store; absent in
    // unit tests that build the service by hand (no invalidation needed)
    @Optional() private readonly responseCache?: ResponseCacheService,
  ) {}

  // ------------------------------------------------------------------
  // The transition
  // ------------------------------------------------------------------

  /**
   * Moves the given orders to `to` if the statechart allows it from the state
   * they are in *now*; returns the orders that changed. The activity-feed
   * label of the orders is written in the same transaction (G17). Inside a
   * caller's transaction the caller runs `afterTransition` once it has
   * committed.
   */
  async transition(
    orderIds: string[],
    to: OrderState,
    options: { transaction?: Transaction; version?: number } = {},
  ): Promise<TransitionedOrder[]> {
    if (orderIds.length === 0) {
      return [];
    }
    // V9 (review 5): a poller / job run that was told to stop writes nothing
    assertRunActive(`transition to ${to}`);
    if (!options.transaction) {
      const changed = await this.sequelize.transaction((transaction) =>
        this.transition(orderIds, to, { ...options, transaction }),
      );
      if (changed.length > 0) {
        await this.afterTransition(changed, to);
      }
      return changed;
    }
    const flags = flagsOf(to);
    const [rows] = await this.sequelize.query(
      `UPDATE seaport_order
          SET status = :to,
              is_fillable = :isFillable,
              is_cancelled = :isCancelled,
              is_expired = :isExpired,
              version = version + 1,
              updated_at = now()
        WHERE id IN (:orderIds)
          AND status IN (:sources)
          ${options.version === undefined ? '' : 'AND version = :version'}
        RETURNING id, ${HASH_TEXT_SQL} AS hash, chain_id AS "chainId"`,
      {
        replacements: {
          to,
          ...flags,
          orderIds,
          sources: sourcesOf(to),
          version: options.version ?? null,
        },
        transaction: options.transaction,
      },
    );
    const changed = rows as TransitionedOrder[];
    if (changed.length > 0 && to === OrderState.ACTIVE) {
      // review 9 R1: an order stored `unfunded` has no LIST / OFFER row yet
      await this.writeFirstActiveActivity(
        changed.map((order) => order.id),
        options.transaction,
      );
    }
    if (changed.length > 0) {
      await this.labelHistory(
        changed.map((order) => order.id),
        to,
        options.transaction,
      );
    }
    return changed;
  }

  /**
   * Review 9 R1 (orchestrator default, NOT yet confirmed by the product
   * owner): POST orders writes no LIST / OFFER activity row for an order
   * stored `unfunded` (review 8 Z6: a throwaway wallet's unpayable offers
   * are not activity). Its first transition to `active` writes it, in the
   * transition's transaction, as POST orders would have (one row per NFT
   * item: contract, token id, amount; price and currency of the order; the
   * USD value at the cached rate now). Idempotent: nothing is written when
   * the order already has a list / offer / collection_offer row (an order
   * stored active, or active before).
   */
  private async writeFirstActiveActivity(orderIds: string[], transaction: Transaction) {
    assertRunActive('first-active activity row');
    const rows = (await this.sequelize.query(
      `SELECT so.id, so.chain_id AS "chainId",
              CASE WHEN so.category = 'offer'
                   THEN CASE WHEN so.offer_type = 'Collection' THEN 'collection_offer' ELSE 'offer' END
                   ELSE 'list' END AS category,
              lootex_bytea_text(nft.token) AS "contractAddress",
              lootex_bytea_text(nft.identifier_or_criteria) AS "tokenId",
              lootex_bytea_text(nft.start_amount) AS amount,
              so.start_time AS "startTime", so.end_time AS "endTime", so.price,
              (SELECT c.symbol FROM seaport_order_asset ci JOIN currency c ON c.id = ci.currency_id
                WHERE ci.seaport_order_id = so.id AND ci.item_type IN (0, 1)
                ORDER BY ci.side, ci.item_index NULLS LAST LIMIT 1) AS symbol,
              lootex_bytea_text(so.offerer) AS "fromAddress", lootex_bytea_text(so.hash) AS hash
         FROM seaport_order so
         JOIN seaport_order_asset nft ON nft.seaport_order_id = so.id AND nft.item_type >= 2
        WHERE so.id IN (:orderIds)
          AND NOT EXISTS (SELECT 1 FROM seaport_order_history h
                           WHERE h.hash = so.hash AND h.chain_id = so.chain_id
                             AND h.category IN ('list', 'offer', 'collection_offer'))`,
      { replacements: { orderIds }, type: QueryTypes.SELECT, transaction },
    )) as {
      chainId: number;
      category: string;
      contractAddress: string;
      tokenId: string;
      amount: string;
      startTime: number;
      endTime: number;
      price: number | null;
      symbol: string | null;
      fromAddress: string;
      hash: string;
    }[];
    if (rows.length === 0) return;
    const usdRate = new Map<string, number>();
    for (const symbol of new Set(rows.map((row) => row.symbol).filter((s): s is string => !!s))) {
      // CurrencyService.getSymbolPrice's key (no currency service in core)
      const cached = await this.cacheService.getCache<{ price?: string }>(
        `symbol-${`${symbol.replace(/^W/i, '')}USD`.toUpperCase()}-price`,
      );
      usdRate.set(symbol, cached?.price ? +cached.price : 0);
    }
    await this.seaportOrderHistoryRepository.bulkCreate(
      rows.map((row) => ({
        contractAddress: row.contractAddress,
        tokenId: row.tokenId,
        chainId: +row.chainId,
        amount: row.amount,
        category: row.category,
        startTime: new Date(Number(row.startTime) * 1000),
        endTime: new Date(Number(row.endTime) * 1000),
        price: row.price ?? 0,
        currencySymbol: row.symbol,
        usdPrice: (row.price ?? 0) * (row.symbol ? usdRate.get(row.symbol) ?? 0 : 0),
        fromAddress: row.fromAddress,
        hash: row.hash,
      })) as any[],
      { transaction },
    );
  }

  /**
   * The label of the orders' list / offer rows in the activity feed
   * (`seaport_order_history.order_status`), as
   * `SeaportOrderHistoryDao.updateOrderHistoryStatus` sets it, but inside the
   * state change's transaction: a filled order stays Fulfilled, a cancelled
   * one is not relabelled Expired.
   */
  private async labelHistory(
    orderIds: string[],
    to: OrderState,
    transaction: Transaction,
  ) {
    const label = {
      [OrderState.FILLED]: OrderStatus.FULFILLED,
      [OrderState.CANCELLED]: OrderStatus.CANCELED,
      [OrderState.EXPIRED]: OrderStatus.EXPIRED,
    }[to];
    if (!label) {
      return;
    }
    const keep = {
      [OrderStatus.FULFILLED]: [],
      [OrderStatus.CANCELED]: [OrderStatus.FULFILLED],
      [OrderStatus.EXPIRED]: [OrderStatus.FULFILLED, OrderStatus.CANCELED],
    }[label];
    await this.sequelize.query(
      `UPDATE seaport_order_history h
          SET order_status = :label, updated_at = now()
         FROM seaport_order o
        WHERE o.id IN (:orderIds)
          AND h.hash = o.hash AND h.chain_id = o.chain_id
          AND h.category IN ('list', 'offer', 'collection_offer')
          AND h.order_status IS DISTINCT FROM :label
          ${keep.length > 0 ? 'AND (h.order_status IS NULL OR h.order_status NOT IN (:keep))' : ''}`,
      { replacements: { label, orderIds, keep }, transaction },
    );
  }

  /**
   * What hangs off a change of state outside its transaction: every "best
   * order" value derived from the set of active orders. Re-derivable: if the
   * process dies before this runs, `OrderTasksService._checkExtraOrder`
   * (every 30 s) recomputes every asset whose stored best listing / offer is
   * not active any more, the collection caches expire on their own, and the
   * collection best offer is re-checked when it is read (G17).
   */
  async afterTransition(orders: TransitionedOrder[], _to: OrderState) {
    await this.refreshDerived(orders.map((order) => order.id));
  }

  /**
   * Recomputes the asset-level best listing / offer of every asset the orders
   * touch and drops the collection-level caches, which are rebuilt from the
   * same query on the next read.
   */
  async refreshDerived(orderIds: string[]) {
    if (orderIds.length === 0) {
      return;
    }
    assertRunActive('refreshDerived');
    const items = (await this.sequelize.query(
      `SELECT DISTINCT soa.asset_id AS "assetId",
              lower(${SOA_TOKEN_TEXT_SQL}) AS token,
              so.chain_id AS "chainId",
              soa.item_type AS "itemType"
         FROM seaport_order_asset soa
         JOIN seaport_order so ON so.id = soa.seaport_order_id
        WHERE so.id IN (:orderIds) AND soa.item_type >= 2`,
      { replacements: { orderIds }, type: QueryTypes.SELECT },
    )) as {
      assetId: string | null;
      token: string;
      chainId: number;
      itemType: number;
    }[];

    for (const assetId of new Set(items.map((item) => item.assetId))) {
      if (assetId) {
        await this.assetExtraDao.refreshBestOrders(assetId);
      }
    }
    const collections = new Map(
      items.map((item) => [`${item.token}:${item.chainId}`, item]),
    );
    for (const [key, item] of collections) {
      // review 7, Y1: cached in the cache store (OrderDao); best effort there
      await this.responseCache?.delCache(`${COLLECTION_BEST_LISTING_KEY}:${key}`);
      await this.responseCache?.delCache(`${COLLECTION_BEST_OFFER_KEY}:${key}`);
      if (items.some((i) => i.token === item.token && i.itemType >= 4)) {
        await this.refreshBestCollectionOffer(item.token, item.chainId);
      }
    }
  }

  /** `collections.best_collection_offer_order_id`, in one statement. */
  async refreshBestCollectionOffer(contractAddress: string, chainId: number) {
    assertRunActive('refreshBestCollectionOffer');
    const [rows] = await this.sequelize.query(
      `UPDATE collections c
          SET best_collection_offer_order_id = (
            SELECT so.id
              FROM seaport_order so
              JOIN seaport_order_asset soa ON soa.seaport_order_id = so.id
             WHERE ${OFFERABLE_SO_SQL}
               AND so.category = 'offer'
               AND so.offer_type = 'Collection'
               AND so.chain_id = c.chain_id
               AND soa.item_type IN (4, 5)
               AND ${SOA_TOKEN_MATCH_SQL}
             ORDER BY ${OFFER_NET_PER_UNIT_SQL} DESC NULLS LAST, so.created_at ASC, so.id ASC
             LIMIT 1)
        WHERE c.chain_id = :chainId AND c.contract_address = :contractAddress
        RETURNING c.slug`,
      {
        replacements: {
          chainId,
          contractAddress: contractAddress.toLowerCase(),
          // the same contract as c.contract_address (index on soa.token)
          ...tokenMatchReplacements(contractAddress),
        },
      },
    );
    for (const { slug } of rows as { slug: string }[]) {
      await this.responseCache?.delCache(`collection:best:collection_offer:${slug}`);
    }
  }

  // ------------------------------------------------------------------
  // Events
  // ------------------------------------------------------------------

  /**
   * An `OrderFulfilled` log of the configured Seaport: the sale rows, the
   * remaining quantity and (when nothing remains) the state change, in one
   * database transaction. Safe to repeat: the rows are unique per chain log,
   * the quantity is Seaport's absolute figure and can only go down.
   */
  async applyFill(
    order: { id: string },
    status: ChainOrderStatus,
    historyRows: Record<string, unknown>[],
  ): Promise<{ isFullyFilled: boolean }> {
    const fullyFilled = isFullyFilled(status);
    let changed: TransitionedOrder[] = [];
    assertRunActive('applyFill');
    await this.sequelize.transaction(async (transaction) => {
      if (historyRows.length > 0) {
        await this.adoptRowsWithoutLogIndex(historyRows, transaction);
        await this.seaportOrderHistoryRepository.bulkCreate(historyRows as any[], {
          ignoreDuplicates: true,
          transaction,
        });
      }
      await this.writeRemaining(order.id, status, transaction);
      if (fullyFilled) {
        changed = await this.transition([order.id], OrderState.FILLED, {
          transaction,
        });
      }
    });
    if (changed.length > 0) {
      await this.afterTransition(changed, OrderState.FILLED);
    }
    return { isFullyFilled: fullyFilled };
  }

  /**
   * Rows written before `log_index` existed carry none. If this log's row is
   * already there in that form, give it its log index instead of inserting a
   * second row for the same sale.
   */
  private async adoptRowsWithoutLogIndex(
    historyRows: Record<string, unknown>[],
    transaction: Transaction,
  ) {
    for (const row of historyRows) {
      if (row.logIndex === undefined || row.logIndex === null) {
        continue;
      }
      await this.sequelize.query(
        `UPDATE seaport_order_history SET log_index = :logIndex
          WHERE id = (
            SELECT id FROM seaport_order_history
             WHERE chain_id = :chainId AND tx_hash = convert_to(:txHash, 'utf8')
               AND hash = convert_to(:hash, 'utf8') AND token_id = :tokenId
               AND category = :category AND log_index IS NULL
             LIMIT 1)
            AND NOT EXISTS (
              SELECT 1 FROM seaport_order_history
               WHERE chain_id = :chainId AND tx_hash = convert_to(:txHash, 'utf8')
                 AND hash = convert_to(:hash, 'utf8') AND token_id = :tokenId
                 AND log_index = :logIndex)`,
        {
          replacements: {
            logIndex: row.logIndex,
            chainId: row.chainId,
            txHash: row.txHash,
            hash: row.hash,
            tokenId: `${row.tokenId}`,
            category: row.category,
          },
          transaction,
        },
      );
    }
  }

  /** `available_amount` of every item: Seaport's figure, never increasing. */
  private async writeRemaining(
    orderId: string,
    status: ChainOrderStatus,
    transaction?: Transaction,
  ) {
    assertRunActive('writeRemaining');
    // The order row first, then its items: the lock order of `revalidate`.
    // One sale reaches both pollers (applyFill here, revalidate after the
    // transfer); items first, as found, deadlocked with it (40P01): a
    // dead-letter row for a healthy sale. Test: fill-lock-order.dbtest.ts.
    await this.sequelize.query(
      `UPDATE seaport_order SET version = version + 1 WHERE id = :orderId`,
      { replacements: { orderId }, transaction },
    );
    const items = (await this.sequelize.query(
      `SELECT id, ${START_AMOUNT_TEXT_SQL} AS "startAmount"
         FROM seaport_order_asset WHERE seaport_order_id = :orderId`,
      { replacements: { orderId }, type: QueryTypes.SELECT, transaction },
    )) as { id: string; startAmount: string }[];
    for (const item of items) {
      await this.sequelize.query(
        `UPDATE seaport_order_asset
            SET available_amount = convert_to(:remaining, 'utf8'), updated_at = now()
          WHERE id = :id
            AND (available_amount IS NULL
                 OR ${AVAILABLE_AMOUNT_UINT_SQL} IS NULL
                 OR ${AVAILABLE_AMOUNT_UINT_SQL} > CAST(:remaining AS numeric))`,
        {
          replacements: {
            id: item.id,
            remaining: remainingAmount(item.startAmount, status),
          },
          transaction,
        },
      );
    }
  }

  /**
   * An `OrderCancelled` log of the configured Seaport. Seaport lets a maker
   * cancel an order that is already completely filled; that order stays
   * filled (decision 6), whichever of the two events is seen first.
   */
  async applyCancel(
    order: {
      id: string;
      hash: string;
      chainId: number;
      exchangeAddress: string;
    },
    // strict (review 8 Z10): PUT orders/sync - never the progress-ahead clamp
    options: { atLeastBlock?: number; strict?: boolean } = {},
  ): Promise<OrderState> {
    // review 6 X2: at or past the log's block when there is one, else at or
    // past the latest block the server has observed
    const at =
      options.atLeastBlock === undefined
        ? atObserved('cancel event without a block')
        : atBlock(options.atLeastBlock, 'cancel event');
    const status = await this.getOrderStatusOnChain(
      order.hash,
      order.chainId,
      order.exchangeAddress,
      options.strict ? strictly(at) : at,
    );
    if (isFullyFilled(status)) {
      await this.applyFill(order, status, []);
      return OrderState.FILLED;
    }
    if (!status.isCancelled) {
      // Seaport does not show this cancel. Never dropped (R12): the caller's
      // checkpoint must not move past it. Without a block to read at, the
      // node may simply be behind: transient, retried until it shows. Read at
      // or after the log's block (the poller), the log contradicts the chain
      // (it was replaced by a reorg): an error of its own, which counts and
      // parks the event where an operator sees it.
      const message = `applyCancel ${order.hash}: Seaport does not report the order cancelled`;
      if (options.atLeastBlock === undefined) {
        throw new TransientError(`${message} (not yet visible on the node)`);
      }
      throw new Error(
        `${message} at a block >= ${options.atLeastBlock} (the log's block): was it replaced by a reorg?`,
      );
    }
    await this.transition([order.id], OrderState.CANCELLED);
    return OrderState.CANCELLED;
  }

  /**
   * `OrderValidated`: Seaport has checked the order's signature on chain. Not
   * a change of state (the statechart does not depend on it); recorded here
   * because this module is the only writer of `seaport_order` rows.
   */
  async markValidated(orderHash: string, chainId: number) {
    assertRunActive('markValidated');
    const [count] = await this.seaportOrderRepository.update(
      { isValidated: true },
      { where: { hash: orderHash, chainId } },
    );
    return count;
  }

  /**
   * T17 (review 3): records what the shape sweep found for the orders it
   * checked: `failing` are marked, the other `checked` ones unmarked (an
   * order fixed by a configuration change is shown again) - except a row
   * flagged legacy_quarantined by a migration, which stays marked (review 5
   * V10). Not a change of
   * state (core/order-state/shape-failing.ts); the derived best orders of the
   * orders whose mark changed are recomputed. Returns the ids whose mark
   * changed.
   */
  async markShapeFailing(checked: string[], failing: string[]): Promise<string[]> {
    if (checked.length === 0) return [];
    assertRunActive('markShapeFailing');
    const failingSet = new Set(failing);
    const changed: string[] = [];
    const mark = async (batch: string[]) => {
      const marked = batch.filter((id) => failingSet.has(id));
      // V10 (review 5): a row a migration quarantined (legacy_quarantined:
      // an impossible counter / salt, a junk address) is never unmarked -
      // it passing the shape check now does not make it an order Seaport
      // can fill (e.g. its exchange_address is junk); it stays hidden
      const [rows] = await this.sequelize.query(
        `UPDATE seaport_order
            SET shape_failing = ((id IN (:marked)) OR legacy_quarantined)
          WHERE id IN (:batch)
            AND shape_failing IS DISTINCT FROM ((id IN (:marked)) OR legacy_quarantined)
        RETURNING id`,
        {
          replacements: {
            batch,
            // IN () is not valid SQL: a uuid no row has
            marked: marked.length > 0 ? marked : ['00000000-0000-0000-0000-000000000000'],
          },
        },
      );
      return (rows as { id: string }[]).map((row) => row.id);
    };
    for (let i = 0; i < checked.length; i += 500) {
      const batch = checked.slice(i, i + 500);
      try {
        changed.push(...(await mark(batch)));
      } catch {
        // U8: one row that can not be written does not hold up the batch;
        // it is reported and skipped, never retried in a loop
        for (const id of batch) {
          try {
            changed.push(...(await mark([id])));
          } catch (error) {
            this.logger.error(
              `markShapeFailing: order ${id} could not be marked, skipped: ${`${(error as Error)?.message ?? error}`.slice(0, 300)}`,
            );
          }
        }
      }
    }
    await this.refreshDerived(changed);
    return changed;
  }

  /**
   * `CounterIncremented(newCounter, offerer)` of the Seaport at
   * `exchangeAddress`: every order the offerer signed on that Seaport with a
   * LOWER counter is void. An order signed with `newCounter` (or higher) is
   * not: the maker may sign it before the poller sees the event (G12,
   * statechart T5, `OrderLifecycle!S8b_CounterCancelsOnlyOlder`).
   *
   * Every row is compared as a number (T8, review 3): the former text filter
   * `counter ~ '^[0-9]+$'` skipped a row stored as "-0" / "+0", which Seaport
   * reads as counter 0, so such an order stayed active after the cancel. A
   * stored counter is the canonical decimal (DTO `IsCanonicalUint256`, CHECK
   * seaport_order_counter_canonical of migration 202612080020); a stored
   * counter that is not a uint (a quarantined legacy row) is skipped, never
   * an error: the start sweep invalidates it (decision 45 / 56; review 6 X8,
   * core/dao/castable.ts).
   */
  async cancelAllOf(
    offerer: string,
    chainId: number,
    event: { newCounter: string; exchangeAddress: string },
  ) {
    const orders = (await this.sequelize.query(
      `SELECT id FROM seaport_order
        WHERE offerer = convert_to(:offerer, 'utf8') AND chain_id = :chainId
          AND ${EXCHANGE_IS_SQL}
          AND ${COUNTER_UINT_SQL} < CAST(:newCounter AS numeric)
          AND status IN (:sources)`,
      {
        replacements: {
          offerer: offerer.toLowerCase(),
          chainId,
          exchangeAddress: event.exchangeAddress.toLowerCase(),
          newCounter: BigInt(event.newCounter).toString(),
          sources: sourcesOf(OrderState.CANCELLED),
        },
        type: QueryTypes.SELECT,
      },
    )) as { id: string }[];
    // U8: one row that can not be written (e.g. a legacy row that violates a
    // NOT VALID CHECK) must not keep the offerer's other orders open: they
    // are cancelled, then the event fails loudly (retried, then parked where
    // an operator sees it), naming the rows
    const { changed, failed } = await this.transitionEach(
      orders.map((order) => order.id),
      OrderState.CANCELLED,
    );
    if (failed.length > 0) {
      throw new Error(
        `cancelAllOf ${offerer.toLowerCase()} counter ${event.newCounter}: ${failed.length} order(s) could not be cancelled: ${failed
          .map((f) => `${f.id} (${f.error})`)
          .join(', ')
          .slice(0, 1000)}`,
      );
    }
    return changed;
  }

  /**
   * U8: `transition` for a batch, then row by row if the batch statement
   * fails, so that one row that can not be written (a legacy value refused
   * by a CHECK, a trigger) does not hold up the others. Returns the orders
   * that changed and those that could not be written (each logged at error
   * level with its id); never retries a failed row.
   */
  async transitionEach(
    orderIds: string[],
    to: OrderState,
  ): Promise<{ changed: TransitionedOrder[]; failed: { id: string; error: string }[] }> {
    try {
      return { changed: await this.transition(orderIds, to), failed: [] };
    } catch (batchError) {
      // review 8 A2: a database that can not be written is not "this row can
      // not be written": it propagates (the caller's event / job is retried)
      rethrowInfrastructure(batchError);
      if (orderIds.length === 1) {
        return { changed: [], failed: [this.reportUnwritable(orderIds[0], to, batchError)] };
      }
    }
    const changed: TransitionedOrder[] = [];
    const failed: { id: string; error: string }[] = [];
    for (const id of orderIds) {
      try {
        changed.push(...(await this.transition([id], to)));
      } catch (error) {
        rethrowInfrastructure(error);
        failed.push(this.reportUnwritable(id, to, error));
      }
    }
    return { changed, failed };
  }

  private reportUnwritable(id: string, to: OrderState, error: unknown) {
    const message = `${(error as Error)?.message ?? error}`.slice(0, 300);
    this.logger.error(
      `order ${id} could not be moved to ${to}, skipped (fix the row; see the database log): ${message}`,
    );
    return { id, error: message };
  }

  /**
   * Review 6 X2 / X17: POST orders records where its creation-time checks
   * read the chain, in the transaction that stores the order:
   * `chain_read_block` (the newest of those reads; every later
   * re-derivation reads at or past it) and `counter_read_block` /
   * `counter_read_block_time` (the block at which the order's counter was
   * current; the counter-ahead settle rule counts chain time from it). Not a
   * change of state.
   */
  async recordCreationReads(
    orderId: string,
    reads: { chainReadBlock: number; counterReadBlock: number; counterReadBlockTime: number },
    transaction: Transaction,
  ) {
    assertRunActive('recordCreationReads');
    await this.sequelize.query(
      `UPDATE seaport_order
          SET chain_read_block = :chainReadBlock,
              counter_read_block = :counterReadBlock,
              counter_read_block_time = :counterReadBlockTime
        WHERE id = :orderId`,
      { replacements: { ...reads, orderId }, transaction },
    );
  }

  /** The maker withdraws orders off chain. Final (decision 1). */
  disable(orderIds: string[]) {
    return this.transition(orderIds, OrderState.DISABLED);
  }

  /**
   * Marks every open order whose end time has passed, in batches until none
   * is left.
   *
   * U8 (review 4): a row that can not be written (e.g. a legacy salt that
   * violates the NOT VALID CHECK of migration 202612080020) is skipped and
   * reported at error level with its id, and not selected again in this
   * run: as found the loop selected the same batch for ever and no order
   * expired any more. Bounded: every pass either moves rows out of the
   * selection or adds them to `skipped`.
   */
  async expireDue(): Promise<number> {
    let total = 0;
    const skipped = new Set<string>();
    const unwritable: string[] = [];
    for (;;) {
      const due = (await this.sequelize.query(
        `SELECT id FROM seaport_order
          WHERE status IN ('active', 'unfunded') AND end_time < :now
            ${skipped.size > 0 ? 'AND id NOT IN (:skipped)' : ''}
          ORDER BY end_time
          LIMIT :limit`,
        {
          replacements: {
            now: Math.floor(Date.now() / 1000),
            limit: this.expiryBatch,
            skipped: [...skipped],
          },
          type: QueryTypes.SELECT,
        },
      )) as { id: string }[];
      if (due.length === 0) {
        if (unwritable.length > 0) {
          this.logger.error(
            `expireDue: ${unwritable.length} order(s) past their end time could not be expired: ${unwritable.slice(0, 50).join(', ')}`,
          );
        }
        return total;
      }
      const ids = due.map((order) => order.id);
      const { changed, failed } = await this.transitionEach(ids, OrderState.EXPIRED);
      total += changed.length;
      unwritable.push(...failed.map((f) => f.id));
      // a row that did not change although it was selected (it failed, or
      // another writer moved it meanwhile) is not selected again
      const moved = new Set(changed.map((order) => order.id));
      for (const id of ids) {
        if (!moved.has(id)) skipped.add(id);
      }
    }
  }

  // ------------------------------------------------------------------
  // Re-deriving an open order's state from the chain
  // ------------------------------------------------------------------

  /**
   * Asks the chain whether an open order can be filled right now and writes
   * the answer. Orders in a closed or final state are left alone. Throws when
   * the chain can not be read, so that a caller with a checkpoint (the
   * pollers) does not move past the event that brought it here.
   *
   * Review 6 X2: `at` (required) is the block the reads must be valid for;
   * the reads are made at a node that has reached the largest of that block,
   * the latest block the server has observed and the block the order's
   * current state was derived from (`chain_read_block`): a node behind it is
   * a TransientError, never a verdict (read-at.ts). A write records the
   * block the reads were made at (`chain_read_block`, never lowered).
   */
  async revalidate(orderId: string, at: DecisionReadAt): Promise<OrderState | null> {
    for (let attempt = 0; attempt < REVALIDATE_ATTEMPTS; attempt++) {
      const order = await this.seaportOrderRepository.findOne({
        where: { id: orderId },
        include: [{ model: SeaportOrderAsset }],
      });
      if (!order) {
        return null;
      }
      const current = order.status as OrderState;
      if (!isOpen(current)) {
        return current;
      }

      const reads = await this.readsOf(orderId);
      // review 7 Y4: one read session (one head, every read pinned to it) at
      // or past the caller's block, the observed block and the order's own
      // last read (X2)
      const session = await this.openReadSession(+order.chainId, at, reads.chainReadBlock);
      const facts = await this.readChainIn(order, session);
      let decided = decideOpenState(order, facts);
      if (decided === null && counterReadIsBehind(order, facts)) {
        // review 5 V1: the counter answered is lower than the order's. A
        // node that is behind, or an order stored with a counter Seaport
        // never had? Settled when the session's block is
        // COUNTER_SETTLE_SECONDS of CHAIN time past the creation-time
        // counter read (review 6 X17): then the answer is final
        // (invalidated when still lower). Converges: a later derivation
        // reads a newer head, which passes that time.
        facts.counterSettled = counterReadIsSettled(
          { counterReadBlockTime: reads.counterReadBlockTime, createdAt: order.createdAt },
          await session.blockTimestamp(),
        );
        decided = decideOpenState(order, facts);
      }
      if (decided === null) {
        // review 4 / decision 37: the node that answered is behind (its
        // counter is lower than the one the order was signed with, at a
        // block before the order could have been signed); never decide from it
        throw new TransientError(
          `revalidate ${orderId}: the RPC node answered counter ${facts.counter}, the order was signed with ${order.counter} (node behind, or the order is younger than ${COUNTER_SETTLE_SECONDS} s of chain time); retried`,
        );
      }
      const target: OrderState = decided;

      // W8 H2.3 (orchestrator default, NOT yet confirmed by the product
      // owner): nothing changed - same state, and no item whose stored
      // remaining quantity Seaport's figure would lower (writeRemaining only
      // ever lowers it) - so nothing is written: no version bump, no
      // transaction (a self-loop of T9). Safe: the version only protects a
      // write from an older read, and there is no write.
      const unchanged =
        target === current &&
        (order.SeaportOrderAssets ?? []).every(
          (item) =>
            item.availableAmount !== null &&
            item.availableAmount !== undefined &&
            new BigNumber(item.availableAmount).isFinite() &&
            new BigNumber(item.availableAmount).lte(
              remainingAmount(item.startAmount, facts.status),
            ),
        );
      // Open item of review 6 (X17 for rows stored before 0089): a row
      // without its creation-time counter read gets one from the first
      // derivation that finds its counter current - the block of this
      // session and its timestamp (the settle rule then counts chain time
      // from it instead of created_at). Once per such row; never
      // overwrites (COALESCE), never lowers chain_read_block.
      const backfill =
        reads.counterReadBlockTime === null && isOpen(target) && new BigNumber(facts.counter).eq(order.counter)
          ? { counterReadBlock: session.block, counterReadBlockTime: await session.blockTimestamp() }
          : null;
      if (unchanged) {
        if (backfill) {
          assertRunActive('revalidate: counter read backfill');
          await this.sequelize.query(
            `UPDATE seaport_order
                SET counter_read_block = COALESCE(counter_read_block, :counterReadBlock),
                    counter_read_block_time = COALESCE(counter_read_block_time, :counterReadBlockTime)
              WHERE id = :orderId AND counter_read_block_time IS NULL`,
            { replacements: { orderId, ...backfill } },
          );
        }
        return target;
      }

      assertRunActive('revalidate');
      const written = await this.sequelize.transaction(async (transaction) => {
        // Claim the version first: if anything was written since the row was
        // read, this chain read may be older than that write. The block the
        // reads were made at (the session's block) is recorded: a later
        // re-derivation never decides from an older read (X2).
        const [claimed] = await this.sequelize.query(
          `UPDATE seaport_order
              SET version = version + 1,
                  chain_read_block = GREATEST(COALESCE(chain_read_block, 0), :readBlock),
                  counter_read_block = COALESCE(counter_read_block, :counterReadBlock),
                  counter_read_block_time = COALESCE(counter_read_block_time, :counterReadBlockTime)
            WHERE id = :orderId AND version = :version AND status = :current
            RETURNING id`,
          {
            replacements: {
              orderId,
              version: order.version,
              current,
              readBlock: facts.readBlock ?? session.block,
              counterReadBlock: backfill?.counterReadBlock ?? null,
              counterReadBlockTime: backfill?.counterReadBlockTime ?? null,
            },
            transaction,
          },
        );
        if (claimed.length !== 1) {
          return null;
        }
        await this.writeRemaining(orderId, facts.status, transaction);
        return target === current
          ? []
          : this.transition([orderId], target, { transaction });
      });
      if (written === null) {
        continue;
      }
      if (written.length > 0) {
        await this.afterTransition(written, target);
      }
      return target;
    }
    this.logger.warn(
      `revalidate ${orderId}: the order kept changing, left to the other writer`,
    );
    return null;
  }

  /**
   * Review 8 Z6: how many OPEN `unfunded` orders `offerer` has (the per-maker
   * cap of POST orders, MAX_OPEN_UNFUNDED_PER_MAKER). Reads the state, not
   * fillable orders (an exemption of core/dao/offerable-order.spec.ts).
   */
  async countOpenUnfundedOf(offerer: string): Promise<number> {
    const [row] = (await this.sequelize.query(
      `SELECT count(*)::int AS n FROM seaport_order
        WHERE ${OFFERER_IS_SQL} AND status = 'unfunded'`,
      { replacements: { offerer: `${offerer}`.toLowerCase() }, type: QueryTypes.SELECT },
    )) as { n: number }[];
    return Number(row?.n ?? 0);
  }

  /**
   * Review 9 S1: how many OPEN (active / unfunded) orders `maker` has of one
   * category whose NFT item is (`token`, `identifier`) - the per (maker,
   * asset, side) cap of POST orders (MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE).
   * Reads the state, not fillable orders.
   */
  async countOpenOrdersOfMakerAsset(group: {
    maker: string;
    category: string;
    token: string;
    identifier: string;
  }): Promise<number> {
    const [row] = (await this.sequelize.query(
      `SELECT count(*)::int AS n FROM seaport_order so
        WHERE ${SO_OFFERER_IS_SQL} AND so.status IN ('active', 'unfunded')
          AND so.category = CAST(:category AS seaport_order_category)
          AND EXISTS (SELECT 1 FROM seaport_order_asset soa
                       WHERE soa.seaport_order_id = so.id AND soa.item_type >= 2
                         AND ${SOA_TOKEN_IS_SQL}
                         AND ${SOA_IDENTIFIER_UINT_SQL} = CAST(:identifier AS numeric))`,
      {
        replacements: {
          offerer: `${group.maker}`.toLowerCase(),
          category: group.category,
          token: `${group.token}`.toLowerCase(),
          identifier: `${group.identifier}`,
        },
        type: QueryTypes.SELECT,
      },
    )) as { n: number }[];
    return Number(row?.n ?? 0);
  }

  /**
   * `revalidate`, at most once per `ttlSeconds` for an order (read paths).
   * A read path knows no block of its own: the reads are made at or past the
   * latest block the server has observed and the order's own last read.
   */
  async revalidateThrottled(orderId: string, ttlSeconds = 15) {
    if (
      !(await this.cacheService.setIfAbsent(
        `order:revalidate:${orderId}`,
        ttlSeconds,
      ))
    ) {
      return null;
    }
    return this.revalidate(orderId, atObserved('read path'));
  }

  /**
   * After a transfer of the asset's token: re-derives every open listing of
   * it (optionally only those of the given makers).
   *
   * Review 5 V1 (orchestrator default, NOT yet confirmed by the product
   * owner): these are SIDE effects of the event that brought the caller
   * here (a transfer, a fill), never the event itself. One listing that
   * can not be re-derived (a chain read that fails for that order only, a
   * row that can not be written) must not hold a poller in front of the
   * event: each order is re-derived on its own, a failure is recorded where
   * an operator sees it (`recordRevalidationFailure`: poller_dead_letter,
   * retried by the next rounds, parked after the attempt limit) and the
   * other listings are still re-derived. Only when the failure can not even
   * be recorded does this throw (the event is retried: the safe direction).
   * Model: specs/PollerProgress.tla "isolateReval", S7h,
   * L_SideStuckDoesNotStall.
   *
   * Review 6 X2: `at` (required) is the block of the event (pollers, PUT
   * orders/sync) or `atObserved` (read paths): every owner / balance /
   * approval / counter read of the re-derivation is made at or past it, so
   * a node that has not seen the transfer answers "behind" (transient,
   * recorded with that block and retried at it), never "the seller still
   * owns it". Model: OrderLifecycle "pinnedReads".
   */
  async revalidateListingsOfAsset(
    assetId: string,
    offerers: string[] | undefined,
    readPath: { max: number } | undefined,
    at: DecisionReadAt,
  ): Promise<{ failed: { id: string; error: string }[] }> {
    const failed: { id: string; error: string }[] = [];
    const context = { blockNumber: namedBlock(at) };
    // review 9 S1: inside a poller round the side work of one event is
    // bounded (count, time; and the round's total); the rest is deferred to
    // the persisted retry path, so no set of stored orders can hold the
    // poller in front of the event. Outside a round: unbounded (as before).
    const budget = readPath ? undefined : sideBudgetForEvent();
    const orderIds = await this.openListingsOfAsset(assetId, offerers, readPath?.max);
    for (let i = 0; i < orderIds.length; i++) {
      const orderId = orderIds[i];
      // review 9 S1 (iii): a run the watchdog abandoned stops HERE, before
      // each order - a re-derivation that changes nothing writes nothing,
      // so a check only before writes never fired
      assertRunActive('side re-derivation');
      if (budget && !budget.take()) {
        const rest = orderIds.slice(i);
        await budget.defer(rest, context);
        this.logger.warn(
          `revalidate listings of asset ${assetId}: side re-derivation budget of this event / round used; ${rest.length} order(s) deferred to the retry path`,
        );
        break;
      }
      const startedAt = Date.now();
      try {
        if (readPath) {
          await this.revalidateThrottled(orderId);
        } else {
          await this.revalidate(orderId, at);
        }
      } catch (error) {
        if (error instanceof JobLockLostError) throw error;
        const message = redactUrls(`${(error as Error)?.message ?? error}`).slice(0, 300);
        failed.push({ id: orderId, error: message });
        // inside a poller round: recorded (poller_dead_letter) and retried;
        // elsewhere (an API request, a GET): only logged, nothing written
        if (!(await reportSideFailure(orderId, error, context))) {
          this.logger.warn(`revalidate ${orderId}: not re-derived now (not in a poller round, not recorded): ${message}`);
        }
      } finally {
        budget?.done(Date.now() - startedAt);
      }
    }
    return { failed };
  }

  /**
   * Review 9 S1: side re-derivations that did not fit the budget of their
   * event are recorded for the retry path (`retryFailedRevalidations`):
   * poller_dead_letter 'order-revalidate', status retrying, due now, no
   * attempt and no transient failure counted (a deferral is not a failure);
   * a row already parked stays parked. Throws when it can not be recorded
   * (the event is retried).
   */
  async deferRevalidations(orderIds: string[], context: { blockNumber: number }): Promise<void> {
    if (orderIds.length === 0) return;
    if (!this.pollerDeadLetterDao) {
      throw new Error(`${orderIds.length} side re-derivation(s) deferred and there is no dead-letter store to record them`);
    }
    assertRunActive('defer side re-derivations');
    const rows = (await this.sequelize.query(
      `SELECT id::text AS id, chain_id AS "chainId" FROM seaport_order WHERE id IN (:orderIds)`,
      { replacements: { orderIds }, type: QueryTypes.SELECT },
    )) as { id: string; chainId: number }[];
    for (const row of rows) {
      await this.pollerDeadLetterDao.defer(REVALIDATE_DEAD_LETTER, Number(row.chainId), {
        key: row.id,
        blockNumber: context.blockNumber,
        payload: { orderId: row.id },
        item: row.id,
      });
    }
  }

  /**
   * Review 5 V1: one order's side re-derivation failed. Logged at error
   * level and recorded in poller_dead_letter (`REVALIDATE_DEAD_LETTER`, key
   * = order id, block = the block its reads must be valid for) so that the
   * Seaport poller retries it at that block (transient: for as long as it
   * takes, reported STALLED after the alert limit; otherwise parked after
   * EVENT_POLLER_MAX_ATTEMPTS) and an operator sees it. Review 6 X18: once
   * parked, the order is not offerable (core/dao/poller-dead-letter-dao.ts
   * `revalidationParkedSql`, part of the offerable definition) until the
   * row is resolved; its derived best values are recomputed both times.
   * Throws when it can not be recorded.
   */
  async recordRevalidationFailure(
    orderId: string,
    error: unknown,
    context: { blockNumber: number },
  ): Promise<{ id: string; error: string }> {
    const message = redactUrls(`${(error as Error)?.message ?? error}`).slice(0, 1000);
    const transient = isTransientError(error);
    this.logger.error(
      `revalidate ${orderId}: could not be re-derived (${transient ? 'transient' : 'deterministic'}); recorded for retry, the event goes on: ${message}`,
    );
    if (!this.pollerDeadLetterDao) {
      throw Object.assign(
        new Error(`revalidate ${orderId} failed and there is no dead-letter store to record it: ${message}`),
        { cause: error },
      );
    }
    const [row] = (await this.sequelize.query(
      `SELECT chain_id AS "chainId" FROM seaport_order WHERE id = :orderId`,
      { replacements: { orderId }, type: QueryTypes.SELECT },
    )) as { chainId: number }[];
    if (!row) return { id: orderId, error: message };
    const event: PollerEvent<string> = {
      key: orderId,
      blockNumber: context.blockNumber,
      payload: { orderId },
      item: orderId,
    };
    const recorded = await this.pollerDeadLetterDao
      .storeFor(REVALIDATE_DEAD_LETTER, Number(row.chainId))
      .recordFailure(event, message, { transient });
    if (recorded?.status === 'parked') {
      // X18: hidden from now on (the offerable definition looks at the row)
      await this.refreshDerived([orderId]);
    }
    return { id: orderId, error: message };
  }

  /** contract -> until when (ms) its side re-derivations are not retried (X16) */
  private readonly retryBreaker = new Map<string, number>();

  /**
   * Review 5 V1: re-derives the orders whose side re-derivation failed
   * earlier (`recordRevalidationFailure`) and are due again. Same rules as
   * a poller event (common/utils/poller-retry.ts `applyRound`): resolved
   * when it succeeds, a transient failure is retried for ever (STALLED
   * after the alert limit), a deterministic one parks the row after the
   * attempt limit; an operator re-queues a parked row as any other.
   *
   * Review 6:
   *  - X2: each order is re-derived at the block stored with its row (the
   *    event's block), never at an unpinned head;
   *  - X16: run by the Seaport poller AFTER its event range (never in front
   *    of it), under a budget per round - at most `maxRows` rows and
   *    `budgetMs` of time, each row cut off after `rowTimeoutMs` (a
   *    TransientError: retried later) - and a circuit breaker per NFT
   *    contract: a row cut off by the timeout opens its contract's breaker
   *    for `breakerOpenMs`, and the rows of that contract are not tried
   *    while it is open (they stay due, reported in the log). A hostile
   *    contract whose reads never answer can not use up the poller's
   *    rounds. Model: PollerProgress "retryAfterRange".
   *  - X18: a row parked here hides its order; a row resolved shows it again
   *    (derived best values recomputed).
   */
  async retryFailedRevalidations(
    chainId: number,
    options: {
      // limits the retry to those orders (tests, an operator)
      orderIds?: string[];
      maxRows?: number;
      budgetMs?: number;
      rowTimeoutMs?: number;
      breakerOpenMs?: number;
    } = {},
  ): Promise<number> {
    if (!this.pollerDeadLetterDao) return 0;
    const maxRows = options.maxRows ?? REVAL_RETRY_MAX_ROWS;
    const budgetMs = options.budgetMs ?? REVAL_RETRY_BUDGET_MS;
    const rowTimeoutMs = options.rowTimeoutMs ?? REVAL_RETRY_ROW_TIMEOUT_MS;
    const breakerOpenMs = options.breakerOpenMs ?? REVAL_RETRY_BREAKER_OPEN_MS;
    const due = (
      await this.pollerDeadLetterDao.requeued(REVALIDATE_DEAD_LETTER, chainId, Number.MAX_SAFE_INTEGER)
    ).filter((row) => !options.orderIds || options.orderIds.includes(row.eventKey));
    if (due.length === 0) return 0;
    const orderIdOf = (row: (typeof due)[number]) =>
      `${(row.payload as { orderId?: string })?.orderId ?? row.eventKey}`;
    const contracts = await this.nftContractsOf(chainId, due.map(orderIdOf));
    // a breaker opened by a row of this round counts for the rows after it
    const open = (orderId: string) =>
      (contracts.get(orderId) ?? []).filter(
        (c) => (this.retryBreaker.get(`${chainId}:${c}`) ?? 0) > Date.now(),
      );
    const store = this.pollerDeadLetterDao.storeFor(REVALIDATE_DEAD_LETTER, chainId);
    const started = Date.now();
    let applied = 0;
    const touched: string[] = [];
    const deferred = new Map<string, number>();
    for (const row of due) {
      const orderId = orderIdOf(row);
      const broken = open(orderId);
      if (broken.length > 0) {
        for (const c of broken) deferred.set(c, (deferred.get(c) ?? 0) + 1);
        continue;
      }
      if (touched.length >= maxRows) break;
      if (Date.now() - started >= budgetMs) {
        this.logger.warn(
          `order revalidation retry (chain ${chainId}): time budget ${budgetMs} ms used; the rest is left for the next round`,
        );
        break;
      }
      touched.push(orderId);
      const event: PollerEvent<string> = {
        key: row.eventKey,
        blockNumber: row.blockNumber,
        payload: row.payload,
        item: orderId,
      };
      const result = await applyRound(
        [event],
        async (e) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new RetryTimeoutError(`revalidate ${e.item}: no answer within ${rowTimeoutMs} ms (retry budget); retried later`)),
              rowTimeoutMs,
            );
            (timer as { unref?: () => void }).unref?.();
          });
          try {
            await Promise.race([
              this.revalidate(e.item, atBlock(Math.max(0, e.blockNumber), 'retry of a failed side re-derivation')),
              timeout,
            ]);
          } catch (error) {
            if (error instanceof RetryTimeoutError) {
              for (const contract of contracts.get(e.item) ?? []) {
                this.retryBreaker.set(`${chainId}:${contract}`, Date.now() + breakerOpenMs);
              }
              this.logger.error(
                `order revalidation retry (chain ${chainId}): ${error.message}; circuit breaker opened for ${breakerOpenMs} ms on ${(contracts.get(e.item) ?? []).join(', ') || 'its contract'}`,
              );
            }
            throw error;
          } finally {
            clearTimeout(timer);
          }
        },
        store,
        { concurrency: 1, logger: this.logger, label: `order revalidation retry (chain ${chainId})` },
      );
      applied += result.applied.length;
    }
    if (deferred.size > 0) {
      this.logger.warn(
        `order revalidation retry (chain ${chainId}): circuit breaker open, row(s) deferred: ${[...deferred]
          .map(([c, n]) => `${c} (${n})`)
          .join(', ')}`,
      );
    }
    // X18: a parked row hides its order, a resolved one shows it again
    if (touched.length > 0) {
      await this.refreshDerived(touched);
    }
    return applied;
  }

  /** The NFT contracts (offer side) of the orders, lower case, per order id. */
  private async nftContractsOf(chainId: number, orderIds: string[]) {
    const contracts = new Map<string, string[]>();
    if (orderIds.length === 0) return contracts;
    const rows = (await this.sequelize.query(
      `SELECT DISTINCT soa.seaport_order_id AS "orderId", lower(${SOA_TOKEN_TEXT_SQL}) AS token
         FROM seaport_order_asset soa
         JOIN seaport_order so ON so.id = soa.seaport_order_id
        WHERE soa.seaport_order_id IN (:orderIds) AND so.chain_id = :chainId AND soa.item_type >= 2`,
      { replacements: { orderIds, chainId }, type: QueryTypes.SELECT },
    )) as { orderId: string; token: string }[];
    for (const row of rows) {
      contracts.set(row.orderId, [...(contracts.get(row.orderId) ?? []), row.token]);
    }
    return contracts;
  }

  /**
   * Review 5 / review 6 (product defaults recorded in decisions.md): open
   * orders a migration quarantined (`legacy_quarantined`) because Seaport
   * can never fill them are invalidated - statechart T13c, the open ->
   * invalidated edge of T7 / T13 / T13b - not merely hidden:
   *  - migration 202612080042: a counter or salt that is not a uint256
   *    Seaport could have signed (the T8 rule);
   *  - migration 202612080043 (review 6): an address of the order that is not
   *    an address (offerer, zone, Seaport; the token or recipient of an item)
   *    - Seaport can not execute such an order either.
   * Once, at every start (OrderShapeSweepService), idempotent: only open rows
   * are looked at. A row quarantined for another reason keeps its state and
   * stays hidden (shape_failing, never unmarked: V10). Returns the ids moved.
   */
  async invalidateQuarantinedOrders(options: { orderIds?: string[] } = {}): Promise<string[]> {
    if (options.orderIds?.length === 0) return [];
    const rows = (await this.sequelize.query(
      `SELECT so.id, so.counter, lootex_bytea_text(so.salt) AS salt,
              ${JUNK_ADDRESS_SQL} AS "junkAddress"
         FROM seaport_order so
        WHERE so.legacy_quarantined AND so.status IN ('active', 'unfunded')
          ${options.orderIds ? 'AND so.id IN (:orderIds)' : ''}`,
      { replacements: { orderIds: options.orderIds ?? null }, type: QueryTypes.SELECT },
    )) as { id: string; counter: string | null; salt: string | null; junkAddress: boolean }[];
    const impossible = rows
      .filter(
        (row) =>
          !isCanonicalUint256Decimal(row.counter) || !isUint256Salt(row.salt) || row.junkAddress,
      )
      .map((row) => row.id);
    if (impossible.length === 0) return [];
    const { changed, failed } = await this.transitionEach(impossible, OrderState.INVALIDATED);
    this.logger.warn(
      `quarantined orders (migrations 202612080042 / 202612080043: a counter / salt / address no Seaport order can carry): ${changed.length} invalidated${failed.length > 0 ? `, ${failed.length} could not be written` : ''}`,
    );
    return changed.map((order) => order.id);
  }

  /**
   * Review 5 V1 (orchestrator default, NOT yet confirmed by the product
   * owner): the start-up check of open orders whose stored counter is above
   * their maker's counter on chain (legacy rows: the code before review 4
   * did not check the counter). Per maker and Seaport (orders with counter
   * 0 can not be ahead and are not read) the counter is read once at the
   * head of a node at or past the latest block the server has observed
   * (review 6 X2); an order is invalidated when that block is settled for
   * it (`counterReadIsSettled`, chain time only: review 6 X17) and the
   * counter is still lower - Seaport refuses the order. A maker whose counter
   * can not be read is checked at the next start (or when the order is
   * re-derived). Aborts, changing nothing, when more than
   * ORDER_SHAPE_SWEEP_MAX_SHARE of the open orders would be invalidated (a
   * wrong RPC / chain is likelier than that many bad orders). Model:
   * OrderLifecycle `AheadSweep`.
   */
  async invalidateCounterAhead(
    chainId: number,
    // `orderIds` limits the check to those orders (tests, an operator);
    // `maxShare` defaults to ORDER_SHAPE_SWEEP_MAX_SHARE
    options: { orderIds?: string[]; maxShare?: number } = {},
  ): Promise<{ invalidated: string[]; aborted?: string }> {
    if (options.orderIds?.length === 0) return { invalidated: [] };
    const [{ open }] = (await this.sequelize.query(
      `SELECT count(*)::int AS open FROM seaport_order
        WHERE chain_id = :chainId AND status IN ('active', 'unfunded') ${options.orderIds ? 'AND id IN (:orderIds)' : ''}`,
      { replacements: { chainId, orderIds: options.orderIds ?? null }, type: QueryTypes.SELECT },
    )) as { open: number }[];
    const rows = (await this.sequelize.query(
      `SELECT id, ${OFFERER_TEXT_SQL} AS offerer,
              ${EXCHANGE_TEXT_SQL} AS "exchangeAddress",
              counter, created_at AS "createdAt",
              counter_read_block_time AS "counterReadBlockTime",
              chain_read_block AS "chainReadBlock"
         FROM seaport_order
        WHERE chain_id = :chainId AND status IN ('active', 'unfunded')
          AND NOT legacy_quarantined AND counter <> '0' ${options.orderIds ? 'AND id IN (:orderIds)' : ''}`,
      { replacements: { chainId, orderIds: options.orderIds ?? null }, type: QueryTypes.SELECT },
    )) as {
      id: string;
      offerer: string;
      exchangeAddress: string;
      counter: string;
      createdAt: string;
      counterReadBlockTime: string | null;
      chainReadBlock: string | null;
    }[];
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = `${row.offerer}`.toLowerCase() + ':' + `${row.exchangeAddress}`.toLowerCase();
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const ahead: string[] = [];
    for (const orders of groups.values()) {
      const { offerer, exchangeAddress } = orders[0];
      // at or past every order's own last read and the observed block
      const floor = Math.max(...orders.map((order) => Number(order.chainReadBlock ?? 0)));
      let read: { counter: string; block: number; blockTimestamp: number };
      try {
        read = await this.getCounterAt(
          offerer,
          chainId,
          exchangeAddress,
          atBlock(Number.isSafeInteger(floor) ? floor : 0, 'start-up counter check'),
        );
      } catch (error) {
        this.logger.warn(
          `counter check: ${offerer} on ${exchangeAddress} not read now (${redactUrls(`${(error as Error)?.message ?? error}`).slice(0, 300)}); checked at the next start`,
        );
        continue;
      }
      for (const order of orders) {
        if (
          isCanonicalUint256Decimal(order.counter) &&
          BigInt(order.counter) > BigInt(read.counter) &&
          counterReadIsSettled(order, read.blockTimestamp)
        ) {
          ahead.push(order.id);
        }
      }
    }
    if (ahead.length === 0) return { invalidated: [] };
    const maxShare = options.maxShare ?? env.orderShapeSweepMaxShare();
    if (open > 0 && ahead.length / open > maxShare) {
      const aborted = `${ahead.length} of ${open} open orders carry a counter above their maker's on chain: more than ORDER_SHAPE_SWEEP_MAX_SHARE ${maxShare}; nothing invalidated (check the RPC endpoint / chain)`;
      this.logger.error(`counter check ABORTED: ${aborted}`);
      return { invalidated: [], aborted };
    }
    const { changed, failed } = await this.transitionEach(ahead, OrderState.INVALIDATED);
    this.logger.warn(
      `counter check: ${changed.length} open order(s) carry a counter above their maker's counter on chain (Seaport refuses them): invalidated${failed.length > 0 ? `; ${failed.length} could not be written` : ''}`,
    );
    return { invalidated: changed.map((order) => order.id) };
  }

  private async openListingsOfAsset(
    assetId: string,
    offerers?: string[],
    max?: number,
  ): Promise<string[]> {
    const rows = (await this.sequelize.query(
      `SELECT so.id
         FROM seaport_order so
        WHERE so.id IN (SELECT soa.seaport_order_id FROM seaport_order_asset soa
                         WHERE soa.asset_id = :assetId AND soa.side = 0)
          AND so.status IN ('active', 'unfunded')
          ${offerers?.length ? AND_SO_OFFERER_IN_SQL : ''}
        ORDER BY so.per_price ASC NULLS LAST, so.id ASC
        ${max === undefined ? '' : 'LIMIT :max'}`,
      {
        replacements: {
          assetId,
          offerers: offerers?.map((offerer) => offerer.toLowerCase()) ?? [],
          max: max ?? null,
        },
        type: QueryTypes.SELECT,
      },
    )) as { id: string }[];
    return rows.map((row) => row.id);
  }

  // ------------------------------------------------------------------
  // Chain reads
  // ------------------------------------------------------------------

  /** per chain: the observed block and when it was read (ms) */
  private readonly observedCache = new Map<number, { block: number; readAt: number }>();

  /**
   * Review 6 X2: the latest block the server has observed on a chain: the
   * highest progress its pollers saved (Seaport: poller_progress; NFT
   * transfers: the poller_progress_project rows of its projects - not the
   * whitelist range-sync checkpoints, whose number is a token id). Those
   * blocks are behind the head by the pollers' confirmation margin, so a
   * working node has them; a node that has not is behind. Cached for
   * OBSERVED_BLOCK_CACHE_MS. A database that can not be read is thrown
   * (a database outage is transient).
   */
  async observedBlock(chainId: number): Promise<number> {
    const cached = this.observedCache.get(chainId);
    if (cached && Date.now() - cached.readAt < OBSERVED_BLOCK_CACHE_MS) {
      return cached.block;
    }
    const [row] = (await this.sequelize.query(
      `SELECT GREATEST(
                COALESCE((SELECT max(last_polled_block) FROM poller_progress
                           WHERE chain_id = :chainId), 0),
                COALESCE((SELECT max(last_polled_block) FROM poller_progress_project
                           WHERE chain_id = :chainId
                             AND NOT starts_with(project_name, 'NFT_RangeSync_')
                             AND NOT starts_with(project_name, 'NFT_Scanned_')), 0)
              )::bigint AS block`,
      { replacements: { chainId }, type: QueryTypes.SELECT },
    )) as { block: string | number }[];
    const block = Number(row?.block ?? 0);
    const value = Number.isSafeInteger(block) && block > 0 ? block : 0;
    this.observedCache.set(chainId, { block: value, readAt: Date.now() });
    return value;
  }

  /**
   * The block a decision read must be valid for (read-at.ts): the block
   * the caller names, the latest observed one and `floor` (the order's own
   * last read), whichever is highest.
   */
  async requiredBlock(chainId: number, at: DecisionReadAt, floor?: number | null): Promise<number> {
    const own = Number(floor ?? 0);
    return Math.max(
      namedBlock(at),
      Number.isSafeInteger(own) ? own : 0,
      await this.observedBlock(chainId),
    );
  }

  /**
   * X2 / X17: the blocks recorded on the order row (raw columns; the
   * entity does not map them): the block its current state was derived from
   * and the timestamp of the block of its creation-time counter read.
   */
  private async readsOf(orderId: string): Promise<{
    chainReadBlock: number | null;
    counterReadBlockTime: number | null;
  }> {
    const [row] = (await this.sequelize.query(
      `SELECT chain_read_block AS "chainReadBlock",
              counter_read_block_time AS "counterReadBlockTime"
         FROM seaport_order WHERE id = :orderId`,
      { replacements: { orderId }, type: QueryTypes.SELECT },
    )) as { chainReadBlock: string | null; counterReadBlockTime: string | null }[];
    const num = (value: string | null | undefined) =>
      value === null || value === undefined ? null : Number(value);
    return {
      chainReadBlock: num(row?.chainReadBlock),
      counterReadBlockTime: num(row?.counterReadBlockTime),
    };
  }

  /**
   * Review 7 Y4 / Y6: opens the read session of one derivation. The head is
   * read ONCE (eth_blockNumber, retried with jittered backoff, the RPC index
   * rotated after a failure) until a node answers a head at or past the
   * required block; every read of the derivation is then pinned to that
   * block (`ReadSession.call`). As found every read asked for the head again
   * and pinned its call to that head, with immediate retries: behind a
   * load-balanced endpoint whose backends are a block apart, the call kept
   * landing on the backend that lacked the block (POST orders 503, failed
   * re-derivations), and one derivation read several blocks.
   *
   * The required block (read-at.ts) is the largest of the block the caller
   * names, `floor` (the order's own last read) and the latest block the
   * server has observed (the pollers' saved progress). Y6: when every head
   * is below the saved progress but at or past the other two, for
   * OBSERVED_AHEAD_CLAMP_MS in a row (re-forked dev chain, a future
   * EVENT_POLLER_START_BLOCK, a stale progress row), the saved progress is
   * logged at error level and the observed part is clamped to the highest
   * head seen - never the caller's block or the order's floor. Below that
   * time it is "node behind" (transient). Model: specs/ReadSession.tla
   * (`oneHead`, `clampStale`).
   */
  async openReadSession(
    chainId: number,
    at: DecisionReadAt,
    floor?: number | null,
  ): Promise<ReadSession> {
    const own = Number(floor ?? 0);
    const hard = Math.max(namedBlock(at), Number.isSafeInteger(own) ? own : 0);
    const observed = await this.observedBlock(chainId);
    const required = Math.max(hard, observed);
    let best = -1;
    let lastError: unknown;
    for (let attempt = 0; attempt < HEAD_ATTEMPTS; attempt++) {
      await readPause(attempt);
      try {
        const provider = this.rpcHandlerService.createStaticJsonRpcProvider(chainId);
        const head = Number(
          await rpcRequest('eth_blockNumber', () => provider.getBlockNumber(), RPC_TIMEOUT_MS),
        );
        if (Number.isSafeInteger(head)) best = Math.max(best, head);
        if (head >= observed) aheadSince.delete(chainId);
        if (head >= required) return new ReadSession(this, chainId, head, at.reason);
        lastError = new TransientError(
          `RPC node is behind: at block ${head}, the read must be valid for block ${required} (${at.reason})`,
        );
      } catch (error) {
        lastError = error;
      }
      this.rpcHandlerService.switchRpcIndex(chainId);
    }
    if (best >= hard && best < observed) {
      // every head answered is below the saved poller progress, at or past
      // what the caller and the order need. Z10: part of the current lag only
      // if the previous such session was within the continuity window.
      const now = Date.now();
      const previous = aheadSince.get(chainId);
      const lag =
        previous && now - previous.last <= OBSERVED_AHEAD_CONTINUITY_MS
          ? { since: previous.since, last: now }
          : { since: now, last: now };
      aheadSince.set(chainId, lag);
      const since = lag.since;
      // Z10: never for a creation-time or sync decision (read-at.ts `strictly`)
      if (!at.strict && now - since >= OBSERVED_AHEAD_CLAMP_MS) {
        this.logger.error(
          `chain ${chainId}: the saved poller progress (block ${observed}) is above every head the RPC endpoint answered (highest ${best}) for ${Math.round((Date.now() - since) / 1000)} s - re-forked chain, a future EVENT_POLLER_START_BLOCK or a stale progress row? Decision reads use block ${best} for the observed part until a head reaches ${observed} (the caller's block and the order's own last read are never lowered)`,
        );
        return new ReadSession(this, chainId, best, at.reason);
      }
    }
    // transient by its cause (a node behind, a node failure)
    throw Object.assign(
      new Error(
        `chain head not read (${at.reason}): ${redactUrls(`${(lastError as Error)?.message ?? lastError}`).slice(0, 300)}`,
      ),
      { cause: isTransientError(lastError) ? lastError : new TransientError(`${(lastError as Error)?.message ?? lastError}`) },
    );
  }

  /**
   * One eth_call pinned to `block`, retried with jittered backoff (the RPC
   * index rotated) while a node can not answer it - a backend that has not
   * got the block answers "header not found": transient, never a value. A
   * revert is the contract's answer and is thrown at once (Y9: as found the
   * call was retried at another node and the LAST error decided, so a
   * node error after a revert turned a burned token into "transient").
   */
  async pinnedCall(
    chainId: number,
    block: number,
    to: string,
    abi: ethers.utils.Interface,
    method: string,
    args: unknown[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any> {
    let lastError: unknown;
    for (let attempt = 0; attempt < CALL_ATTEMPTS; attempt++) {
      await readPause(attempt);
      try {
        const provider = this.rpcHandlerService.createStaticJsonRpcProvider(chainId);
        const contract = new ethers.Contract(to, abi, provider);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return await rpcRequest<any>(
          `eth_call ${method} on ${to} at block ${block}`,
          () => contract[method](...args, { blockTag: block }),
          RPC_TIMEOUT_MS,
        );
      } catch (error) {
        if (OrderStateService.isRevert(error)) throw error;
        lastError = error;
        this.rpcHandlerService.switchRpcIndex(chainId);
      }
    }
    throw Object.assign(
      new TransientError(
        `chain read ${method} on ${to} at block ${block} failed: ${redactUrls(`${(lastError as Error)?.message ?? lastError}`).slice(0, 300)}`,
      ),
      { cause: lastError },
    );
  }

  /** The timestamp of `block` (eth_getBlockByNumber), retried like a call. */
  async blockTimestamp(chainId: number, block: number): Promise<number> {
    let lastError: unknown;
    for (let attempt = 0; attempt < CALL_ATTEMPTS; attempt++) {
      await readPause(attempt);
      try {
        const provider = this.rpcHandlerService.createStaticJsonRpcProvider(chainId);
        const header = await rpcRequest(
          `eth_getBlockByNumber ${block}`,
          () => provider.getBlock(block),
          RPC_TIMEOUT_MS,
        );
        if (header && Number.isFinite(Number(header.timestamp))) return Number(header.timestamp);
        lastError = new TransientError(`eth_getBlockByNumber ${block}: no block (node behind)`);
      } catch (error) {
        lastError = error;
      }
      this.rpcHandlerService.switchRpcIndex(chainId);
    }
    if (isTransientError(lastError)) throw lastError;
    throw new TransientError(`eth_getBlockByNumber ${block} failed: ${redactUrls(`${(lastError as Error)?.message ?? lastError}`).slice(0, 300)}`);
  }

  /**
   * One eth_call. A decision read (`at`: read-at.ts) is a one-read session:
   * at a head at or past the required block, pinned to it. `{ head }`: any
   * node's head, for reads that decide no order state.
   */
  private async callAt(
    chainId: number,
    to: string,
    abi: ethers.utils.Interface,
    method: string,
    args: unknown[],
    at: ReadAt,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<ReadResult<any>> {
    if (!isHeadRead(at)) {
      const session = await this.openReadSession(chainId, at);
      return { value: await session.call(to, abi, method, args), block: session.block };
    }
    let lastError: Error;
    for (let attempt = 0; attempt < RPC_ATTEMPTS; attempt++) {
      try {
        const provider = this.rpcHandlerService.createStaticJsonRpcProvider(chainId);
        const contract = new ethers.Contract(to, abi, provider);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const value = await rpcRequest<any>(
          `eth_call ${method} on ${to}`,
          () => contract[method](...args),
          RPC_TIMEOUT_MS,
        );
        return { value, block: 0 };
      } catch (error) {
        if (OrderStateService.isRevert(error)) throw error;
        lastError = error;
        this.rpcHandlerService.switchRpcIndex(chainId);
      }
    }
    throw Object.assign(
      new Error(`chain read ${method} on ${to} failed: ${lastError?.message}`),
      { cause: lastError },
    );
  }

  private async call(
    chainId: number,
    to: string,
    abi: ethers.utils.Interface,
    method: string,
    args: unknown[],
    at: ReadAt,
  ) {
    return (await this.callAt(chainId, to, abi, method, args, at)).value;
  }

  /**
   * Did the contract itself refuse the call (as opposed to the node not
   * answering)? Review 8 Z15: only a JSON-RPC error code 3, revert data, or a
   * node message that starts with "execution reverted"
   * (common/errors/infrastructure-errors.ts `isContractRevert`). As found any
   * text containing "revert" counted - a gateway error page mentioning the
   * word read a burned owner (final at once since Y9) and invalidated a
   * listing for good. A node failure passed through the RPC boundary
   * (TransientError) is never a revert.
   */
  private static isRevert(error: unknown): boolean {
    return isContractRevert(error);
  }

  /**
   * The NFT standard a contract declares through ERC-165: 'ERC721', 'ERC1155'
   * or null (neither, an account without code, a contract without
   * supportsInterface). Throws when the node could not be asked. Decides no
   * order state (the shape sweep's contract check): any node's head.
   */
  async getNftStandardOnChain(
    chainId: number,
    contractAddress: string,
  ): Promise<'ERC721' | 'ERC1155' | null> {
    const supports = async (interfaceId: string) => {
      try {
        return (
          (await this.call(chainId, contractAddress, ERC165_ABI, 'supportsInterface', [
            interfaceId,
          ], atAnyHead('ERC-165 probe'))) === true
        );
      } catch (error) {
        // the contract's answer (a revert, or no answer from an account
        // without code): it does not support it. A node failure is rethrown.
        const cause = (error as any)?.cause ?? error;
        if (cause?.code === ethers.utils.Logger.errors.CALL_EXCEPTION) return false;
        throw error;
      }
    };
    if (await supports(ERC721_INTERFACE_ID)) return 'ERC721';
    if (await supports(ERC1155_INTERFACE_ID)) return 'ERC1155';
    return null;
  }

  /** Seaport's record of the order, at or past the required block (X2). */
  async getOrderStatusOnChain(
    hash: string,
    chainId: number,
    exchangeAddress: string,
    at: DecisionReadAt,
  ): Promise<ChainOrderStatus> {
    return (await this.getOrderStatusAt(hash, chainId, exchangeAddress, at)).value;
  }

  async getOrderStatusAt(
    hash: string,
    chainId: number,
    exchangeAddress: string,
    at: DecisionReadAt,
  ): Promise<ReadResult<ChainOrderStatus>> {
    const { value: status, block } = await this.callAt(
      +chainId,
      exchangeAddress,
      CHAIN_ABI,
      'getOrderStatus',
      [hash],
      at,
    );
    return {
      value: {
        isValidated: status.isValidated,
        isCancelled: status.isCancelled,
        totalFilled: status.totalFilled.toString(),
        totalSize: status.totalSize.toString(),
      },
      block,
    };
  }

  /**
   * Review 5 V1 / review 6 X2 + X17: the maker's counter at the head of a
   * node at or past the required block, with that block's number and
   * timestamp (read from the same node, pinned: the counter is the one of
   * exactly that block). POST orders records them as the order's
   * creation-time counter read; the counter-ahead settle rule compares
   * block timestamps only.
   */
  async getCounterAt(
    offerer: string,
    chainId: number,
    exchangeAddress: string,
    at: DecisionReadAt,
  ): Promise<{ counter: string; block: number; blockTimestamp: number }> {
    // review 7 Y4: one session - the counter and the block's timestamp from
    // the same pinned block (as found: a head, then a call that read the
    // head again and could see an older one)
    const session = await this.openReadSession(+chainId, at);
    const counter = await session.call(exchangeAddress, CHAIN_ABI, 'getCounter', [offerer]);
    return {
      counter: `${counter}`,
      block: session.block,
      blockTimestamp: await session.blockTimestamp(),
    };
  }

  /**
   * The owner of an ERC-721 token; the zero address when the token does not
   * exist (`ownerOf` reverts: never minted, or burned). Throws when the node
   * could not be asked (or is behind the required block: transient).
   */
  async getErc721OwnerOnChain(
    chainId: number,
    contractAddress: string,
    tokenId: string,
    at: DecisionReadAt,
  ): Promise<string> {
    return (await this.getErc721OwnerAt(chainId, contractAddress, tokenId, at)).value;
  }

  /**
   * Review 10 T1: the owner with the block it is valid for - the session's
   * head, ALSO for a revert (a burned token: the zero address at that
   * block; as found block 0, which lost against any stored read). `floor`:
   * the block of the stored owner read (asset_as_eth_account
   * .owner_read_block); the read is made at or past it as well, so its
   * answer is never older than what it replaces (a node below it - also
   * after a shallow reorg that lowered the head under it - is "behind":
   * transient, retried). Model: specs/AssetOwnership.tla "revertBlock",
   * "readAtStored".
   */
  async getErc721OwnerAt(
    chainId: number,
    contractAddress: string,
    tokenId: string,
    at: DecisionReadAt,
    floor?: number | null,
  ): Promise<ReadResult<string>> {
    const session = await this.openReadSession(+chainId, at, floor);
    try {
      const value = await session.call(contractAddress, CHAIN_ABI, 'ownerOf', [tokenId]);
      return { value: `${value}`.toLowerCase(), block: session.block };
    } catch (error) {
      if (OrderStateService.isRevert(error)) {
        return { value: ethers.constants.AddressZero, block: session.block };
      }
      throw error;
    }
  }

  async getErc1155BalanceOnChain(
    chainId: number,
    contractAddress: string,
    ownerAddress: string,
    tokenId: string,
    at: DecisionReadAt,
  ): Promise<string> {
    return (await this.getErc1155BalanceAt(chainId, contractAddress, ownerAddress, tokenId, at)).value;
  }

  async getErc1155BalanceAt(
    chainId: number,
    contractAddress: string,
    ownerAddress: string,
    tokenId: string,
    at: DecisionReadAt,
  ): Promise<ReadResult<string>> {
    const { value, block } = await this.callAt(
      +chainId,
      contractAddress,
      CHAIN_ABI,
      'balanceOf',
      [ownerAddress, tokenId],
      at,
    );
    return { value: value.toString(), block };
  }

  /**
   * Everything `decideOpenState` needs, read from the order's own Seaport,
   * every read at or past the required block `at` (review 6 X2: there is
   * no unpinned variant). Review 7 Y4: one read session - one head, every
   * read pinned to it, `facts.readBlock` is that block.
   */
  async readChain(order: SeaportOrder, at: DecisionReadAt): Promise<ChainFacts> {
    return this.readChainIn(order, await this.openReadSession(+order.chainId, at));
  }

  /**
   * The reads of `readChain` in an open session, one after another (a
   * load-balanced endpoint sees one request of the derivation at a time;
   * each is retried at the session's block). Review 7 Y3: also the
   * creation-time derivation of POST orders, on the order not stored yet
   * (`ChainOrderDraft`).
   */
  async readChainIn(order: ChainOrderDraft, session: ReadSession): Promise<ChainFacts> {
    const seaport = order.exchangeAddress;
    const offerer = order.offerer;
    const raw = await session.call(seaport, CHAIN_ABI, 'getOrderStatus', [order.hash]);
    const status: ChainOrderStatus = {
      isValidated: raw.isValidated,
      isCancelled: raw.isCancelled,
      totalFilled: raw.totalFilled.toString(),
      totalSize: raw.totalSize.toString(),
    };
    const counter = `${await session.call(seaport, CHAIN_ABI, 'getCounter', [offerer])}`;
    // Orders that name a conduit are moved by that conduit; only the plain
    // case (Seaport itself is the operator) can be checked here.
    const checkApproval = order.conduitKey === ZERO_CONDUIT_KEY;
    const approvedForAll = async (token: string) =>
      checkApproval ? !!(await session.call(token, CHAIN_ABI, 'isApprovedForAll', [offerer, seaport])) : true;

    const offerItems: ChainFacts['offerItems'] = [];
    for (const item of order.SeaportOrderAssets.filter((asset) => asset.side === 0)) {
      const base = { itemType: item.itemType, startAmount: item.startAmount };
      if (item.itemType === 2) {
        let owner: string;
        try {
          owner = `${await session.call(item.token, CHAIN_ABI, 'ownerOf', [item.identifierOrCriteria])}`.toLowerCase();
        } catch (error) {
          // ownerOf reverts: never minted, or burned (Y9: the contract's answer)
          if (!OrderStateService.isRevert(error)) throw error;
          owner = ethers.constants.AddressZero;
        }
        offerItems.push({
          ...base,
          ownsToken: owner === offerer.toLowerCase(),
          approved: await approvedForAll(item.token),
        });
      } else if (item.itemType === 3) {
        const balance = await session.call(item.token, CHAIN_ABI, 'balanceOf', [
          offerer,
          item.identifierOrCriteria,
        ]);
        offerItems.push({
          ...base,
          balance: balance.toString(),
          approved: await approvedForAll(item.token),
        });
      } else if (item.itemType === 1) {
        const balance = await session.call(item.token, ERC20_BALANCE_ABI, 'balanceOf', [offerer]);
        const allowance = checkApproval
          ? await session.call(item.token, CHAIN_ABI, 'allowance', [offerer, seaport])
          : ethers.constants.MaxUint256;
        offerItems.push({
          ...base,
          balance: balance.toString(),
          approved: allowance.gte(remainingAmount(item.startAmount, status)),
        });
      } else {
        // native currency or criteria items are never on the offer side of
        // an order this marketplace stores
        offerItems.push({ ...base, ownsToken: true, balance: item.startAmount, approved: true });
      }
    }

    return {
      status,
      counter,
      now: Math.floor(Date.now() / 1000),
      offerItems,
      readBlock: session.block,
    };
  }
}
