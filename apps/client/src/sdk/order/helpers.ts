import { getAddress } from 'viem';

import type {
  LootexOrder,
  LootexOrderSimple,
  PlatformTypeName,
} from './types';

import { formatFeePercent, parseFeePercent } from './fee-percent';
import { creatorFeeRule, isUsableFeeRecipient } from './order-shape';
import { orderUnits } from './shape-check';

import {
  type ConsiderationItem,
  ItemType,
  type OfferItem,
} from '../seaport/types';

export const getPlatformType = (typeCode?: number): PlatformTypeName => {
  switch (typeCode) {
    case 0:
      return 'Lootex';
    case 1:
      return 'OpenSea';
    default:
      return 'Unknown';
  }
};

export const isOpenseaOrder = (
  order: Partial<LootexOrder> | Partial<LootexOrderSimple>,
) => {
  if (!order) return false;
  return getPlatformType(order?.platformType) === 'OpenSea';
};

export const checkIsLootexOrder = (
  order: Partial<LootexOrder> | Partial<LootexOrderSimple>,
) => {
  if (!order) return false;
  return getPlatformType(order?.platformType) === 'Lootex';
};
export const canBePartialFilled = (order?: LootexOrder) => {
  return order?.orderType === 1 || order?.orderType === 3;
};

/**
 * Unfilled NFT units of an order, from its checked shape (BigInt; 0n when the
 * shape is not one the marketplace creates). Never read by item index: the
 * NFT is wherever the shape check found it (review 2, S2).
 */
export const getOrderAvailableQuantity = (order?: LootexOrder): bigint =>
  orderUnits(order)?.available ?? 0n;

/** NFT units the order was signed for, from its checked shape (0n if refused). */
export const getOrderQuantity = (order?: LootexOrder): bigint =>
  orderUnits(order)?.quantity ?? 0n;

export const getMaxAcceptOfferQuantity = (
  order?: LootexOrder,
  availableAmount?: bigint,
) => {
  const unfulfilledQuantity = getOrderAvailableQuantity(order);

  if (!availableAmount || availableAmount < 0n) {
    return 0n;
  }

  if (availableAmount < unfulfilledQuantity) {
    return availableAmount;
  }

  return unfulfilledQuantity;
};

export const isOfferedByAddress = (
  order?: LootexOrder | LootexOrderSimple,
  address?: `0x${string}`,
) => {
  const { offerer } = order ?? {};
  return offerer?.toLowerCase() === address?.toLowerCase();
};

export const isCurrencyItem = (item: ConsiderationItem | OfferItem) =>
  item.itemType === ItemType.NATIVE || item.itemType === ItemType.ERC20;

/**
 * A fee percentage from the API as the canonical number the order builder
 * uses ("2.50" → 2.5), read through `parseFeePercent` (basis points, never a
 * float guess). Undefined for anything it refuses ("1e-7", "-0", above 100):
 * no fee is offered for it, and the server, which reads the same value with
 * the same parser, refuses orders until the configuration is fixed.
 */
const feePercentage = (value: unknown): number | undefined => {
  if (value === undefined || value === null) return 0;
  try {
    return Number(formatFeePercent(parseFeePercent(value)));
  } catch {
    return undefined;
  }
};

/**
 * Turns the server's `GET /v3/orders/platform-fee` answer into the fee list of
 * a new order. A zero rate or a zero/invalid address means no marketplace fee.
 */
export const getPlatformFees = (info?: {
  platformFee?: string | number;
  platformFeeAddress?: string;
}): { percentage: number; recipient: `0x${string}` }[] => {
  const percentage = feePercentage(info?.platformFee);
  const recipient = info?.platformFeeAddress ?? '';

  // the shared predicate of the order-shape module (U2): the server skips a
  // fee whose recipient is not usable the same way
  if (
    percentage === undefined ||
    percentage <= 0 ||
    !isUsableFeeRecipient(recipient)
  ) {
    return [];
  }

  return [{ percentage, recipient: getAddress(recipient) }];
};

/**
 * A collection whose creator fee is on, with a usable recipient, but whose
 * percentage the shared rule refuses (not a 2-decimal number, above the
 * cap). No order can be created for it until the owner fixes it: building
 * one without the fee would only be refused by the server.
 */
export class CreatorFeeMisconfiguredError extends Error {
  constructor(cause: unknown) {
    super(
      `This collection's creator fee is misconfigured (${
        cause instanceof Error ? cause.message : String(cause)
      }); orders cannot be created until its owner fixes it.`,
    );
    this.name = 'CreatorFeeMisconfiguredError';
  }
}

/**
 * The creator fee of a collection as the fee list of a new order, by THE rule
 * the server's shape check uses (`creatorFeeRule`, review 4 U2): no fee when
 * it is switched off, its rate is 0 or missing, or its recipient is not a
 * usable address (the zero address included); throws
 * `CreatorFeeMisconfiguredError` (fail closed) when the rate is refused.
 */
export const getCreatorFees = (info?: {
  creatorFee?: string | number | null;
  creatorFeeAddress?: string | null;
  isCreatorFee?: boolean | null;
}): { percentage: number; recipient: `0x${string}` }[] => {
  let rule: ReturnType<typeof creatorFeeRule>;
  try {
    rule = creatorFeeRule(info);
  } catch (error) {
    throw new CreatorFeeMisconfiguredError(error);
  }
  return rule
    ? [{ percentage: Number(rule.percent), recipient: getAddress(rule.recipient) }]
    : [];
};

/**
 * Review 4, U14: whether the creator-fee triple — rate, recipient, on/off —
 * is all there (a value or `null`, never absent). The asset-list answer used
 * to carry only the rate: a fee list built from it left the fee out and the
 * server refused the order. Absent means "not known here", never "no fee".
 */
export const isCreatorFeeInfoComplete = (info?: {
  creatorFee?: unknown;
  creatorFeeAddress?: unknown;
  isCreatorFee?: unknown;
}) =>
  !!info &&
  info.creatorFee !== undefined &&
  info.creatorFeeAddress !== undefined &&
  info.isCreatorFee !== undefined;

/** The asset's collection fields as the creator-fee triple. */
export const assetCreatorFeeInfo = (asset?: {
  collectionCreatorFee?: string | number | null;
  collectionCreatorFeeAddress?: string | null;
  collectionIsCreatorFee?: boolean | null;
}) => ({
  creatorFee: asset?.collectionCreatorFee,
  creatorFeeAddress: asset?.collectionCreatorFeeAddress,
  isCreatorFee: asset?.collectionIsCreatorFee,
});

/**
 * An asset (or collection) whose creator-fee triple is complete: itself, or
 * — when a field is missing (a list answer) — the full one `fetchFull`
 * loads. Throws when even that is incomplete: the modal then refuses to
 * build an order rather than leave the fee out (U14).
 */
export const withCompleteCreatorFee = async <T>(
  item: T,
  info: (item: T) => Parameters<typeof isCreatorFeeInfoComplete>[0],
  fetchFull: () => Promise<T>,
): Promise<T> => {
  if (isCreatorFeeInfoComplete(info(item))) return item;
  const full = await fetchFull();
  if (!isCreatorFeeInfoComplete(info(full))) {
    throw new Error(
      'The creator fee of this collection could not be read; reload and try again.',
    );
  }
  return full;
};

/** Same, from the collection fields an asset carries. */
export const getAssetCreatorFees = (asset?: {
  collectionCreatorFee?: string | number | null;
  collectionCreatorFeeAddress?: string | null;
  collectionIsCreatorFee?: boolean | null;
}) => getCreatorFees(assetCreatorFeeInfo(asset));

/**
 * The fee list of a new offer: the marketplace fee plus the creator fee of the
 * collection — from the collection for a collection offer, from the asset's
 * collection fields for an offer on one token (the make-offer modal used to
 * read the collection, which is not set for a single token, so item offers on
 * a collection with a creator fee left the fee out and were refused, G18).
 */
export const getOfferFees = ({
  platformFees,
  isCollectionOffer,
  collection,
  asset,
}: {
  platformFees: { percentage: number; recipient: `0x${string}` }[];
  isCollectionOffer: boolean;
  collection?: Parameters<typeof getCreatorFees>[0];
  asset?: Parameters<typeof getAssetCreatorFees>[0];
}) => [
  ...platformFees,
  ...(isCollectionOffer ? getCreatorFees(collection) : getAssetCreatorFees(asset)),
];
