import {
  ASSET_ORDER_STATUSES,
  ASSET_SORT_KEYS,
  type AssetOrderStatus,
  type AssetSortKey,
  type GetAssetsParams,
} from '@/sdk/exports/api/endpoints/asset';
import type { GetPersonalCollectionsParams } from '@/sdk/exports/api/endpoints/collection';
import type {
  GetOrdersHistoryParams,
  GetOrdersParams,
  OrderHistoryCategory,
} from '@/sdk/exports/api/endpoints/order';
import type { SearchParams } from './search';

/**
 * The API queries of the collection / account browser, as pure functions of
 * the UI state (review 5, V3 / GAP 1a). The components call these, and
 * e2e/tests/30-client-contract.test.ts sends what they build, for every
 * option below, to the real server: an option or filter the UI can produce
 * that the server refuses is a red test, not an empty grid.
 *
 * Only declared keys and known values leave the client (orchestrator default
 * of review 5, NOT yet confirmed by the product owner): a stale or
 * hand-edited `?search=` value, or anything else in the search state that
 * is not a filter of `GET explore/assets`, is dropped here; the API keeps
 * answering 400 to undeclared keys.
 */

/** Sort choices of the browser's sort menu (topbar), in menu order. */
export const ASSET_SORT_OPTIONS = [
  { value: 'bestListPrice', label: 'Price low to high' },
  { value: '-bestListPrice', label: 'Price high to low' },
  { value: 'rarityRanking', label: 'Rare to common' },
  { value: '-rarityRanking', label: 'Common to rare' },
] as const satisfies readonly { value: AssetSortKey; label: string }[];

export const DEFAULT_ASSET_SORT: AssetSortKey = 'bestListPrice';

/** Status filter of the sidebar; `all` sends no `orderStatus`. */
export const ORDER_STATUS_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'listing', label: 'Buy Now' },
] as const satisfies readonly { value: AssetOrderStatus | 'all'; label: string }[];

/** Tabs of the activity panel and the history categories each one asks for. */
export const ACTIVITY_TABS = [
  {
    value: 'all',
    label: 'All',
    categories: ['sale', 'list', 'offer', 'collection_offer'],
  },
  { value: 'sale', label: 'Sales', categories: ['sale'] },
  { value: 'list', label: 'Listings', categories: ['list'] },
  { value: 'offer', label: 'Offers', categories: ['offer', 'collection_offer'] },
] as const satisfies readonly {
  value: string;
  label: string;
  categories: readonly OrderHistoryCategory[];
}[];
export type ActivityTab = (typeof ACTIVITY_TABS)[number]['value'];

const isAssetSortKey = (value: unknown): value is AssetSortKey =>
  (ASSET_SORT_KEYS as readonly unknown[]).includes(value);
const isOrderStatus = (value: unknown): value is AssetOrderStatus =>
  (ASSET_ORDER_STATUSES as readonly unknown[]).includes(value);

/**
 * A price the user typed (an `<input type="number">` value) as the server's
 * decimal (digits, optionally `.` and digits), or undefined when it is not a
 * non-negative decimal: `.5` → `0.5`, `2.` → `2`; `-1`, `1e3`, `` → none.
 */
export const normalizePrice = (text: string | undefined): string | undefined => {
  const value = text?.trim() ?? '';
  const match = /^([0-9]*)(?:\.([0-9]*))?$/.exec(value);
  if (!match || (!match[1] && !match[2])) return undefined;
  const whole = match[1] || '0';
  return match[2] ? `${whole}.${match[2]}` : whole;
};

export type AssetFilters = Omit<GetAssetsParams, 'page' | 'limit'>;

/**
 * Review 6, X20: what a trait selection may be. The API takes at most 50
 * `{ traitType, value }` entries (server query-shapes.ts MAX_TRAIT_ENTRIES)
 * and bounds one raw query value at the query bound (12 KB, server
 * request-bounds.ts); the client keeps the encoded `traits` value under
 * 10 KB so the rest of the grid query (≤ ~1 KB) still fits. A selection over
 * either is refused in the sidebar with a message, never sent (it would be a
 * 400 and an empty grid). Measured: 50 ASCII traits ("Background: Blue Sky
 * N") ≈ 4.2 KB, 50 CJK ≈ 6.6 KB encoded.
 */
export const TRAIT_FILTER_LIMITS = { maxTraits: 50, maxEncodedChars: 10 * 1024 } as const;

const encodedTraitsLength = (traits: readonly { traitType: string; value: string }[]) =>
  encodeURIComponent(
    JSON.stringify(traits.map(({ traitType, value }) => ({ traitType, value }))),
  ).length;

/** Why a trait selection can not be sent, or undefined when it can. */
export const traitSelectionProblem = (
  traits: readonly { traitType: string; value: string }[],
): string | undefined => {
  if (traits.length > TRAIT_FILTER_LIMITS.maxTraits) {
    return `You can filter by at most ${TRAIT_FILTER_LIMITS.maxTraits} traits at a time; remove one to add another.`;
  }
  if (encodedTraitsLength(traits) > TRAIT_FILTER_LIMITS.maxEncodedChars) {
    return 'This trait selection is too long to send; remove a trait to add another.';
  }
  return undefined;
};

/** The search state's filters as `GET explore/assets` keys; nothing else. */
export const searchToAssetFilters = (search: SearchParams): AssetFilters => {
  const filters: AssetFilters = {};
  const keywords = search.keywords?.trim();
  if (keywords) filters.keywords = keywords;
  const priceMin = normalizePrice(search.priceMin);
  const priceMax = normalizePrice(search.priceMax);
  if (priceMin) filters.priceMin = priceMin;
  if (priceMax) filters.priceMax = priceMax;
  if ((priceMin || priceMax) && search.priceSymbol) {
    filters.priceSymbol = search.priceSymbol;
  }
  if (isAssetSortKey(search.sortBy)) filters.sortBy = search.sortBy;
  const statuses = (search.orderStatus ?? []).filter(isOrderStatus);
  if (statuses.length) filters.orderStatus = statuses;
  if (search.traits?.length) {
    filters.traits = JSON.stringify(
      search.traits.map(({ traitType, value }) => ({ traitType, value })),
    );
  }
  if (search.collection?.slug) filters.collectionSlugs = [search.collection.slug];
  return filters;
};

/**
 * The grid of a collection (`collectionSlug`) or of an account
 * (`accountAddress`). Review 6, X5: what the PAGE owns — its collection, the
 * chain, its wallet — is applied LAST, so no search state (a crafted
 * `?search=` link, or code) can show another collection's NFTs under this
 * page's header. On an account page the collection filter is the user's own
 * choice (sidebar) and comes from the search state.
 */
export const assetsQueryParams = ({
  search,
  chainId,
  collectionSlug,
  accountAddress,
}: {
  search: SearchParams;
  chainId: number;
  collectionSlug?: string;
  accountAddress?: string;
}): GetAssetsParams => {
  const { collectionSlugs: chosenCollections, ...filters } =
    searchToAssetFilters(search);
  return {
    sortBy: DEFAULT_ASSET_SORT,
    ...filters,
    isCount: true,
    limit: 20,
    page: 1,
    // page-owned, last
    collectionSlugs: collectionSlug
      ? [collectionSlug]
      : (chosenCollections ?? []),
    chainId,
    walletAddress: accountAddress,
  };
};

/** "My items" of the connected wallet in one collection. */
export const myItemsQueryParams = ({
  chainId,
  collectionSlug,
  walletAddress,
}: {
  chainId: number;
  collectionSlug?: string;
  walletAddress?: string;
}): GetAssetsParams => ({
  isCount: true,
  sortBy: DEFAULT_ASSET_SORT,
  chainId,
  collectionSlugs: collectionSlug ? [collectionSlug] : [],
  limit: 20,
  page: 1,
  walletAddress,
});

/** The activity panel of a collection or an account. */
export const activityQueryParams = ({
  tab,
  chainId,
  contractAddress,
  userAddress,
}: {
  tab: ActivityTab;
  chainId: number;
  contractAddress?: `0x${string}`;
  userAddress?: string;
}): GetOrdersHistoryParams => ({
  contractAddress,
  chainId,
  userAddress: userAddress as `0x${string}` | undefined,
  category: [
    ...(ACTIVITY_TABS.find((t) => t.value === tab) ?? ACTIVITY_TABS[0]).categories,
  ],
  limit: 20,
  page: 1,
});

/** The collection offers of a collection (offers tab), optionally only mine. */
export const collectionOffersQueryParams = ({
  chainId,
  contractAddress,
  offerer,
}: {
  chainId: number;
  contractAddress?: `0x${string}`;
  offerer?: `0x${string}`;
}): GetOrdersParams => ({
  chainId,
  contractAddress,
  category: 'OFFER',
  offerType: 'Collection',
  isFillable: true,
  isExpired: false,
  isCancelled: false,
  sortBy: [
    ['perPrice', 'DESC'],
    ['endTime', 'ASC'],
  ],
  limit: 20,
  page: 1,
  ...(offerer ? { offerer } : {}),
});

/** The sidebar's list of the collections an account holds. */
export const personalCollectionsQueryParams = ({
  chainId,
  walletAddress,
}: {
  chainId: number;
  walletAddress: string;
}): GetPersonalCollectionsParams => ({
  walletAddress,
  page: 1,
  limit: 20,
  chainId,
});
