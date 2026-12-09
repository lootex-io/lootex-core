/**
 * Review 3, B5 / T7 / T14: the SDK compares what the UI says an order line
 * trades with what the order's Seaport parameters move, before anything is
 * built; and a fulfilment paid in an ERC-20 approves the user's open offers
 * in that token plus the spend. Seeded generator loop for the property.
 */
import { describe, expect, it, vi } from 'vitest';

const getOrders = vi.fn();
vi.mock('../api/api-client', () => ({
  createApiClient: () => ({ orders: { getOrders } }),
}));

import { zeroAddress } from 'viem';
import { formatOrderParams } from '../marketplace/helpers/seaport/format-order-params';
import { Marketplace } from '../marketplace/marketplace';
import { OpenOffersIncompleteError } from '../marketplace/offer-approval';
import type { CreateOrderType } from '../marketplace/types';
import { SEAPORT_ADDRESS } from '../seaport/constants';
import { formatOrder } from '../seaport/format-order';
import { NATIVE, WETH9 } from '../token/constants';
import { CurrencyAmount } from '../utils/currency-amount';
import {
  type ListingOrder,
  type OfferOrder,
  getFulfillerSummary,
  toListingOrder,
  toOfferOrder,
} from './shape-check';
import {
  type TradeIntent,
  TradeIntentError,
  assertTradeIntents,
} from './trade-intent';
import type { LootexOrder } from './types';
import type { UsableOrder } from './usable';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;
const user = '0x2000000000000000000000000000000000000002' as const;
const market = '0x3000000000000000000000000000000000000003' as const;
const nft = '0x0721000000000000000000000000000000000721' as const;
const otherNft = '0x0722000000000000000000000000000000000722' as const;
const WETH = WETH9[chainId].address.toLowerCase();

const built = (
  orderType: CreateOrderType,
  {
    quantity = 1,
    tokenId = '7',
    native = orderType === 'LISTING',
    hash = `0x${'11'.repeat(32)}`,
  } = {},
): UsableOrder => {
  const currency = native ? NATIVE[chainId] : WETH9[chainId];
  const input = formatOrderParams({
    tokenAddress: nft,
    tokenId: orderType === 'COLLECTION_OFFER' ? '0' : tokenId,
    tokenType: quantity > 1 ? 'ERC1155' : 'ERC721',
    unitPrice: CurrencyAmount.fromFormattedAmount(currency, '0.5'),
    quantity,
    duration: new Date(Date.now() + 24 * 3600 * 1000),
    orderType,
    fees: [{ percentage: 2.5, recipient: market }],
    accountAddress: maker,
  });
  const parameters = formatOrder({ ...input, offerer: maker, counter: '0' });
  return {
    hash,
    chainId,
    exchangeAddress: SEAPORT_ADDRESS,
    category: orderType === 'LISTING' ? 'listing' : 'offer',
    offerer: maker,
    endTime: Math.floor(Date.now() / 1000) + 3600,
    considerationCriteria: [],
    seaportOrder: { parameters, signature: `0x${'ab'.repeat(65)}` },
  } as unknown as UsableOrder;
};

/** The intent a modal derives from what it shows: the asset, the units, the summary. */
const honest = (
  order: LootexOrder,
  tokenId: string,
  contract: string = nft,
): TradeIntent => {
  const summary = getFulfillerSummary(order);
  return {
    orderHash: order.hash,
    contract,
    tokenId,
    units: summary.units,
    currency: summary.currency.address,
    pays: summary.pays,
    receives: summary.receives,
  };
};

describe('B5: the trade the UI shows is the trade the order makes', () => {
  it('a listing, an item offer, a collection offer with the picked token: accepted', () => {
    const listing = built('LISTING');
    const offer = built('OFFER');
    const collection = {
      ...built('COLLECTION_OFFER'),
      considerationCriteria: [{ identifier: '42', proof: [] }],
    } as LootexOrder;
    expect(() =>
      assertTradeIntents([listing], [honest(listing, '7')]),
    ).not.toThrow();
    expect(() =>
      assertTradeIntents([offer], [honest(offer, '7')]),
    ).not.toThrow();
    expect(() =>
      assertTradeIntents([collection], [honest(collection, '42')]),
    ).not.toThrow();
  });

  it('T7: a collection offer accepted for a token of ANOTHER contract (same number) is refused', () => {
    const collection = {
      ...built('COLLECTION_OFFER'),
      considerationCriteria: [{ identifier: '42', proof: [] }],
    } as LootexOrder;
    expect(() =>
      assertTradeIntents([collection], [honest(collection, '42', otherNft)]),
    ).toThrow(/trades a token of 0x0721/);
  });

  it('T7: a collection offer resolved to another token than the one picked is refused', () => {
    const collection = {
      ...built('COLLECTION_OFFER'),
      considerationCriteria: [{ identifier: '43', proof: [] }],
    } as LootexOrder;
    expect(() =>
      assertTradeIntents([collection], [honest(collection, '42')]),
    ).toThrow(TradeIntentError);
  });

  it('T7: an item offer for another token id than the one shown is refused', () => {
    const offer = built('OFFER', { tokenId: '8' });
    expect(() => assertTradeIntents([offer], [honest(offer, '7')])).toThrow(
      /token #8, shown as #7/,
    );
  });

  it('a listing shown with another price, currency, quantity or hash is refused', () => {
    const listing = built('LISTING', { quantity: 4 });
    const good = honest(listing, '7');
    expect(() => assertTradeIntents([listing], [good])).not.toThrow();
    for (const bad of [
      { ...good, pays: good.pays - 1n },
      { ...good, receives: 1n },
      { ...good, currency: WETH },
      { ...good, units: 3n },
      { ...good, orderHash: `0x${'22'.repeat(32)}` },
      { ...good, tokenId: '07' },
    ]) {
      expect(() => assertTradeIntents([listing], [bad])).toThrow(
        TradeIntentError,
      );
    }
  });

  it('a partial ERC-1155 fill: the units and amounts shown must be those of the units filled', () => {
    const order = {
      ...built('LISTING', { quantity: 10 }),
      unitsToFill: 3n,
    } as LootexOrder;
    const shown = honest(order, '7');
    expect(shown.units).toBe(3n);
    expect(() => assertTradeIntents([order], [shown])).not.toThrow();
    const wholeOrder = { ...shown, units: 10n, pays: (shown.pays * 10n) / 3n };
    expect(() => assertTradeIntents([order], [wholeOrder])).toThrow(
      /fills 3 unit/,
    );
  });

  it('a missing, short or reordered list of intents is refused', () => {
    const a = built('LISTING', { hash: `0x${'aa'.repeat(32)}`, tokenId: '1' });
    const b = built('LISTING', { hash: `0x${'bb'.repeat(32)}`, tokenId: '2' });
    expect(() => assertTradeIntents([a, b], undefined)).toThrow(
      TradeIntentError,
    );
    expect(() => assertTradeIntents([a, b], [honest(a, '1')])).toThrow(
      TradeIntentError,
    );
    expect(() =>
      assertTradeIntents([a, b], [honest(b, '2'), honest(a, '1')]),
    ).toThrow(TradeIntentError);
    expect(() =>
      assertTradeIntents([a, b], [honest(a, '1'), honest(b, '2')]),
    ).not.toThrow();
  });

  it('property (seeded): any single field changed in an honest intent is refused', () => {
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const kinds: CreateOrderType[] = ['LISTING', 'OFFER', 'COLLECTION_OFFER'];
    for (let i = 0; i < 300; i++) {
      const kind = kinds[rnd(3)];
      const quantity = 1 + rnd(5);
      const tokenId = String(1 + rnd(99));
      let order = built(kind, { quantity, tokenId });
      if (kind === 'COLLECTION_OFFER') {
        order = {
          ...order,
          considerationCriteria: [{ identifier: tokenId, proof: [] }],
        } as UsableOrder;
      }
      if (quantity > 1)
        order = {
          ...order,
          unitsToFill: BigInt(1 + rnd(quantity)),
        } as UsableOrder;
      const good = honest(order, tokenId);
      expect(() => assertTradeIntents([order], [good])).not.toThrow();
      const field = rnd(6);
      const bad: TradeIntent =
        field === 0
          ? { ...good, contract: otherNft }
          : field === 1
            ? { ...good, tokenId: String(Number(tokenId) + 1) }
            : field === 2
              ? { ...good, units: good.units + 1n }
              : field === 3
                ? {
                    ...good,
                    currency:
                      good.currency === zeroAddress ? WETH : zeroAddress,
                  }
                : field === 4
                  ? { ...good, pays: good.pays + 1n }
                  : { ...good, receives: good.receives + 1n };
      expect(
        () => assertTradeIntents([order], [bad]),
        `${i} ${kind} field ${field}`,
      ).toThrow(TradeIntentError);
    }
  });
});

describe('B5: Marketplace.buyListings / acceptOffers check the intent before reading the chain', () => {
  const unreachable = {
    getPublicClient: () => {
      throw new Error('chain read reached');
    },
  } as unknown as ConstructorParameters<typeof Marketplace>[0]['client'];

  it('a mismatching intent is refused first', async () => {
    const marketplace = new Marketplace({ client: unreachable });
    const listing = toListingOrder(built('LISTING')) as ListingOrder;
    await expect(
      marketplace.buyListings({
        chainId,
        orders: [listing],
        accountAddress: user,
        intents: [{ ...honest(listing, '7'), contract: otherNft }],
      }),
    ).rejects.toThrow(TradeIntentError);
    const collection = toOfferOrder({
      ...built('COLLECTION_OFFER'),
      considerationCriteria: [{ identifier: '5', proof: [] }],
    } as LootexOrder) as OfferOrder;
    await expect(
      marketplace.acceptOffers({
        chainId,
        orders: [collection],
        accountAddress: user,
        intents: [{ ...honest(collection, '5'), contract: otherNft }],
      }),
    ).rejects.toThrow(TradeIntentError);
  });
});

describe('T14: a fulfilment in an ERC-20 keeps the open offers in it funded', () => {
  const openOffer = (amount: bigint) => {
    const order = built('OFFER', { hash: `0x${'cc'.repeat(32)}` });
    const parameters = { ...order.seaportOrder.parameters, offerer: user };
    parameters.offer = [
      {
        ...parameters.offer[0],
        startAmount: amount.toString(),
        endAmount: amount.toString(),
      },
    ];
    parameters.consideration = [
      { ...parameters.consideration[0], recipient: user },
    ];
    parameters.totalOriginalConsiderationItems = 1;
    return {
      ...order,
      offerer: user,
      isFillable: true,
      seaportOrder: { ...order.seaportOrder, parameters },
    };
  };
  const clientWith = (allowance: bigint) => {
    const readContract = vi.fn(
      async ({ functionName }: { functionName: string }) =>
        functionName === 'allowance' ? allowance : true,
    );
    return {
      readContract,
      client: {
        getPublicClient: () => ({ readContract }),
      } as unknown as ConstructorParameters<typeof Marketplace>[0]['client'],
    };
  };

  it('buying a WETH listing: required = open offers in WETH + the price; the approval re-reads and covers both', async () => {
    const listing = toListingOrder(
      built('LISTING', { native: false }),
    ) as ListingOrder;
    const price = getFulfillerSummary(listing).pays;
    getOrders.mockReset();
    getOrders.mockResolvedValue({
      orders: [openOffer(5n * 10n ** 17n)],
      pagination: { totalPage: 1, count: 1 },
    });
    // the allowance covers the price alone: the old code approved nothing more
    const { client } = clientWith(price);
    const execution = await new Marketplace({ client }).buyListings({
      chainId,
      orders: [listing],
      accountAddress: user,
      intents: [honest(listing, '7')],
    });
    const approvals = execution.actions.filter((a) => a.type === 'approve');
    expect(approvals).toHaveLength(1);
    const tx = await approvals[0].buildTransaction();
    const amount = BigInt(`0x${tx.data.slice(-64)}`);
    expect(amount).toBe(price + 5n * 10n ** 17n);
  });

  it('accepting an offer whose fees are paid in WETH counts the open WETH offers too', async () => {
    const offer = toOfferOrder(built('OFFER')) as OfferOrder;
    const fees = getFulfillerSummary(offer).pays;
    getOrders.mockReset();
    getOrders.mockResolvedValue({
      orders: [openOffer(10n ** 18n)],
      pagination: { totalPage: 1, count: 1 },
    });
    const { client } = clientWith(fees);
    const execution = await new Marketplace({ client }).acceptOffers({
      chainId,
      orders: [offer],
      accountAddress: user,
      intents: [honest(offer, '7')],
      // review 6, X4: the fee policy the modal shows the net with (2.5 % to market)
      feePolicy: { marketplace: { recipient: market, percent: '2.5' }, creator: () => null },
    });
    const approval = execution.actions.find(
      (a) => a.type === 'approve' && a.token.toLowerCase() === WETH,
    );
    expect(approval).toBeDefined();
    const tx = await approval?.buildTransaction();
    expect(BigInt(`0x${tx?.data.slice(-64)}`)).toBe(fees + 10n ** 18n);
  });

  it('an incomplete read of the open offers is surfaced, not ignored; accepted explicitly it goes on', async () => {
    const listing = toListingOrder(
      built('LISTING', { native: false }),
    ) as ListingOrder;
    getOrders.mockReset();
    getOrders.mockRejectedValue(new Error('down'));
    const { client } = clientWith(0n);
    const params = {
      chainId,
      orders: [listing],
      accountAddress: user,
      intents: [honest(listing, '7')],
    };
    await expect(
      new Marketplace({ client }).buyListings(params),
    ).rejects.toThrow(OpenOffersIncompleteError);
    const execution = await new Marketplace({ client }).buyListings({
      ...params,
      acceptIncompleteOpenOffers: true,
    });
    expect(execution.actions.some((a) => a.type === 'approve')).toBe(true);
  });

  it('a native purchase reads no open offers', async () => {
    const listing = toListingOrder(built('LISTING')) as ListingOrder;
    getOrders.mockReset();
    const { client } = clientWith(0n);
    await new Marketplace({ client }).buyListings({
      chainId,
      orders: [listing],
      accountAddress: user,
      intents: [honest(listing, '7')],
    });
    expect(getOrders).not.toHaveBeenCalled();
  });
});
