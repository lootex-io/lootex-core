import {
  type AssetRef,
  type ContractRef,
  apiPath,
  assetSegments,
  contractSegments,
} from '../path';
import type { createRequest } from '../request';

import type { Account } from '../../account/types';
import type { Asset } from '../../asset/types';
import type { PlatformType } from '../../order/types';
import type { PaginatedParams, PaginatedResponse } from './utils';

/**
 * The sorts of `GET explore/assets` this client can ask for. The contract
 * test (e2e/tests/30-client-contract.test.ts) sends every one of them.
 */
export const ASSET_SORT_KEYS = [
  '-createdAt',
  '-bestListPrice',
  'bestListPrice',
  '-bestOfferPrice',
  '-likeCount',
  'lastCreatedListingAt',
  'rarityRanking',
  '-rarityRanking',
] as const;
export type AssetSortKey = (typeof ASSET_SORT_KEYS)[number];

/** `orderStatus` filter values of `GET explore/assets` (server `Category`). */
export const ASSET_ORDER_STATUSES = ['listing', 'offer', 'collection_offer'] as const;
export type AssetOrderStatus = (typeof ASSET_ORDER_STATUSES)[number];

export type GetAssetsParams = PaginatedParams<{
  username?: string;
  chainId?: string | number;
  collectionSlugs?: string[];
  sortBy?: AssetSortKey;
  orderStatus?: AssetOrderStatus[];
  walletAddress?: string;
  priceSymbol?: string;
  priceMin?: string;
  priceMax?: string;
  traits?: string;
  keywords?: string;
  platformType?: PlatformType;
  isVerified?: boolean;
  isCount?: boolean;
}>;
export type GetAssetsResponse = PaginatedResponse<Asset, 'items'>;

export type GetAssetResponse = Asset;

export type GetAssetCountParams = {
  username: string;
};
export type GetAssetCountResponse = {
  count: number;
};

export type SyncCollectionMetadataParams = {
  chainId: string;
  contractAddress: string;
  force: string;
};

export const createAssetEndpoints = (
  request: ReturnType<typeof createRequest>,
) => ({
  /**
   * `asset`: chain short name, contract and token id (or the string
   * `chain/contract/tokenId`); each part is checked and encoded (X3).
   */
  getAsset: async (asset: AssetRef | string) => {
    return request<GetAssetResponse>({
      method: 'GET',
      path: apiPath('v3', 'assets', ...assetSegments(asset)),
    });
  },
  syncAsset: async (asset: AssetRef | string) => {
    return request<GetAssetResponse>({
      method: 'POST',
      path: apiPath('v3', 'assets', ...assetSegments(asset), 'sync'),
    });
  },
  syncMyAssets: () => {
    return request({
      method: 'POST',
      path: apiPath('v3', 'assets', 'fetch'),
    });
  },
  // why is this in asset endpoints?
  syncCollectionMetadata: (params: SyncCollectionMetadataParams) => {
    return request({
      method: 'POST',
      path: apiPath('v3', 'assets', 'syncCollection'),
      query: params,
    });
  },
  /** `contract`: chain short name and address (or `chain/address`) */
  syncContractAssets: async (contract: ContractRef | string) => {
    return request({
      method: 'POST',
      path: apiPath('v3', 'assets', ...contractSegments(contract), 'sync'),
    });
  },
  getAssetsCount: (params: GetAssetCountParams) => {
    return request<GetAssetCountResponse>({
      method: 'GET',
      path: apiPath('v3', 'assets', 'count'),
      query: params,
    });
  },
});
