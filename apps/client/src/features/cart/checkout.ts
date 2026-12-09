import { type ListingOrder, asListingOrder } from '@/sdk/exports/order';
import type { LootexOrder } from '@/sdk/exports/order';
import { Fraction } from '@/sdk/exports/utils';
import { DEFAULT_PURCHASE_UNITS } from '../purchase/quantity';

/**
 * The orders the order book returned for the cart, as `ListingOrder`s: only
 * orders whose hash the cart asked for (an answer can not add orders), and
 * only listings by their own Seaport parameters (an offer is never bought,
 * S3). `refused` counts the cart items that did not make it.
 */
export const listingsForCheckout = (
  orders: LootexOrder[],
  requested: ReadonlySet<string>,
): { listings: ListingOrder[]; refused: number } => {
  const seen = new Set<string>();
  const listings: ListingOrder[] = [];
  for (const order of orders) {
    const hash = `${order.hash}`.toLowerCase();
    if (!requested.has(hash) || seen.has(hash)) continue;
    const listing = asListingOrder(order);
    if (listing) {
      seen.add(hash);
      listings.push(listing);
    }
  }
  return { listings, refused: requested.size - listings.length };
};

/**
 * The cart button's total per currency (review 5, V15): the sum of quantity x
 * unit price over the lines, exact (decimal fractions, not floats). A line
 * without a quantity counts DEFAULT_PURCHASE_UNITS, what the purchase modal
 * buys of it until the buyer asks for more.
 */
export const cartTotals = (
  items: { perPrice: string; priceSymbol: string; quantity?: bigint }[],
): { priceSymbol: string; totalPrice: string }[] => {
  const totals = new Map<string, Fraction>();
  for (const item of items) {
    let unitPrice: Fraction;
    try {
      unitPrice = Fraction.fromDecimal(item.perPrice);
    } catch {
      continue; // no readable price: nothing to add (the modal checks the order itself)
    }
    const line = unitPrice.multiply(item.quantity ?? DEFAULT_PURCHASE_UNITS);
    totals.set(item.priceSymbol, (totals.get(item.priceSymbol) ?? new Fraction(0n)).add(line));
  }
  return [...totals].map(([priceSymbol, total]) => ({
    priceSymbol,
    totalPrice: exactDecimal(total),
  }));
};

/** A sum of decimal prices as a plain decimal string, without trailing zeros. */
const exactDecimal = (value: Fraction) => {
  const fixed = value.toFixed(36, 'ROUND_DOWN');
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
};
