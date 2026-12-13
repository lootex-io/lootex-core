import type { LootexCollectionMetadata } from '../../collection/types';
import type { LootexCollection } from '../../collection/types';
import type { PlatformType } from '../../order/types';
import { apiPath, segment } from '../path';
import type { createRequest } from '../request';
import {
  type PaginatedParams,
  type PaginatedResponse,
  fileToFormData,
} from './utils';

export type SyncCollectionMetadataParams = {
  chainId: string;
  contractAddress: string;
  force: string;
};

/** Values of the client's option lists; the contract test sends each one. */
export const COLLECTION_TRADING_DAYS = ['today', '7days', '30days'] as const;
export type CollectionTradingDays = (typeof COLLECTION_TRADING_DAYS)[number];
export const COLLECTION_SORT_KEYS = ['-tradingVolume', '-tradingCount', '-likes'] as const;
export type CollectionSortKey = (typeof COLLECTION_SORT_KEYS)[number];
export const TRADING_BOARD_TIME_RANGES = [
  'one_hour',
  'one_day',
  'one_week',
  'one_month',
] as const;
export type TradingBoardTimeRange = (typeof TRADING_BOARD_TIME_RANGES)[number];

export type GetCollectionsParams = PaginatedParams<{
  chainId?: number | string;
  sortBy?: CollectionSortKey;
  tradingDays?: CollectionTradingDays;
  username?: string;
  keywords?: string;
  isVerified?: boolean;
  isSimple?: boolean;
}>;
/** `GET collections/personal`: the collections a wallet holds */
export type GetPersonalCollectionsParams = PaginatedParams<{
  chainId?: number | string;
  walletAddress?: string;
  username?: string;
  keywords?: string;
  sortBy?: CollectionSortKey;
  isVerified?: boolean;
}>;
export type GetCollectionsResponse = PaginatedResponse<
  LootexCollection,
  'collections'
>;

export type GetAccountCollectionsParams = PaginatedParams<{
  username: string;
}>;
export type GetAccountCollectionsResponse = PaginatedResponse<
  LootexCollection,
  'collections'
>;

export type GetMantleCollectionsParams = PaginatedParams;
export type GetMantleCollectionsResponse = PaginatedResponse<
  LootexCollection,
  'collections'
>;


export type UpdateCollectionParams = Omit<
  Partial<LootexCollection>,
  'creatorFee'
> & {
  /** Percent; the server takes a number although it answers with a string. */
  creatorFee?: number | string;
};

/**
 * The fields `PUT collections/:slug` declares (server CollectionUpdateDTO);
 * the server refuses any other (400). Review 4, W6 H2: callers used to send
 * the whole GET answer back.
 */
export const COLLECTION_UPDATE_FIELDS = [
  'bannerImageUrl',
  'logoImageUrl',
  'featuredImageUrl',
  'featuredVideoUrl',
  'name',
  'description',
  'externalLinks',
  'isSensitive',
  'creatorFee',
  'isCreatorFee',
  'creatorFeeAddress',
] as const;

const EXTERNAL_LINK_FIELDS = ['iconName', 'name', 'placeholder', 'url'] as const;

const pick = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(
    keys
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, value[key]]),
  );

/** The PUT body: only the declared fields (external links: theirs only); no slug. */
export const collectionUpdateBody = (params: UpdateCollectionParams) => {
  const body = pick(params as Record<string, unknown>, COLLECTION_UPDATE_FIELDS);
  if (Array.isArray(body.externalLinks)) {
    body.externalLinks = body.externalLinks.map((link) =>
      link && typeof link === 'object'
        ? pick(link as Record<string, unknown>, EXTERNAL_LINK_FIELDS)
        : link,
    );
  }
  return body;
};

export type TraitValue =
  | number
  | {
      count: number;
      rarityPercent: number | null;
    };
export type Trait = {
  traitType: string;
  traitValueCountMap: Record<string, TraitValue>;
};
export type GetCollectionTraitsParams = {
  collectionSlug: string;
  ownerAddresses?: string[];
};
export type GetCollectionTraitsResponse = {
  traits: Record<string, Record<string, TraitValue>>;
};
export type GetCollectionTraitsReturn = {
  traits: Trait[] | [];
};

export type GetCollectionTradingBoardParams = PaginatedParams<{
  timeRange: TradingBoardTimeRange;
  chainId?: number;
  /** every collection, not only those traded in the range */
  isAllCollection?: boolean;
}>;
export type GetCollectionTradingBoardResponse = PaginatedResponse<
  {
    openSeaVolume?: number | null;
    openSeaSales?: number | null;
    openSeaSlug?: string;
    openSeaBanner?: string;
    volumeUpdatedAt?: number | null;
    indexing?: {
      total: number;
      scanned: number;
      indexed: number;
      pendingChunks: number;
      lastScanAt: string | null;
      transferBlock: number | null;
      transferUpdatedAt: string | null;
    };
    truncatedTime: string;
    chainId: number;
    contractAddress: `0x${string}`;
    tradingVolume: string;
    tradingCount: string;
    minFloorPrice: string;
    previousVolume: string;
    volumeChangePercent: string;
    previousFloorPrice: string;
    collectionId: string;
    logoImageUrl: string;
    name: string;
    isVerified: boolean;
    slug: string;
    chainShortName: string;
    totalSupply: string;
    totalOwners: string;
    floorPriceChangePercent: number;
    bestListing: {
      id: string;
      hash: `0x${string}`;
      price: number;
      perPrice: number;
      startTime: number;
      endTime: number;
      chainId: number;
      exchangeAddress: `0x${string}`;
      platformType: PlatformType;
    };
    bestCollectionOffer: {
      hasBestCollectionOrder: boolean;
      bestSeaportOrder: null;
      priceSymbol: null;
    };
    listing: number;
    symbol: string;
  },
  'tradingBoard'
>;

export const createCollectionEndpoints = (
  request: ReturnType<typeof createRequest>,
) => ({
  personal: (params: GetPersonalCollectionsParams) => {
    return request<GetCollectionsResponse>({
      method: 'GET',
      path: apiPath('v3', 'collections', 'personal'),
      query: params,
    });
  },
  getMetadata: async (collectionSlug: string) => {
    return request<LootexCollectionMetadata>({
      method: 'GET',
      path: apiPath('v3', 'collections', segment.slug(collectionSlug), 'simple'),
    });
  },
  getTraits: (params: GetCollectionTraitsParams) => {
    const { ownerAddresses, ...restParams } = params;
    if (ownerAddresses?.length) {
      return request<GetCollectionTraitsResponse>({
        method: 'GET',
        path: apiPath('v3', 'traits', 'account-owned'),
        query: params,
      });
    }
    return request<GetCollectionTraitsResponse>({
      method: 'GET',
      path: apiPath('v3', 'traits'),
      query: restParams,
    });
  },
  getCollection: async (collectionSlug: string) => {
    return request<LootexCollection>({
      method: 'GET',
      path: apiPath('v3', 'collections', segment.slug(collectionSlug)),
    });
  },
  getCollectionsBySlugs: (params: { slugs: string[] }) => {
    return request<LootexCollection[]>({
      method: 'GET',
      path: apiPath('v3', 'collections', 'by-collection-slugs'),
      query: params,
    });
  },
  getAccountCollections: (params: GetAccountCollectionsParams) => {
    return request<GetAccountCollectionsResponse>({
      method: 'GET',
      path: apiPath('v3', 'collections'),
      query: params,
    });
  },
  updateCollection: async (params: UpdateCollectionParams) => {
    return request<LootexCollection>({
      method: 'PUT',
      // the slug names the collection in the path only (not a DTO field)
      path: apiPath('v3', 'collections', segment.slug(params?.slug as string)),
      body: collectionUpdateBody(params),
    });
  },
  getTradingBoard: (params: GetCollectionTradingBoardParams) => {
    return request<GetCollectionTradingBoardResponse>({
      method: 'GET',
      path: apiPath('v3', 'collections', 'trading-board'),
      query: params,
    });
  },
});
