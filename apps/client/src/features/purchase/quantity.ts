import { type ListingOrder, getOrderShape, orderUnits } from '@/sdk/exports/order';
import { ItemType } from '@/sdk/exports/seaport';

/**
 * A listing whose buyer can choose how many units to take: its NFT, as the
 * shape check found it, is an ERC-1155 (never read by item index, S2).
 */
export const isErc1155Listing = (order: ListingOrder) =>
  getOrderShape(order).nft.itemType === ItemType.ERC1155;

/** Units of a listing that are still for sale (BigInt, from the checked shape). */
export const getAvailableUnits = (order: ListingOrder) =>
  orderUnits(order)?.available ?? 0n;

/**
 * The units a purchase takes of a listing until the buyer asks for more
 * (review 5, V15): one, the unit whose price the card, the row and the cart
 * line show. The cart's total counts the same (features/cart/checkout.ts).
 */
export const DEFAULT_PURCHASE_UNITS = 1n;

/**
 * A typed quantity as a whole number of units, or null when it is not one
 * (review 6, X23): digits without sign, fraction, exponent or leading zero,
 * at least 1; a number must be a positive safe integer, a bigint positive.
 */
export const parseUnits = (typed: string | number | bigint): bigint | null => {
  if (typeof typed === 'bigint') return typed >= 1n ? typed : null;
  if (typeof typed === 'number') {
    return Number.isSafeInteger(typed) && typed >= 1 ? BigInt(typed) : null;
  }
  return /^[1-9][0-9]{0,77}$/.test(typed) ? BigInt(typed) : null;
};

/**
 * The number of units to buy: DEFAULT_PURCHASE_UNITS when nothing was
 * requested (never everything available: a 500-unit listing shown at 0.01
 * must not pre-fill 5); a valid requested number kept to what is available;
 * null for anything that is not a whole number of at least one (X23: the
 * modal says why and disables Buy — it used to buy one unit).
 */
export const clampPurchaseQuantity = (
  requested: string | number | bigint | undefined,
  available: bigint,
): bigint | null => {
  const max = available > 1n ? available : 1n;
  if (requested === undefined) {
    return DEFAULT_PURCHASE_UNITS > max ? max : DEFAULT_PURCHASE_UNITS;
  }
  const units = parseUnits(requested);
  if (units === null) return null;
  return units > max ? max : units;
};
