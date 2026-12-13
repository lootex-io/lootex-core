import { RefreshWrites } from '@/common/decorators/http-safety.decorator';

/**
 * The writes a `@Refreshes` GET may do, named once (third review T3). A
 * handler declares the union of the refreshes it reaches:
 *
 *   @Refreshes('why', refreshScope(30, ORDER_REVALIDATION, BEST_COLLECTION_OFFER))
 *
 * Tables are those the static check (test-support/handler-writes.ts) finds
 * below the refresh; Redis keys are the locks / cache invalidations the code
 * writes (CacheService.setIfAbsent / delCache) and bull queue keys
 * (`LootexQueue:<queue>:`). Rows: the bound per item is stated here, the
 * handler multiplies it by the number of items one request can touch (its
 * clamped `limit`), see refreshScope.
 */
export type RefreshPart = {
  what: string;
  tables: readonly string[];
  redisKeys: readonly RegExp[];
  /** rows one item (asset, order, collection) may write at most */
  rowsPerItem: number;
};

/**
 * OrderStateService.revalidate / revalidateThrottled: an order's status
 * read from Seaport, and what a transition recomputes (remaining amount,
 * history label, the asset's best orders, the collection's best collection
 * offer and their cache entries).
 */
export const ORDER_REVALIDATION: RefreshPart = {
  what: 'order status from Seaport and its derived state',
  tables: [
    'seaport_order',
    'seaport_order_asset',
    'seaport_order_history',
    'asset_extra',
    'collections',
  ],
  redisKeys: [
    /^order:revalidate:/,
    /^collectionBestListing:/,
    /^collectionBestOffer:/,
    /^collection:best:collection_offer:/,
  ],
  // 1 order + 1 order asset + its history rows (one per fill / cancel event
  // of the order, at most a few) + 1 asset_extra + 1 collection
  rowsPerItem: 10,
};

/**
 * OrderDao.getBestCollectionOffer: the collection's best-offer pointer
 * (saved at most twice), after revalidating up to
 * BEST_COLLECTION_OFFER_TRIES (3, core/dao/order-dao.ts) candidates.
 */
export const BEST_COLLECTION_OFFER: RefreshPart = {
  what: 'collections.best_collection_offer_order_id',
  tables: ['collections', ...ORDER_REVALIDATION.tables],
  redisKeys: [/^collection:best:collection_offer:/, ...ORDER_REVALIDATION.redisKeys],
  rowsPerItem: 2 + 3 * ORDER_REVALIDATION.rowsPerItem,
};

/** A part done `n` times per item (e.g. 10 orders revalidated for one token). */
export const times = (n: number, part: RefreshPart): RefreshPart => ({
  ...part,
  what: `${n} x ${part.what}`,
  rowsPerItem: n * part.rowsPerItem,
});

/** AssetService.getAssetCollection / CollectionDao.findOrCreateCollection: the collection and contract row of an asset's contract, read from chain. */
export const COLLECTION_ROW_FROM_CHAIN: RefreshPart = {
  what: 'collection / contract row of the asset contract (from chain)',
  tables: ['collections', 'contract'],
  redisKeys: [],
  rowsPerItem: 3,
};

/** CollectionService.totalItems / totalOwners: cached totals on the contract row. */
export const CONTRACT_TOTALS: RefreshPart = {
  what: 'contract.total_items / total_owners',
  tables: ['contract'],
  redisKeys: [],
  rowsPerItem: 2,
};

/** CollectionService.getCollectionContractOwnerAddress: collections.owner_address from owner(). */
export const COLLECTION_OWNER: RefreshPart = {
  what: 'collections.owner_address',
  tables: ['collections'],
  redisKeys: [],
  rowsPerItem: 1,
};

/**
 * AssetDao import of a missing asset of an importable contract (decision 16):
 * the asset, its extra row, traits and holders.
 */
export const ASSET_IMPORT: RefreshPart = {
  what: 'asset import (asset, traits, holders)',
  tables: [
    'asset',
    'asset_extra',
    'asset_traits',
    'asset_as_eth_account',
    'erc1155_balance_observation',
    'collections',
    'contract',
  ],
  redisKeys: [],
  // the asset, its extra row, its collection / contract, its holders' rows
  // and its traits: at most METADATA_LIMITS.traits (200) rows, enforced in
  // production code since review 4 / U6 (core/dao/metadata-limits.ts; before,
  // only this declaration bounded it, and only in the dev read-only guard)
  rowsPerItem: 500,
};

/** @CacheOrQueue on a cache hit: one refresh job on that bull queue. */
export const queueRefresh = (queueName: string): RefreshPart => ({
  what: `a refresh job on queue ${queueName}`,
  tables: [],
  redisKeys: [new RegExp(`^LootexQueue:${queueName}:`)],
  rowsPerItem: 0,
});

/** The declaration of a handler that touches at most `items` items. */
export const refreshScope = (
  items: number,
  ...parts: RefreshPart[]
): RefreshWrites => ({
  tables: [...new Set(parts.flatMap((p) => p.tables))],
  redisKeys: parts.flatMap((p) => p.redisKeys),
  maxRows: items * parts.reduce((sum, p) => sum + p.rowsPerItem, 0),
});
