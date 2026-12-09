import type { GetAssetsParams } from '@/sdk/exports/api/endpoints/asset';
import type { GetOrdersParams } from '@/sdk/exports/api/endpoints/order';

/**
 * The API queries of an account's offers tab, as pure functions of the UI
 * state (review 5, GAP 1a): e2e/tests/30-client-contract.test.ts sends what
 * they build, for every option, to the real server.
 */

/** Offer kinds of the "Offers received" switch (`GET explore/assets` orderStatus). */
export const RECEIVED_OFFER_TYPES = ['offer', 'collection_offer'] as const;
export type ReceivedOfferType = (typeof RECEIVED_OFFER_TYPES)[number];

/** Live offers the account made. */
export const offersMadeQueryParams = ({
  chainId,
  offerer,
  contractAddress,
}: {
  chainId: number;
  offerer?: string;
  contractAddress?: `0x${string}`;
}): GetOrdersParams => ({
  chainId,
  contractAddress,
  offerer: offerer as `0x${string}` | undefined,
  category: 'OFFER',
  isFillable: true,
  isExpired: false,
  isCancelled: false,
  sortBy: [
    ['price', 'DESC'],
    ['endTime', 'ASC'],
  ],
  limit: 10,
  page: 1,
});

/** The account's assets that have an offer of the chosen kind. */
export const receivedOffersQueryParams = ({
  chainId,
  walletAddress,
  offerType,
}: {
  chainId: number;
  walletAddress?: string;
  offerType: ReceivedOfferType;
}): GetAssetsParams => ({
  chainId,
  walletAddress,
  orderStatus: [offerType],
  limit: 10,
  page: 1,
  isCount: true,
});
