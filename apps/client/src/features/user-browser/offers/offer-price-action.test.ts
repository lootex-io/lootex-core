import { formatOrderParams } from '@/sdk/marketplace/helpers/seaport/format-order-params';
import type { CreateOrderType } from '@/sdk/marketplace/types';
import type { LootexOrder } from '@/sdk/exports/order';
import { formatOrder } from '@/sdk/seaport/format-order';
import { NATIVE, WETH9 } from '@/sdk/token/constants';
import { CurrencyAmount } from '@/sdk/utils/currency-amount';
import { describe, expect, it } from 'vitest';
import { offerPriceAction } from './offer-price-action';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;
const visitor = '0x2000000000000000000000000000000000000002' as const;

const built = (orderType: CreateOrderType): LootexOrder => {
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
    hash: `0x${'11'.repeat(32)}`,
    chainId,
    category: orderType === 'LISTING' ? 'listing' : 'offer',
    offerer: maker,
    seaportOrder: { parameters, signature: '0x' },
  } as unknown as LootexOrder;
};

describe('S3: the user-profile Offers tab never offers a purchase', () => {
  it('a visitor who does not hold the NFT sees the price only', () => {
    expect(offerPriceAction({ order: built('OFFER'), viewer: visitor, holds: false })).toBe('price');
  });
  it('the holder of the NFT may accept', () => {
    expect(offerPriceAction({ order: built('OFFER'), viewer: visitor, holds: true })).toBe('accept');
    expect(offerPriceAction({ order: built('COLLECTION_OFFER'), viewer: visitor, holds: true })).toBe('accept');
  });
  it('the maker sees the price; no wallet sees the price', () => {
    expect(offerPriceAction({ order: built('OFFER'), viewer: maker, holds: true })).toBe('price');
    expect(offerPriceAction({ order: built('OFFER'), viewer: undefined, holds: true })).toBe('price');
  });
  it('a listing in this table is shown, never accepted', () => {
    expect(offerPriceAction({ order: built('LISTING'), viewer: visitor, holds: true })).toBe('price');
  });
});
