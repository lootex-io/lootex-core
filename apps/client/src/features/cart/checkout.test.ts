import { formatOrderParams } from '@/sdk/marketplace/helpers/seaport/format-order-params';
import type { CreateOrderType } from '@/sdk/marketplace/types';
import type { LootexOrder } from '@/sdk/exports/order';
import { formatOrder } from '@/sdk/seaport/format-order';
import { NATIVE, WETH9 } from '@/sdk/token/constants';
import { CurrencyAmount } from '@/sdk/utils/currency-amount';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PURCHASE_UNITS } from '../purchase/quantity';
import { cartTotals, listingsForCheckout } from './checkout';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;

const built = (orderType: CreateOrderType, hashByte: string): LootexOrder => {
  const currency = orderType === 'LISTING' ? NATIVE[chainId] : WETH9[chainId];
  const input = formatOrderParams({
    tokenAddress: '0x0721000000000000000000000000000000000721',
    tokenId: '7',
    tokenType: 'ERC721',
    unitPrice: CurrencyAmount.fromFormattedAmount(currency, '0.5'),
    quantity: 1,
    duration: new Date(Date.now() + 3600_000),
    orderType,
    fees: [],
    accountAddress: maker,
  });
  const parameters = formatOrder({ ...input, offerer: maker, counter: '0' });
  return {
    hash: `0x${hashByte.repeat(32)}`,
    chainId,
    category: orderType === 'LISTING' ? 'listing' : 'offer',
    offerer: maker,
    seaportOrder: { parameters, signature: '0x' },
  } as unknown as LootexOrder;
};

describe('cart checkout (S3 audit): only the listings the cart asked for', () => {
  const a = built('LISTING', 'aa');
  const b = built('OFFER', 'bb');
  const c = built('LISTING', 'cc');

  it('an offer among the answers is not bought', () => {
    const { listings, refused } = listingsForCheckout([a, b], new Set([a.hash, b.hash]));
    expect(listings.map((o) => o.hash)).toEqual([a.hash]);
    expect(refused).toBe(1);
  });

  it('an order the cart did not ask for is ignored, duplicates once', () => {
    const { listings, refused } = listingsForCheckout([a, c, a], new Set([a.hash]));
    expect(listings.map((o) => o.hash)).toEqual([a.hash]);
    expect(refused).toBe(0);
  });
});

describe('V15: the cart button total is the sum of quantity x unit price', () => {
  it('each line counts the units the purchase modal buys by default (one)', () => {
    expect(DEFAULT_PURCHASE_UNITS).toBe(1n);
    expect(
      cartTotals([
        { perPrice: '0.01', priceSymbol: 'ETH' },
        { perPrice: '0.02', priceSymbol: 'ETH' },
        { perPrice: '1', priceSymbol: 'WETH' },
      ]),
    ).toEqual([
      { priceSymbol: 'ETH', totalPrice: '0.03' },
      { priceSymbol: 'WETH', totalPrice: '1' },
    ]);
  });

  it('a line with a quantity counts quantity x unit price', () => {
    expect(cartTotals([{ perPrice: '0.01', priceSymbol: 'ETH', quantity: 3n }])).toEqual([
      { priceSymbol: 'ETH', totalPrice: '0.03' },
    ]);
  });

  it('is exact: no float rounding of small or long prices', () => {
    expect(
      cartTotals([
        { perPrice: '0.00000001', priceSymbol: 'ETH' },
        { perPrice: '0.00000001', priceSymbol: 'ETH' },
      ]),
    ).toEqual([{ priceSymbol: 'ETH', totalPrice: '0.00000002' }]);
    expect(
      cartTotals([
        { perPrice: '0.1', priceSymbol: 'ETH' },
        { perPrice: '0.2', priceSymbol: 'ETH' },
        { perPrice: '123456789.123456789123456789', priceSymbol: 'ETH' },
      ]),
    ).toEqual([{ priceSymbol: 'ETH', totalPrice: '123456789.423456789123456789' }]);
  });
});
