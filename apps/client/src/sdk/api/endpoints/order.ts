import type { Asset } from "../../asset/types";
import type { ExternalLink } from "../../collection/types";
import type { LootexOrder, LootexSeaportOrder, PlatformType } from "../../order/types";
import { apiPath } from "../path";
import type { createRequest } from "../request";
import type { PaginatedParams, PaginatedResponse } from "./utils";

export type CreateOrderParams = LootexSeaportOrder["parameters"] & {
  signature: `0x${string}`;
  hash: `0x${string}`;
  exchangeAddress: `0x${string}`;
  category: string;
  chainId: string;
  counter: string;
};
export type CreateOrderResponse = LootexOrder;

export type CreateBulkOrderParams = CreateOrderParams[];
export type CreateBulkOrderResponse = LootexOrder[];

/**
 * `GET orders` sorts: [attribute, direction] pairs the server knows
 * (server api/v3/order/order-sort.ts ORDER_SORTS). The contract test sends
 * every pair.
 */
export const ORDER_SORT_ATTRIBUTES = ['price', 'perPrice', 'endTime', 'createdAt'] as const;
export const ORDER_SORT_DIRECTIONS = ['ASC', 'DESC'] as const;
export type OrderSort = [
  (typeof ORDER_SORT_ATTRIBUTES)[number],
  (typeof ORDER_SORT_DIRECTIONS)[number],
];
export const ORDER_CATEGORIES = ['LISTING', 'OFFER'] as const;
export const OFFER_TYPES = ['Normal', 'Collection'] as const;

export type GetOrdersParams = PaginatedParams<{
  chainId?: number;
  hash?: `0x${string}`;
  tokenId?: number | string;
  offerer?: `0x${string}`;
  contractAddress?: `0x${string}`;
  sortBy?: OrderSort[];
  isFillable?: boolean;
  isCancelled?: boolean;
  isExpired?: boolean;
  category?: (typeof ORDER_CATEGORIES)[number];
  offerType?: (typeof OFFER_TYPES)[number];
  hashes?: `0x${string}`[];
  offererUsername?: string;
  endTimeGt?: number;
}>;
export type GetOrdersResponse = PaginatedResponse<LootexOrder, "orders">;

export type GetPlatformFeeInfoResponse = {
  /** Fee rate in percent, e.g. "2"; "0" when no fee is charged */
  platformFee: string;
  platformFeeAddress: string;
};

export const ORDER_HISTORY_CATEGORIES = [
  "list",
  "offer",
  "collection_offer",
  "sale",
  "cancel",
] as const;
export type OrderHistoryCategory = (typeof ORDER_HISTORY_CATEGORIES)[number];
export type OrderHistoryStatus = "Init" | "Expired" | "Canceled" | "Fulfilled";
export type OrderHistory = {
  contractAddress: `0x${string}`;
  fromAddress?: `0x${string}`;
  toAddress?: `0x${string}`;
  hash: `0x${string}`;
  id: string;
  tokenId: string;
  amount: string;
  chainId: number;
  category: OrderHistoryCategory;
  startTime: Date;
  endTime: Date;
  price: number;
  perPrice: string;
  currencySymbol: string;
  usdPrice: number;
  txHash?: `0x${string}` | null;
  createdAt: Date;
  updatedAt: Date;
  orderStatus: OrderHistoryStatus;
  platformType: PlatformType;
  assetName: string;
  assetImageUrl: string;
  assetImagePreviewUrl: string;
  collectionId: string;
  collectionChainShortName: string;
  collectionSlug: string;
  collectionName: string;
  collectionContractAddress: `0x${string}`;
  collectionServiceFee: string;
  collectionCreatorFee: string;
  collectionOwnerAddress: `0x${string}`;
  collectionLogoImageUrl: string;
  collectionExternalLinks: ExternalLink[];
  collectionIsVerified: boolean;
};
export type GetOrdersHistoryParams = PaginatedParams<{
  chainId?: number;
  tokenId?: string;
  contractAddress?: `0x${string}`;
  userAddress?: `0x${string}`;
  category?: Array<OrderHistoryCategory>;
}>;
export type GetOrdersHistoryResponse = PaginatedResponse<
  OrderHistory,
  "ordersHistory"
>;

export type VerifyListingOrdersParams = {
  chainId: string;
  exchangeAddress: string;
  hash: string;
}[];
export type VerifyListingOrdersResponse = {
  certification: {
    chainId?: string;
    exchangeAddress: string;
    isAssetBlocked: boolean;
    isAssetFind: boolean;
    isCollectionBlocked: boolean;
    isCollectionFind: boolean;
    isOffererBlocked: boolean;
    isOffererFind: boolean;
    isOrderFind: boolean;
    offererUsername: string;
    offererWalletAddress: string;
    orderHash: string;
  };
  orderStatus: {
    id: string;
    isCancelled: boolean;
    isExpired: boolean;
    isFillable: boolean;
    isValidated: boolean;
  };
}[];

export type ReceivedOffer = Omit<Asset, "id">;
export type GetReceivedOffersParams = PaginatedParams<{
  chainId: string;
  username: string;
  userAddress: `0x${string}`[];
}>;
export type GetReceivedOffersResponse = PaginatedResponse<
  ReceivedOffer,
  "items"
>;

export const createOrderEndpoints = (
  request: ReturnType<typeof createRequest>
) => ({
  getOrders: async (params: GetOrdersParams) => {
    return request<GetOrdersResponse>({
      method: "GET",
      path: apiPath("v3", "orders"),
      query: params,
    });
  },
  createOrder: async (params: CreateOrderParams) => {
    return request<CreateOrderResponse>({
      method: "POST",
      path: apiPath("v3", "orders"),
      body: params,
    });
  },
  createBulkOrders: async (params: CreateBulkOrderParams) => {
    return request<CreateBulkOrderResponse>({
      method: "POST",
      path: apiPath("v3", "orders", "bulk"),
      body: params,
    });
  },
  getPlatformFeeInfo: () => {
    return request<GetPlatformFeeInfoResponse>({
      method: "GET",
      path: apiPath("v3", "orders", "platform-fee"),
    });
  },
  getOrdersHistory: (params: GetOrdersHistoryParams) => {
    return request<GetOrdersHistoryResponse>({
      method: "GET",
      path: apiPath("v3", "orders", "history"),
      query: params,
    });
  },
  verifyListingOrders: async (params: VerifyListingOrdersParams) => {
    return request<VerifyListingOrdersResponse>({
      method: "POST",
      path: apiPath("v3", "orders", "certification"),
      body: params,
    });
  },
  getReceivedOffers: (params: GetReceivedOffersParams) => {
    return request<GetReceivedOffersResponse>({
      method: "GET",
      path: apiPath("v3", "orders", "account", "received-offer"),
      query: params,
    });
  },
});
