import {
  type LootexOrder,
  TradeIntentError,
  assertTradeIntents,
} from '@/sdk/exports/order';
import { formatOrderParams } from '@/sdk/marketplace/helpers/seaport/format-order-params';
import type { CreateOrderType } from '@/sdk/marketplace/types';
import { SEAPORT_ADDRESS } from '@/sdk/seaport/constants';
import { formatOrder } from '@/sdk/seaport/format-order';
import { NATIVE, WETH9 } from '@/sdk/token/constants';
import { CurrencyAmount } from '@/sdk/utils/currency-amount';
import { describe, expect, it } from 'vitest';
import { purchaseIntents, reconcileWithShown, seenPriceChanges } from '../purchase/purchase-steps';
import {
  acceptOrdersAndIntents,
  offerLines,
  offerPerUnit,
  selectedAssets,
  selectionKey,
} from './offer-breakdown';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;
const nft = '0x0721000000000000000000000000000000000721' as const;
const otherNft = '0x0722000000000000000000000000000000000722' as const;

const built = (orderType: CreateOrderType, quantity = 1): LootexOrder => {
  const currency = orderType === 'LISTING' ? NATIVE[chainId] : WETH9[chainId];
  const input = formatOrderParams({
    tokenAddress: nft,
    tokenId: orderType === 'COLLECTION_OFFER' ? '0' : '7',
    tokenType: quantity > 1 ? 'ERC1155' : 'ERC721',
    unitPrice: CurrencyAmount.fromFormattedAmount(currency, '0.5'),
    quantity,
    duration: new Date(Date.now() + 3600_000),
    orderType,
    fees: [],
    accountAddress: maker,
  });
  return {
    hash: `0x${'11'.repeat(32)}`,
    chainId,
    exchangeAddress: SEAPORT_ADDRESS,
    category: orderType === 'LISTING' ? 'listing' : 'offer',
    offerer: maker,
    considerationCriteria: [],
    assets: [{ contractAddress: nft, assetTokenId: '7' }],
    seaportOrder: {
      parameters: formatOrder({ ...input, offerer: maker, counter: '0' }),
      signature: `0x${'ab'.repeat(65)}`,
    },
  } as unknown as LootexOrder;
};

describe('the modals hand the SDK what they show (B5, T7)', () => {
  it('purchase (U11): the asset CLICKED, not the order book\'s link, is checked against the listing', () => {
    const listing = built('LISTING');
    const clicked = [
      {
        orderHash: listing.hash,
        contract: nft,
        tokenId: '7',
        unitPrice: '0.5',
        currencySymbol: NATIVE[chainId].symbol,
      },
    ];
    expect(() =>
      assertTradeIntents([listing], purchaseIntents([listing], clicked)),
    ).not.toThrow();
    // clicked #7 of another contract: refused, whatever the order book links
    expect(() =>
      assertTradeIntents(
        [listing],
        purchaseIntents([listing], [{ ...clicked[0], contract: otherNft }]),
      ),
    ).toThrow(TradeIntentError);
    // the order book links the order consistently to the token it really
    // sells (#7) while the user clicked #8: an intent derived from the order
    // itself (the old purchaseIntents(orders)) let this through
    expect(() =>
      assertTradeIntents(
        [listing],
        purchaseIntents([listing], [{ ...clicked[0], tokenId: '8' }]),
      ),
    ).toThrow(/token #7, shown as #8/);
    // nothing clicked for this order: refused
    expect(() =>
      assertTradeIntents([listing], purchaseIntents([listing], [])),
    ).toThrow(TradeIntentError);
  });

  it('purchase (U11): a listing that charges another price than the one clicked is refused until accepted', () => {
    const listing = built('LISTING');
    const clicked = [
      {
        orderHash: listing.hash,
        contract: nft,
        tokenId: '7',
        unitPrice: '0.05',
        currencySymbol: NATIVE[chainId].symbol,
      },
    ];
    expect(() =>
      assertTradeIntents([listing], purchaseIntents([listing], clicked)),
    ).toThrow(/shown as 0.05/);
    // the user accepted the checked price shown in the modal
    expect(() =>
      assertTradeIntents(
        [listing],
        purchaseIntents([listing], clicked, new Set([listing.hash.toLowerCase()])),
      ),
    ).not.toThrow();
  });

  it('accept an offer (U11): the price clicked travels in the intent', () => {
    const offer = built('OFFER');
    const shownRight = { unitPrice: '0.5', currencySymbol: WETH9[chainId].symbol };
    const right = acceptOrdersAndIntents(
      offer,
      [{ contractAddress: nft, assetTokenId: '7' }],
      ['1'],
      false,
      shownRight,
    );
    expect(() => assertTradeIntents(right.orders, right.intents)).not.toThrow();
    const lower = acceptOrdersAndIntents(
      offer,
      [{ contractAddress: nft, assetTokenId: '7' }],
      ['1'],
      false,
      { ...shownRight, unitPrice: '0.9' },
    );
    expect(() => assertTradeIntents(lower.orders, lower.intents)).toThrow(
      TradeIntentError,
    );
  });

  it('accept a collection offer: an asset of another contract (same token number) is refused', () => {
    const offer = built('COLLECTION_OFFER', 2);
    const own = acceptOrdersAndIntents(
      offer,
      [{ contractAddress: nft, assetTokenId: '9' }],
      ['2'],
      true,
    );
    expect(() => assertTradeIntents(own.orders, own.intents)).not.toThrow();
    const foreign = acceptOrdersAndIntents(
      offer,
      [{ contractAddress: otherNft, assetTokenId: '9' }],
      ['2'],
      true,
    );
    expect(() => assertTradeIntents(foreign.orders, foreign.intents)).toThrow(
      /trades a token of/,
    );
  });

  it('accept an item offer: another token id than the one the offer asks for is refused', () => {
    const offer = built('OFFER');
    const wrong = acceptOrdersAndIntents(
      offer,
      [{ contractAddress: nft, assetTokenId: '8' }],
      ['1'],
      false,
    );
    expect(() => assertTradeIntents(wrong.orders, wrong.intents)).toThrow(
      /token #7, shown as #8/,
    );
  });

  it('accept a partial ERC-1155 fill: the units typed are the units filled', () => {
    const offer = built('OFFER', 5);
    const { orders, intents } = acceptOrdersAndIntents(
      offer,
      [{ contractAddress: nft, assetTokenId: '7' }],
      ['3'],
      false,
    );
    expect(orders[0].unitsToFill).toBe(3n);
    expect(intents[0].units).toBe(3n);
    expect(() => assertTradeIntents(orders, intents)).not.toThrow();
  });
});

describe('U11 / B7: the purchase modal against what was clicked', () => {
  it('kept, changed (another price) and refused (another NFT, nothing clicked)', () => {
    const listing = built('LISTING');
    const other = { ...built('LISTING'), hash: `0x${'22'.repeat(32)}` } as LootexOrder;
    const third = { ...built('LISTING'), hash: `0x${'33'.repeat(32)}` } as LootexOrder;
    const symbol = NATIVE[chainId].symbol;
    const result = reconcileWithShown(
      [listing, other, third],
      [
        { orderHash: listing.hash, contract: nft, tokenId: '7', unitPrice: 0.5, currencySymbol: symbol },
        // clicked at 0.4: the order charges 0.5
        { orderHash: other.hash.toUpperCase().replace('0X', '0x'), contract: nft, tokenId: '7', unitPrice: '0.4', currencySymbol: symbol },
        // clicked #9: the order is for #7
        { orderHash: third.hash, contract: nft, tokenId: '9', unitPrice: '0.5', currencySymbol: symbol },
      ],
    );
    expect(result.kept.map((o) => o.hash)).toEqual([listing.hash, other.hash]);
    expect(result.changed.map((c) => c.order.hash)).toEqual([other.hash]);
    expect(result.changed[0].difference.shown.price).toBe('0.4');
    expect(result.changed[0].difference.checked.amount).toBe(500_000_000_000_000_000n);
    expect(result.refused.map((o) => o.hash)).toEqual([third.hash]);
    expect(reconcileWithShown([listing], undefined).refused).toEqual([listing]);
  });
});

describe('review 5 default: a cheaper listing than clicked needs no acceptance', () => {
  // orchestrator default, NOT yet confirmed by the product owner
  it('cheaper: shown and bought at the checked price without a click; dearer: only once accepted', () => {
    const symbol = NATIVE[chainId].symbol;
    const cheaper = built('LISTING'); // charges 0.5
    const dearer = { ...built('LISTING'), hash: `0x${'22'.repeat(32)}` } as LootexOrder;
    const shown = [
      { orderHash: cheaper.hash, contract: nft, tokenId: '7', unitPrice: '0.6', currencySymbol: symbol },
      { orderHash: dearer.hash, contract: nft, tokenId: '7', unitPrice: '0.4', currencySymbol: symbol },
    ];
    const { kept, changed } = reconcileWithShown([cheaper, dearer], shown);
    expect(changed.map((c) => [c.order.hash, c.difference.needsAcceptance])).toEqual([
      [cheaper.hash, false],
      [dearer.hash, true],
    ]);
    // nothing accepted yet: the cheaper line counts as seen at its checked price
    const seen = seenPriceChanges(changed, new Set());
    expect([...seen]).toEqual([cheaper.hash.toLowerCase()]);
    expect(() => assertTradeIntents([cheaper], purchaseIntents([cheaper], shown, seen))).not.toThrow();
    expect(() => assertTradeIntents([dearer], purchaseIntents([dearer], shown, seen))).toThrow(TradeIntentError);
    // the dearer one once the buyer accepted it
    const accepted = seenPriceChanges(changed, new Set([dearer.hash.toLowerCase()]));
    expect(() => assertTradeIntents(kept, purchaseIntents(kept, shown, accepted))).not.toThrow();
  });
});

describe('U15: the instant-sell list selects by contract and token id, and shows the net', () => {
  const a = { contractAddress: nft, assetTokenId: '1' } as const;
  const b = { contractAddress: nft, assetTokenId: '2' } as const;
  const c = { contractAddress: otherNft, assetTokenId: '1' } as const;
  it('a refetch that reorders the rows keeps the ticked items, a vanished row is not sold', () => {
    const selection = { [selectionKey(b)]: true };
    expect(selectedAssets([a, b], selection)).toEqual([b]);
    // reordered: still #2 (by index it would have been #1)
    expect(selectedAssets([b, a], selection)).toEqual([b]);
    // #2 gone after a refetch: nothing, not whatever took its place
    expect(selectedAssets([a, c], selection)).toEqual([]);
    // the same number in another contract is another key
    expect(selectionKey(a)).not.toBe(selectionKey(c));
  });

  it('per unit: gross and the net the seller keeps after the fee items of the offer', () => {
    const input = formatOrderParams({
      tokenAddress: nft,
      tokenId: '0',
      tokenType: 'ERC721',
      unitPrice: CurrencyAmount.fromFormattedAmount(WETH9[chainId], '1'),
      quantity: 2,
      duration: new Date(Date.now() + 3600_000),
      orderType: 'COLLECTION_OFFER',
      fees: [{ percentage: 2.5, recipient: '0x3000000000000000000000000000000000000003' }],
      accountAddress: maker,
    });
    const offer = {
      ...built('COLLECTION_OFFER', 2),
      seaportOrder: {
        parameters: formatOrder({ ...input, offerer: maker, counter: '0' }),
        signature: `0x${'ab'.repeat(65)}`,
      },
    } as unknown as LootexOrder;
    expect(offerPerUnit(offer)).toEqual({ gross: '1', net: '0.975', symbol: WETH9[chainId].symbol });
    // execute / success lines: the net for the units of each item
    expect(offerLines(offer, ['1', '2']).map((l) => Number(l.price))).toEqual([0.975, 1.95]);
  });
});

