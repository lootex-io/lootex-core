import { describe, expect, it } from 'vitest';
import { formatOrderParams } from '@/sdk/marketplace/helpers/seaport/format-order-params';
import { type ListingOrder, type LootexOrder, toListingOrder } from '@/sdk/exports/order';
import { formatOrder } from '@/sdk/seaport/format-order';
import { NATIVE } from '@/sdk/token/constants';
import { CurrencyAmount } from '@/sdk/utils/currency-amount';
import {
  clampPurchaseQuantity,
  getAvailableUnits,
  isErc1155Listing,
} from './quantity';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;

/**
 * A listing exactly as the sell modal builds it (the helpers read the checked
 * shape now, so the fixture is a real order, not a bare offer item).
 */
const orderOf = (offerItem: {
  itemType: number;
  startAmount: string;
  endAmount: string;
  availableAmount?: string;
}): ListingOrder => {
  const input = formatOrderParams({
    tokenAddress: '0x0721000000000000000000000000000000000721',
    tokenId: '7',
    tokenType: offerItem.itemType === 3 ? 'ERC1155' : 'ERC721',
    unitPrice: CurrencyAmount.fromFormattedAmount(NATIVE[chainId], '0.1'),
    quantity: Number(offerItem.startAmount),
    duration: new Date(Date.now() + 3600_000),
    orderType: 'LISTING',
    fees: [],
    accountAddress: maker,
  });
  const parameters = formatOrder({ ...input, offerer: maker, counter: '0' });
  parameters.offer[0] = {
    ...parameters.offer[0],
    ...(offerItem.availableAmount ? { availableAmount: offerItem.availableAmount } : {}),
  } as (typeof parameters.offer)[0];
  return toListingOrder({
    hash: `0x${'11'.repeat(32)}`,
    chainId,
    category: 'listing',
    offerer: maker,
    seaportOrder: { parameters, signature: '0x' },
  } as unknown as LootexOrder);
};

describe('isErc1155Listing', () => {
  it('is true only when the offered item is an ERC-1155 token', () => {
    expect(
      isErc1155Listing(
        orderOf({ itemType: 3, startAmount: '10', endAmount: '10' }),
      ),
    ).toBe(true);
    expect(
      isErc1155Listing(
        orderOf({ itemType: 2, startAmount: '1', endAmount: '1' }),
      ),
    ).toBe(false);
  });
});

describe('getAvailableUnits', () => {
  it('reads the units left of a partially filled listing', () => {
    expect(
      getAvailableUnits(
        orderOf({
          itemType: 3,
          startAmount: '10',
          endAmount: '10',
          availableAmount: '4',
        }),
      ),
    ).toBe(4n);
  });

  it('falls back to the listed amount', () => {
    expect(
      getAvailableUnits(
        orderOf({ itemType: 3, startAmount: '10', endAmount: '10' }),
      ),
    ).toBe(10n);
  });
});

describe('clampPurchaseQuantity', () => {
  // V15 (review 5): the card and the cart show one unit's price; the modal
  // used to pre-fill every available unit (500 x 0.01 = "You will pay 5")
  it('buys one unit when nothing was requested, never everything available', () => {
    expect(clampPurchaseQuantity(undefined, 7n)).toBe(1n);
    expect(clampPurchaseQuantity(undefined, 500n)).toBe(1n);
  });

  it('keeps a quantity within range', () => {
    expect(clampPurchaseQuantity('3', 7n)).toBe(3n);
    expect(clampPurchaseQuantity(7, 7n)).toBe(7n);
    expect(clampPurchaseQuantity(2n, 7n)).toBe(2n);
  });

  it('clamps a valid quantity to the available amount', () => {
    expect(clampPurchaseQuantity('8', 7n)).toBe(7n);
    expect(clampPurchaseQuantity(undefined, 0n)).toBe(1n);
  });

  // review 6, X23 (WG H7): invalid typed input is refused (null: the modal
  // says why and disables Buy), no longer bought as one unit / truncated
  it('an empty, non-numeric, zero, negative or fractional input is no quantity', () => {
    expect(clampPurchaseQuantity('0', 7n)).toBeNull();
    expect(clampPurchaseQuantity('-2', 7n)).toBeNull();
    expect(clampPurchaseQuantity('', 7n)).toBeNull();
    expect(clampPurchaseQuantity('abc', 7n)).toBeNull();
    expect(clampPurchaseQuantity('2.9', 7n)).toBeNull();
  });
});
