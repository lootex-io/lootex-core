import { ACTIVITY_TABS, ASSET_SORT_OPTIONS, ORDER_STATUS_OPTIONS, TRAIT_FILTER_LIMITS, activityQueryParams, traitSelectionProblem, assetsQueryParams, collectionOffersQueryParams, myItemsQueryParams, personalCollectionsQueryParams } from '@/features/collection-browser/query-params';
import type { SearchParams } from '@/features/collection-browser/search';
import { TRADING_BOARD_TABS, tradingBoardQueryParams } from '@/features/collections/query-params';
import { searchCollectionsQueryParams } from '@/features/search-bar/query-params';
import { RECEIVED_OFFER_TYPES, offersMadeQueryParams, receivedOffersQueryParams } from '@/features/user-browser/offers/query-params';
import type { ApiClient } from '@/sdk/api/api-client';
import type { UpdateMeParams } from '@/sdk/api/endpoints/account';
import { PAGINATION_DEFAULTS } from '@/sdk/api/endpoints/utils';
import { ASSET_ORDER_STATUSES, ASSET_SORT_KEYS, type GetAssetsParams } from '@/sdk/api/endpoints/asset';
import { COLLECTION_SORT_KEYS, COLLECTION_TRADING_DAYS, type GetCollectionsParams, type GetPersonalCollectionsParams, TRADING_BOARD_TIME_RANGES } from '@/sdk/api/endpoints/collection';
import { type GetOrdersHistoryParams, type GetOrdersParams, type GetReceivedOffersParams, OFFER_TYPES, ORDER_CATEGORIES, ORDER_HISTORY_CATEGORIES, ORDER_SORT_ATTRIBUTES, ORDER_SORT_DIRECTIONS } from '@/sdk/api/endpoints/order';

/**
 * Every request the client's API layer can send, with representative VALID
 * values (review 5, GAP 1a / V3). The route x parameter matrix probes the
 * server with hostile input; this list is the other half: what the client
 * legitimately sends must be accepted.
 *
 * - `CLIENT_REQUESTS` has an entry for every endpoint function of
 *   `createApiClient` (the `Record` type makes a new endpoint a type error
 *   until it has samples; `client-requests.test.ts` checks it at run time).
 * - Option lists are iterated from their source constants (sort keys, tabs,
 *   statuses, categories, time ranges), and the UI's requests are built by
 *   the same builders the components call (`features/**\/query-params.ts`),
 *   so a new option or filter is sent without anybody adding it here.
 * - `client-requests.test.ts` (unit, no server) runs every sample against a
 *   recording client and checks each request against the server's route
 *   matrix (route exists, every key declared); e2e/tests/30-client-contract
 *   sends every sample to the running API and expects 2xx, or the status
 *   documented in `expect`.
 */

/** What the samples need from the stack they run on. */
export type ContractFixtures = {
  chainId: number;
  /** a whitelisted collection and one of its token ids */
  collection: `0x${string}`;
  slug: string;
  tokenId: string;
  /** `<chain short name>/<contract>/<token id>` */
  assetId: string;
  /** `<chain short name>/<contract>` of a contract nobody uses (sync samples) */
  unusedContractId: string;
  exchangeAddress: `0x${string}`;
  /** the signed-in wallet and its account name */
  wallet: `0x${string}`;
  username: string;
  /** a live listing and a mined transaction */
  listingHash: `0x${string}`;
  txHash: `0x${string}`;
  /** a trait of the collection */
  trait: { traitType: string; value: string };
  /** the sell modal with one NFT (`POST orders`) and with two (`POST orders/bulk`) */
  listOne: () => Promise<unknown>;
  listMany: () => Promise<unknown>;
  /** the wallet sign-in of lib/auth.ts, through `auth.getChallenge` + `auth.signIn` */
  signIn: (api: ApiClient) => Promise<unknown>;
};

export type Sample = {
  label: string;
  /** `signedIn`: sent with the session cookie of `fixtures.wallet` */
  as?: 'anonymous' | 'signedIn';
  send: (api: ApiClient, fx: ContractFixtures) => Promise<unknown>;
  /** a non-2xx answer that is the documented one for this valid request */
  expect?: { status: number; why: string };
  /** what is wrong with a 2xx answer, or undefined (e2e only) */
  check?: (answer: unknown) => string | undefined;
};

/**
 * Product default (review 6): a list request without `page` / `limit` gets
 * the server's documented defaults, the SDK's PAGINATION_DEFAULTS.
 */
const hasDefaultPagination = (answer: unknown) => {
  const pagination = (answer as { pagination?: { page?: unknown; limitPerPage?: unknown } })
    ?.pagination;
  return Number(pagination?.page) === PAGINATION_DEFAULTS.page &&
    Number(pagination?.limitPerPage) === PAGINATION_DEFAULTS.limit
    ? undefined
    : `pagination ${JSON.stringify(pagination)} is not the documented default ${JSON.stringify(PAGINATION_DEFAULTS)}`;
};

/**
 * Review 6, X20: the largest trait selections the sidebar lets through
 * (TRAIT_FILTER_LIMITS): 50 CJK traits, and as many 200-character entries as
 * fit the encoded budget. The server must take both.
 */
const cjkTraits = Array.from({ length: TRAIT_FILTER_LIMITS.maxTraits }, (_, i) => ({
  traitType: '背景顏色',
  value: `藍色天空${i}`,
}));
const longestTraits = (() => {
  const admitted: { traitType: string; value: string }[] = [];
  for (let i = 0; i < TRAIT_FILTER_LIMITS.maxTraits; i++) {
    const next = { traitType: '字'.repeat(200), value: `${'字'.repeat(190)}${i}` };
    if (traitSelectionProblem([...admitted, next])) break;
    admitted.push(next);
  }
  return admitted;
})();

type Groups = Exclude<keyof ApiClient, 'request'>;
export type EndpointName = {
  [G in Groups]: `${G}.${Extract<keyof ApiClient[G], string>}`;
}[Groups];

const each = <T,>(values: readonly T[], sample: (value: T) => Sample): Sample[] =>
  values.map(sample);

const PRICE_SEARCHES: { label: string; search: SearchParams }[] = [
  { label: 'min 0.5', search: { priceMin: '0.5', priceSymbol: 'ETH', orderStatus: ['listing'] } },
  { label: 'max 2.25', search: { priceMax: '2.25', priceSymbol: 'ETH', orderStatus: ['listing'] } },
  {
    label: 'min 0.001 max 10',
    search: { priceMin: '0.001', priceMax: '10', priceSymbol: 'ETH', orderStatus: ['listing'] },
  },
  { label: 'min 0 (integer)', search: { priceMin: '0', priceSymbol: 'ETH' } },
  { label: 'min .5 as typed', search: { priceMin: '.5', priceSymbol: 'ETH' } },
];

/** The browser's filter states (sidebar, topbar, search bar of the grid). */
const GRID_SEARCHES: { label: string; search: (fx: ContractFixtures) => SearchParams }[] = [
  { label: 'no filter', search: () => ({}) },
  ...ASSET_SORT_OPTIONS.map((o) => ({
    label: `sort ${o.value}`,
    search: (): SearchParams => ({ sortBy: o.value }),
  })),
  ...ORDER_STATUS_OPTIONS.map((o) => ({
    label: `status ${o.value}`,
    search: (): SearchParams => (o.value === 'all' ? {} : { orderStatus: [o.value] }),
  })),
  ...PRICE_SEARCHES.map(({ label, search }) => ({ label, search: () => search })),
  { label: 'keywords', search: () => ({ keywords: 'cat 1' }) },
  { label: 'trait', search: (fx) => ({ traits: [fx.trait] }) },
  { label: 'X20: 50 CJK traits (the cap)', search: () => ({ traits: cjkTraits }) },
  {
    label: `X20: ${longestTraits.length} traits of 200 characters (the encoded cap)`,
    search: () => ({ traits: longestTraits }),
  },
  { label: 'collection filter', search: (fx) => ({ collection: { slug: fx.slug, name: 'x' } }) },
  {
    label: 'every filter at once',
    search: (fx) => ({
      keywords: 'a',
      priceMin: '0.1',
      priceMax: '1.5',
      priceSymbol: 'ETH',
      orderStatus: ['listing'],
      sortBy: '-bestListPrice',
      traits: [fx.trait],
      collection: { slug: fx.slug },
    }),
  },
];

/** every parameter of the SDK type at once (a new parameter is a type error here) */
const allAssetParams = (fx: ContractFixtures): Required<GetAssetsParams> => ({
  username: fx.username,
  chainId: String(fx.chainId),
  collectionSlugs: [fx.slug],
  sortBy: '-bestListPrice',
  orderStatus: ['listing'],
  walletAddress: fx.wallet,
  priceSymbol: 'ETH',
  priceMin: '0.01',
  priceMax: '99.5',
  traits: JSON.stringify([fx.trait]),
  keywords: 'a',
  platformType: 0,
  isVerified: false,
  isCount: true,
  page: 1,
  limit: 5,
});

const allCollectionParams = (fx: ContractFixtures): Required<GetCollectionsParams> => ({
  chainId: fx.chainId,
  sortBy: '-tradingVolume',
  tradingDays: '7days',
  username: fx.username,
  keywords: 'a',
  isVerified: true,
  isSimple: true,
  page: 1,
  limit: 5,
});

const allOrderParams = (fx: ContractFixtures): Required<GetOrdersParams> => ({
  chainId: fx.chainId,
  hash: fx.listingHash,
  tokenId: fx.tokenId,
  offerer: fx.wallet,
  contractAddress: fx.collection,
  sortBy: [['price', 'ASC']],
  isFillable: true,
  isCancelled: false,
  isExpired: false,
  category: 'LISTING',
  offerType: 'Normal',
  hashes: [fx.listingHash],
  offererUsername: fx.username,
  endTimeGt: 1,
  page: 1,
  limit: 5,
});

const allHistoryParams = (fx: ContractFixtures): Required<GetOrdersHistoryParams> => ({
  chainId: fx.chainId,
  tokenId: fx.tokenId,
  contractAddress: fx.collection,
  userAddress: fx.wallet,
  category: [...ORDER_HISTORY_CATEGORIES],
  page: 1,
  limit: 5,
});

const allReceivedOfferParams = (fx: ContractFixtures): Required<GetReceivedOffersParams> => ({
  chainId: String(fx.chainId),
  username: fx.username,
  userAddress: [fx.wallet],
  page: 1,
  limit: 5,
});

const allPersonalParams = (fx: ContractFixtures): Required<GetPersonalCollectionsParams> => ({
  chainId: fx.chainId,
  walletAddress: fx.wallet,
  username: fx.username,
  keywords: 'a',
  sortBy: '-tradingVolume',
  isVerified: false,
  page: 1,
  limit: 5,
});

const ownProfile = (fx: ContractFixtures): Required<UpdateMeParams> => ({
  avatarUrl: '',
  introduction: `contract test ${fx.wallet.slice(0, 6)}`,
});

export const CLIENT_REQUESTS: Record<EndpointName, Sample[]> = {
  'accounts.me': [{ label: 'own profile', as: 'signedIn', send: (api) => api.accounts.me() }],
  'accounts.updateMe': [
    {
      label: 'every field of the SDK type',
      as: 'signedIn',
      send: (api, fx) => api.accounts.updateMe(ownProfile(fx)),
    },
  ],
  'accounts.getAccount': [
    { label: 'by username', send: (api, fx) => api.accounts.getAccount({ username: fx.username }) },
    {
      label: 'by wallet address',
      send: (api, fx) => api.accounts.getAccount({ walletAddress: fx.wallet }),
    },
  ],
  'accounts.getAccountsByAsset': [
    {
      label: 'owners of an asset (asset page)',
      send: (api, fx) =>
        api.accounts.getAccountsByAsset({
          chainId: fx.chainId,
          contractAddress: fx.collection,
          tokenId: fx.tokenId,
          page: 1,
          limit: 10,
        }),
    },
  ],

  'assets.getAsset': [{ label: 'asset page', send: (api, fx) => api.assets.getAsset(fx.assetId) }],
  'assets.syncAsset': [{ label: 'refresh metadata', send: (api, fx) => api.assets.syncAsset(fx.assetId) }],
  'assets.syncMyAssets': [
    { label: 'sync my assets', as: 'signedIn', send: (api) => api.assets.syncMyAssets() },
  ],
  'assets.syncCollectionMetadata': [
    {
      label: 'sync a collection',
      as: 'signedIn',
      send: (api, fx) =>
        api.assets.syncCollectionMetadata({
          chainId: String(fx.chainId),
          contractAddress: fx.collection,
          force: 'false',
        }),
      expect: { status: 403, why: 'only the contract owner may resync its metadata' },
    },
  ],
  'assets.syncContractAssets': [
    {
      label: 'sync a contract nobody uses',
      send: (api, fx) => api.assets.syncContractAssets(fx.unusedContractId),
      // a contract that is indexed would start a full import on the shared fork
      expect: { status: 403, why: 'a contract this marketplace does not index' },
    },
  ],
  'assets.getAssetsCount': [
    { label: 'count of an account', send: (api, fx) => api.assets.getAssetsCount({ username: fx.username }) },
  ],

  'auth.getChallenge': [
    { label: 'challenge', send: (api, fx) => api.auth.getChallenge({ address: fx.wallet }) },
  ],
  'auth.signIn': [{ label: 'wallet sign-in (lib/auth.ts)', send: (api, fx) => fx.signIn(api) }],
  'auth.signOut': [{ label: 'sign out', as: 'signedIn', send: (api) => api.auth.signOut() }],
  'auth.me': [{ label: 'session account', as: 'signedIn', send: (api) => api.auth.me() }],

  'collections.personal': [
    {
      label: 'sidebar: collections of an account',
      send: (api, fx) =>
        api.collections.personal(
          personalCollectionsQueryParams({ chainId: fx.chainId, walletAddress: fx.wallet }),
        ),
    },
    {
      label: 'every parameter of the SDK type',
      send: (api, fx) => api.collections.personal(allPersonalParams(fx)),
    },
  ],
  'collections.getMetadata': [
    { label: 'simple', send: (api, fx) => api.collections.getMetadata(fx.slug) },
  ],
  'collections.getTraits': [
    { label: 'sidebar traits', send: (api, fx) => api.collections.getTraits({ collectionSlug: fx.slug }) },
    {
      label: 'traits an owner holds',
      send: (api, fx) =>
        api.collections.getTraits({ collectionSlug: fx.slug, ownerAddresses: [fx.wallet] }),
    },
  ],
  'collections.getCollection': [
    { label: 'collection page', send: (api, fx) => api.collections.getCollection(fx.slug) },
  ],
  'collections.getCollectionsBySlugs': [
    { label: 'one slug', send: (api, fx) => api.collections.getCollectionsBySlugs({ slugs: [fx.slug] }) },
  ],
  'collections.getAccountCollections': [
    {
      label: 'collections of an account',
      send: (api, fx) =>
        api.collections.getAccountCollections({ username: fx.username, page: 1, limit: 5 }),
    },
  ],
  'collections.updateCollection': [
    {
      label: 'creator-fee dialog body, by a wallet that does not own the collection',
      as: 'signedIn',
      send: async (api, fx) =>
        api.collections.updateCollection({
          ...(await api.collections.getCollection(fx.slug)),
          // the path names the collection (X3: a checked slug, never undefined)
          slug: fx.slug,
          isCreatorFee: true,
          creatorFee: 2.5,
          creatorFeeAddress: fx.wallet,
        }),
      // product default (review 6, decision 60): editing a collection one
      // does not own answers 403, after validation accepted the body
      expect: { status: 403, why: 'not the owner (decision 60)' },
    },
  ],
  'collections.getTradingBoard': [
    ...each(TRADING_BOARD_TABS, (tab) => ({
      label: `home page tab ${tab.value}`,
      send: (api, fx) =>
        api.collections.getTradingBoard(
          tradingBoardQueryParams({ timeRange: tab.value, chainId: fx.chainId }),
        ),
    })),
    ...each(TRADING_BOARD_TIME_RANGES, (timeRange) => ({
      label: `SDK time range ${timeRange}`,
      send: (api, fx) =>
        api.collections.getTradingBoard({ timeRange, chainId: fx.chainId, page: 1, limit: 5 }),
    })),
  ],

  'explore.assets': [
    {
      label: 'page and limit omitted: the server applies its documented defaults',
      send: (api, fx) => api.explore.assets({ chainId: fx.chainId, collectionSlugs: [fx.slug] }),
      check: hasDefaultPagination,
    },
    ...GRID_SEARCHES.flatMap(({ label, search }): Sample[] => [
      {
        label: `collection grid: ${label}`,
        send: (api, fx) =>
          api.explore.assets(
            assetsQueryParams({ search: search(fx), chainId: fx.chainId, collectionSlug: fx.slug }),
          ),
      },
      {
        label: `account grid: ${label}`,
        send: (api, fx) =>
          api.explore.assets(
            assetsQueryParams({ search: search(fx), chainId: fx.chainId, accountAddress: fx.wallet }),
          ),
      },
    ]),
    {
      label: 'my items',
      send: (api, fx) =>
        api.explore.assets(
          myItemsQueryParams({ chainId: fx.chainId, collectionSlug: fx.slug, walletAddress: fx.wallet }),
        ),
    },
    ...each(RECEIVED_OFFER_TYPES, (offerType) => ({
      label: `offers received: ${offerType}`,
      send: (api, fx) =>
        api.explore.assets(
          receivedOffersQueryParams({ chainId: fx.chainId, walletAddress: fx.wallet, offerType }),
        ),
    })),
    ...each(ASSET_SORT_KEYS, (sortBy) => ({
      label: `SDK sort ${sortBy}`,
      send: (api, fx) => api.explore.assets({ chainId: fx.chainId, sortBy, limit: 2, page: 1 }),
    })),
    ...each(ASSET_ORDER_STATUSES, (status) => ({
      label: `SDK order status ${status}`,
      send: (api, fx) =>
        api.explore.assets({ chainId: fx.chainId, orderStatus: [status], limit: 2, page: 1 }),
    })),
    {
      label: 'every parameter of the SDK type',
      send: (api, fx) => api.explore.assets(allAssetParams(fx)),
    },
  ],
  'explore.collections': [
    {
      label: 'home page (SSR)',
      send: (api) => api.explore.collections({ page: 1, limit: 12 }),
    },
    ...each(['', '  ', 'cat'], (keywords) => ({
      label: `search bar "${keywords}"`,
      send: (api, fx) =>
        api.explore.collections(searchCollectionsQueryParams({ keywords, chainId: fx.chainId })),
    })),
    ...each(COLLECTION_SORT_KEYS, (sortBy) => ({
      label: `SDK sort ${sortBy}`,
      send: (api, fx) => api.explore.collections({ chainId: fx.chainId, sortBy, page: 1, limit: 2 }),
    })),
    ...each(COLLECTION_TRADING_DAYS, (tradingDays) => ({
      label: `SDK trading days ${tradingDays}`,
      send: (api, fx) =>
        api.explore.collections({ chainId: fx.chainId, tradingDays, page: 1, limit: 2 }),
    })),
    {
      label: 'every parameter of the SDK type',
      send: (api, fx) => api.explore.collections(allCollectionParams(fx)),
    },
  ],
  'explore.dailyAssets': [
    { label: 'daily assets', as: 'signedIn', send: (api) => api.explore.dailyAssets() },
  ],

  'orders.getOrders': [
    {
      label: 'page and limit omitted: the server applies its documented defaults',
      send: (api, fx) => api.orders.getOrders({ chainId: fx.chainId }),
      check: hasDefaultPagination,
    },
    ...ORDER_SORT_ATTRIBUTES.flatMap((attribute) =>
      each(ORDER_SORT_DIRECTIONS, (direction) => ({
        label: `SDK sort ${attribute} ${direction}`,
        send: (api, fx) =>
          api.orders.getOrders({ chainId: fx.chainId, sortBy: [[attribute, direction]], page: 1, limit: 2 }),
      })),
    ),
    ...each(ORDER_CATEGORIES, (category) => ({
      label: `SDK category ${category}`,
      send: (api, fx) => api.orders.getOrders({ chainId: fx.chainId, category, page: 1, limit: 2 }),
    })),
    ...each(OFFER_TYPES, (offerType) => ({
      label: `SDK offer type ${offerType}`,
      send: (api, fx) =>
        api.orders.getOrders({ chainId: fx.chainId, category: 'OFFER', offerType, page: 1, limit: 2 }),
    })),
    ...each([undefined, true] as const, (mine) => ({
      label: `collection offers tab${mine ? ', only mine' : ''}`,
      send: (api, fx) =>
        api.orders.getOrders(
          collectionOffersQueryParams({
            chainId: fx.chainId,
            contractAddress: fx.collection,
            offerer: mine ? fx.wallet : undefined,
          }),
        ),
    })),
    {
      label: 'offers made (account)',
      send: (api, fx) =>
        api.orders.getOrders(offersMadeQueryParams({ chainId: fx.chainId, offerer: fx.wallet })),
    },
    {
      label: 'every parameter of the SDK type',
      send: (api, fx) => api.orders.getOrders(allOrderParams(fx)),
    },
  ],
  'orders.createOrder': [{ label: 'sell modal, one NFT', send: (_, fx) => fx.listOne() }],
  'orders.createBulkOrders': [{ label: 'sell modal, two NFTs', send: (_, fx) => fx.listMany() }],
  'orders.getPlatformFeeInfo': [{ label: 'fee', send: (api) => api.orders.getPlatformFeeInfo() }],
  'orders.getOrdersHistory': [
    ...ACTIVITY_TABS.flatMap((tab) => [
      {
        label: `collection activity tab ${tab.value}`,
        send: (api: ApiClient, fx: ContractFixtures) =>
          api.orders.getOrdersHistory(
            activityQueryParams({ tab: tab.value, chainId: fx.chainId, contractAddress: fx.collection }),
          ),
      },
      {
        label: `account activity tab ${tab.value}`,
        send: (api: ApiClient, fx: ContractFixtures) =>
          api.orders.getOrdersHistory(
            activityQueryParams({ tab: tab.value, chainId: fx.chainId, userAddress: fx.wallet }),
          ),
      },
    ]),
    ...each(ORDER_HISTORY_CATEGORIES, (category) => ({
      label: `SDK category ${category}`,
      send: (api, fx) =>
        api.orders.getOrdersHistory({ chainId: fx.chainId, category: [category], page: 1, limit: 2 }),
    })),
    {
      label: 'every parameter of the SDK type',
      send: (api, fx) => api.orders.getOrdersHistory(allHistoryParams(fx)),
    },
  ],
  'orders.verifyListingOrders': [
    {
      label: 'one listing',
      send: (api, fx) =>
        api.orders.verifyListingOrders([
          { chainId: String(fx.chainId), exchangeAddress: fx.exchangeAddress, hash: fx.listingHash },
        ]),
    },
  ],
  'orders.getReceivedOffers': [
    {
      label: 'every parameter of the SDK type',
      send: (api, fx) => api.orders.getReceivedOffers(allReceivedOfferParams(fx)),
    },
  ],

  'misc.syncTxHash': [
    {
      label: 'a mined transaction',
      send: (api, fx) => api.misc.syncTxHash({ chainId: fx.chainId, txHash: fx.txHash }),
    },
  ],
  'misc.syncOrder': [
    {
      label: 'purchase modal re-check',
      send: (api, fx) =>
        api.misc.syncOrder({
          hash: fx.listingHash,
          chainId: fx.chainId,
          exchangeAddress: fx.exchangeAddress,
        }),
    },
  ],
};
