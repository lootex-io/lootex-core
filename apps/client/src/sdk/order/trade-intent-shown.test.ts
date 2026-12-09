/**
 * Review 4, U11 / B7: the trade intent carries what the clicked component
 * showed (the NFT and the per-unit price), and the SDK compares the checked
 * order with THAT — not with values derived from the same order.
 */
import { describe, expect, it } from 'vitest';
import { formatOrderParams } from '../marketplace/helpers/seaport/format-order-params';
import type { CreateOrderType } from '../marketplace/types';
import { SEAPORT_ADDRESS } from '../seaport/constants';
import { formatOrder } from '../seaport/format-order';
import { NATIVE, WETH9 } from '../token/constants';
import { CurrencyAmount } from '../utils/currency-amount';
import { getFulfillerSummary } from './shape-check';
import {
  TradeIntentError,
  assertTradeIntents,
  checkedUnitPrice,
  isShownAsset,
  priceDifference,
} from './trade-intent';
import type { LootexOrder } from './types';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;
const market = '0x3000000000000000000000000000000000000003' as const;
const nft = '0x0721000000000000000000000000000000000721' as const;
const otherNft = '0x0722000000000000000000000000000000000722' as const;

const built = (
  orderType: CreateOrderType,
  { price = '0.5', quantity = 1, tokenId = '7', contract = nft as `0x${string}` } = {},
): LootexOrder => {
  const currency = orderType === 'LISTING' ? NATIVE[chainId] : WETH9[chainId];
  const input = formatOrderParams({
    tokenAddress: contract,
    tokenId: orderType === 'COLLECTION_OFFER' ? '0' : tokenId,
    tokenType: quantity > 1 ? 'ERC1155' : 'ERC721',
    unitPrice: CurrencyAmount.fromFormattedAmount(currency, price),
    quantity,
    duration: new Date(Date.now() + 24 * 3600 * 1000),
    orderType,
    fees: [{ percentage: 2.5, recipient: market }],
    accountAddress: maker,
  });
  const parameters = formatOrder({ ...input, offerer: maker, counter: '0' });
  return {
    hash: `0x${'11'.repeat(32)}`,
    chainId,
    exchangeAddress: SEAPORT_ADDRESS,
    category: orderType === 'LISTING' ? 'listing' : 'offer',
    offerer: maker,
    endTime: Math.floor(Date.now() / 1000) + 3600,
    considerationCriteria: [],
    seaportOrder: { parameters, signature: `0x${'ab'.repeat(65)}` },
  } as unknown as LootexOrder;
};

/** The intent of a modal line whose identity and price come from the click. */
const intentFor = (
  order: LootexOrder,
  shown: { contract: string; tokenId: string; unitPrice: string | number; currencySymbol: string },
) => {
  const summary = getFulfillerSummary(order);
  return {
    orderHash: order.hash,
    contract: shown.contract,
    tokenId: shown.tokenId,
    units: summary.units,
    currency: summary.currency.address,
    pays: summary.pays,
    receives: summary.receives,
    shown: { unitPrice: shown.unitPrice, currencySymbol: shown.currencySymbol },
  };
};

describe('U11: the checked order is compared with what was clicked', () => {
  it('the per-unit price of a listing (what one unit costs) and of an offer (gross per unit)', () => {
    const listing = built('LISTING', { price: '0.25', quantity: 4 });
    expect(checkedUnitPrice(listing).amount).toBe(250_000_000_000_000_000n);
    expect(checkedUnitPrice(listing).currency.symbol).toBe(NATIVE[chainId].symbol);
    const offer = built('OFFER', { price: '0.3' });
    expect(checkedUnitPrice(offer).amount).toBe(300_000_000_000_000_000n);
  });

  it('the same price, as a decimal string or as the float the order book stores, is no difference', () => {
    const listing = built('LISTING', { price: '0.01' });
    const symbol = NATIVE[chainId].symbol;
    expect(priceDifference(listing, { unitPrice: '0.01', currencySymbol: symbol })).toBeUndefined();
    // a `real` column: 0.009999999776482582 as a JS number
    expect(
      priceDifference(listing, { unitPrice: Math.fround(0.01), currencySymbol: symbol }),
    ).toBeUndefined();
    expect(
      priceDifference(listing, { unitPrice: `${Math.fround(0.01)}`, currencySymbol: symbol }),
    ).toBeUndefined();
    expect(
      priceDifference(built('LISTING', { price: '0.0000001' }), {
        unitPrice: '1e-7',
        currencySymbol: symbol,
      }),
    ).toBeUndefined();
  });

  it('another price, another currency or an unreadable shown price is a difference, with both prices', () => {
    const listing = built('LISTING', { price: '0.03' });
    const symbol = NATIVE[chainId].symbol;
    const lower = priceDifference(listing, { unitPrice: '0.001', currencySymbol: symbol });
    expect(lower).toEqual({
      // net (review 6, X4): for a listing, the buyer's outflow per unit
      shown: { price: '0.001', symbol, net: 1_000_000_000_000_000n },
      checked: { amount: 30_000_000_000_000_000n, net: 30_000_000_000_000_000n, symbol, decimals: 18 },
      // dearer than shown: the buyer must accept it (review 5 default)
      needsAcceptance: true,
    });
    // 3 parts per million off is a change (the float column is good to 1 ppm)
    expect(priceDifference(listing, { unitPrice: '0.0300001', currencySymbol: symbol })).toBeDefined();
    expect(priceDifference(listing, { unitPrice: '0.03', currencySymbol: 'WETH' })).toBeDefined();
    expect(priceDifference(listing, { unitPrice: '', currencySymbol: symbol })).toBeDefined();
    expect(priceDifference(listing, { unitPrice: '-0.03', currencySymbol: symbol })).toBeDefined();
    expect(
      priceDifference(listing, { unitPrice: '0.0300000000000000001', currencySymbol: symbol }),
    ).toBeDefined();
  });

  it('isShownAsset: the order is for the contract, token id and hash clicked', () => {
    const listing = built('LISTING', { tokenId: '47' });
    expect(isShownAsset(listing, { contract: nft, tokenId: '47', orderHash: listing.hash })).toBe(true);
    expect(isShownAsset(listing, { contract: nft.toUpperCase().replace('0X', '0x'), tokenId: 47n })).toBe(true);
    expect(isShownAsset(listing, { contract: nft, tokenId: '48' })).toBe(false);
    expect(isShownAsset(listing, { contract: otherNft, tokenId: '47' })).toBe(false);
    expect(isShownAsset(listing, { contract: nft, tokenId: '047' })).toBe(false);
    expect(isShownAsset(listing, { orderHash: `0x${'22'.repeat(32)}` })).toBe(false);
    // a collection offer: the contract only, the token is the one picked later
    const collection = built('COLLECTION_OFFER');
    expect(isShownAsset(collection, { contract: nft })).toBe(true);
    expect(isShownAsset(collection, { contract: otherNft })).toBe(false);
  });

  it('B7: an order substituted under the clicked hash (another token, consistent order-book fields) is refused', () => {
    const clicked = { contract: nft, tokenId: '47', unitPrice: '0.03', currencySymbol: NATIVE[chainId].symbol };
    const substituted = built('LISTING', { tokenId: '48', price: '0.03' });
    expect(() => assertTradeIntents([substituted], [intentFor(substituted, clicked)])).toThrow(
      /token #48, shown as #47/,
    );
    const right = built('LISTING', { tokenId: '47', price: '0.03' });
    expect(() => assertTradeIntents([right], [intentFor(right, clicked)])).not.toThrow();
  });

  it('B7: an order that charges another per-unit price than shown is refused by the SDK', () => {
    const symbol = NATIVE[chainId].symbol;
    const order = built('LISTING', { tokenId: '47', price: '0.03', quantity: 5 });
    const shownCheap = { contract: nft, tokenId: '47', unitPrice: '0.001', currencySymbol: symbol };
    expect(() => assertTradeIntents([order], [intentFor(order, shownCheap)])).toThrow(TradeIntentError);
    expect(() =>
      assertTradeIntents([order], [intentFor(order, { ...shownCheap, unitPrice: 0.03 })]),
    ).not.toThrow();
    // a partial fill: still the per-unit price
    const partial = { ...order, unitsToFill: 2n } as LootexOrder;
    expect(() =>
      assertTradeIntents([partial], [intentFor(partial, { ...shownCheap, unitPrice: '0.03' })]),
    ).not.toThrow();
    // an offer: the gross per unit, in the offer's currency
    const offer = built('OFFER', { tokenId: '47', price: '0.2' });
    expect(() =>
      assertTradeIntents(
        [offer],
        [intentFor(offer, { contract: nft, tokenId: '47', unitPrice: '0.2', currencySymbol: 'WETH' })],
      ),
    ).not.toThrow();
    expect(() =>
      assertTradeIntents(
        [offer],
        [intentFor(offer, { contract: nft, tokenId: '47', unitPrice: '0.2', currencySymbol: symbol })],
      ),
    ).toThrow(TradeIntentError);
  });

  // review 5, orchestrator default (NOT yet confirmed by the product owner):
  // a change in the user's favour is shown but needs no explicit acceptance
  it('a better price needs no acceptance; a worse, other-currency or unreadable one does', () => {
    const symbol = NATIVE[chainId].symbol;
    const listing = built('LISTING', { price: '0.03' });
    // the listing now costs less than the clicked 0.05
    expect(priceDifference(listing, { unitPrice: '0.05', currencySymbol: symbol })?.needsAcceptance).toBe(false);
    expect(priceDifference(listing, { unitPrice: 0.05, currencySymbol: symbol })?.needsAcceptance).toBe(false);
    // more than the clicked 0.01
    expect(priceDifference(listing, { unitPrice: '0.01', currencySymbol: symbol })?.needsAcceptance).toBe(true);
    expect(priceDifference(listing, { unitPrice: '0.05', currencySymbol: 'WETH' })?.needsAcceptance).toBe(true);
    expect(priceDifference(listing, { unitPrice: '', currencySymbol: symbol })?.needsAcceptance).toBe(true);
    // an offer: the seller receives; more than shown, netting more under the
    // fee policy, is in their favour (review 6, X4: judged on the net, so
    // only with the fee policy; without one every change needs acceptance)
    const offer = built('OFFER', { price: '0.2' });
    const policy = { marketplace: { recipient: market, percent: '2.5' }, creator: () => null };
    expect(priceDifference(offer, { unitPrice: '0.1', currencySymbol: 'WETH' }, policy)?.needsAcceptance).toBe(false);
    expect(priceDifference(offer, { unitPrice: '0.1', currencySymbol: 'WETH' })?.needsAcceptance).toBe(true);
    expect(priceDifference(offer, { unitPrice: '0.3', currencySymbol: 'WETH' }, policy)?.needsAcceptance).toBe(true);
    // the SDK itself still refuses any price but the one the intent carries:
    // the modal hands it the checked price it showed
    const shownHigh = { contract: nft, tokenId: '7', unitPrice: '0.05', currencySymbol: symbol };
    expect(() => assertTradeIntents([listing], [intentFor(listing, shownHigh)])).toThrow(TradeIntentError);
  });
});
