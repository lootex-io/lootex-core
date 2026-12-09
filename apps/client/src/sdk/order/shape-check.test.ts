import { describe, expect, it, vi } from 'vitest';

vi.mock('../marketplace/helpers/batch-validate-orders', () => ({
  batchValidateOrders: async ({ orders }: { orders: unknown[] }) =>
    orders.map(() => true),
}));
vi.mock('../marketplace/helpers/check-is-order-fulfillable', () => ({
  checkIsOrderFulfillable: async () => true,
  simulateValidateOrder: async () => true,
}));

import { formatOrderParams } from '../marketplace/helpers/seaport/format-order-params';
import { Marketplace } from '../marketplace/marketplace';
import type { CreateOrderType } from '../marketplace/types';
import { SEAPORT_ADDRESS } from '../seaport/constants';
import { formatOrder } from '../seaport/format-order';
import { NATIVE, WETH9 } from '../token/constants';
import { CurrencyAmount } from '../utils/currency-amount';
import getCriteriaResolvers from '../marketplace/helpers/get-criteria-resolvers';
import {
  type ListingOrder,
  OrderKindError,
  asListingOrder,
  asOfferOrder,
  assertOrderKind,
  orderUnits,
  toListingOrder,
  toOfferOrder,
} from './shape-check';
import type { LootexOrder } from './types';
import type { UsableOrder } from './usable';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;
const buyer = '0x2000000000000000000000000000000000000002' as const;
const market = '0x3000000000000000000000000000000000000003' as const;
const creator = '0x6000000000000000000000000000000000000006' as const;
const nft = '0x0721000000000000000000000000000000000721' as const;

/** An order exactly as the sell / make-offer modals build it, as the order book returns it. */
const built = (
  orderType: CreateOrderType,
  tokenType: 'ERC721' | 'ERC1155' = 'ERC721',
  quantity = 1,
): UsableOrder => {
  const currency = orderType === 'LISTING' ? NATIVE[chainId] : WETH9[chainId];
  const input = formatOrderParams({
    tokenAddress: nft,
    tokenId: orderType === 'COLLECTION_OFFER' ? '0' : '7',
    tokenType,
    unitPrice: CurrencyAmount.fromFormattedAmount(currency, '0.5'),
    quantity,
    duration: new Date(Date.now() + 24 * 3600 * 1000),
    orderType,
    fees: [
      { percentage: 2.5, recipient: market },
      { percentage: 5, recipient: creator },
    ],
    accountAddress: maker,
  });
  const parameters = formatOrder({ ...input, offerer: maker, counter: '0' });
  return {
    hash: `0x${'11'.repeat(32)}`,
    chainId,
    exchangeAddress: SEAPORT_ADDRESS,
    category: orderType === 'LISTING' ? 'listing' : 'offer',
    offerType: orderType === 'COLLECTION_OFFER' ? 'Collection' : 'Normal',
    offerer: maker,
    endTime: Math.floor(Date.now() / 1000) + 3600,
    considerationCriteria: [],
    seaportOrder: { parameters, signature: `0x${'ab'.repeat(65)}` },
  } as unknown as UsableOrder;
};

/** A client whose chain reads are never reached: the kind check comes first. */
const unreachableClient = {
  getPublicClient: () => {
    throw new Error('chain read reached');
  },
} as unknown as ConstructorParameters<typeof Marketplace>[0]['client'];

describe('S3: an offer can never enter the buy path', () => {
  it('toListingOrder / toOfferOrder brand by the Seaport parameters, not the label', () => {
    expect(() => toListingOrder(built('OFFER'))).toThrow(OrderKindError);
    expect(() => toListingOrder(built('COLLECTION_OFFER'))).toThrow(OrderKindError);
    expect(() => toOfferOrder(built('LISTING'))).toThrow(OrderKindError);
    expect(toListingOrder(built('LISTING'))).toBeTruthy();
    expect(toOfferOrder(built('OFFER'))).toBeTruthy();
    expect(asListingOrder(built('OFFER'))).toBeUndefined();
    expect(asOfferOrder(built('LISTING'))).toBeUndefined();
  });

  it('an offer relabelled as a listing is refused (the shape decides)', () => {
    const relabelled = { ...built('OFFER'), category: 'listing' } as LootexOrder;
    expect(() => toListingOrder(relabelled)).toThrow();
  });

  it('assertOrderKind throws for an offer cast to ListingOrder (types bypassed)', () => {
    const smuggled = built('OFFER') as unknown as ListingOrder;
    expect(() => assertOrderKind([smuggled], 'listing')).toThrow(/not a listing.*NFT/);
  });

  it('Marketplace.buyListings refuses an offer before reading the chain', async () => {
    const marketplace = new Marketplace({ client: unreachableClient });
    const smuggled = built('OFFER') as unknown as ListingOrder;
    await expect(
      marketplace.buyListings({ chainId, orders: [smuggled], accountAddress: buyer, intents: [] }),
    ).rejects.toThrow(OrderKindError);
    const offers = [toOfferOrder(built('OFFER'))] as unknown as ListingOrder[];
    await expect(
      marketplace.buyListings({ chainId, orders: offers, accountAddress: buyer, intents: [] }),
    ).rejects.toThrow(OrderKindError);
  });

  it('Marketplace.acceptOffers refuses a listing before reading the chain', async () => {
    const marketplace = new Marketplace({ client: unreachableClient });
    const listing = toListingOrder(built('LISTING')) as never;
    await expect(
      marketplace.acceptOffers({ chainId, orders: [listing], accountAddress: buyer, intents: [] }),
    ).rejects.toThrow(OrderKindError);
  });
});

describe('S13: strictValidateOrders refuses an order of another Seaport', () => {
  it('a foreign exchange address is invalid even when every chain check passes', async () => {
    const marketplace = new Marketplace({ client: unreachableClient });
    const foreign = {
      ...built('LISTING'),
      exchangeAddress: '0x00000000000000ADc04C56Bf30aC9d3c0aAF14dC',
    } as LootexOrder;
    const [ours, theirs] = await marketplace.strictValidateOrders({
      chainId,
      orders: [built('LISTING'), foreign],
    });
    expect(ours.isValid).toBe(true);
    expect(theirs.isValid).toBe(false);
    expect(theirs.invalidReasons.join()).toMatch(/configured Seaport/);
  });
});

describe('S2: quantities and indexes come from the checked shape (BigInt)', () => {
  it.each([
    ['LISTING', 'ERC721', 1],
    ['LISTING', 'ERC1155', 12],
    ['OFFER', 'ERC721', 1],
    ['OFFER', 'ERC1155', 7],
    ['COLLECTION_OFFER', 'ERC721', 3],
    ['COLLECTION_OFFER', 'ERC1155', 9],
  ] as const)('%s %s x%d', (orderType, tokenType, quantity) => {
    const order = built(orderType, tokenType, quantity);
    expect(orderUnits(order)).toEqual({
      quantity: BigInt(quantity),
      available: BigInt(quantity),
    });
  });

  it('available is the NFT item availableAmount, capped at the quantity', () => {
    const order = built('OFFER', 'ERC1155', 7);
    const consideration = order.seaportOrder.parameters.consideration.map((item, i) =>
      i === 0 ? { ...item, availableAmount: '3' } : item,
    );
    const partly = {
      ...order,
      seaportOrder: { ...order.seaportOrder, parameters: { ...order.seaportOrder.parameters, consideration } },
    } as LootexOrder;
    expect(orderUnits(partly)?.available).toBe(3n);
  });

  it('a malformed order has no units (tables show "--") instead of a lossy Number()', () => {
    const order = built('OFFER');
    const consideration = [...order.seaportOrder.parameters.consideration].reverse();
    const feeFirst = {
      ...order,
      seaportOrder: { ...order.seaportOrder, parameters: { ...order.seaportOrder.parameters, consideration } },
    } as LootexOrder;
    expect(orderUnits(feeFirst)).toBeUndefined();
  });

  it('a collection offer resolves its criteria at the NFT item index, one resolver per order', () => {
    const order = {
      ...built('COLLECTION_OFFER'),
      considerationCriteria: [{ identifier: '42', proof: [] }],
    } as LootexOrder;
    const listing = built('LISTING');
    expect(getCriteriaResolvers({ orders: [listing, order] })).toEqual([
      { orderIndex: 1n, index: 0n, side: 1, identifier: 42n, criteriaProof: [] },
    ]);
    expect(() => getCriteriaResolvers({ orders: [{ ...order, considerationCriteria: [] } as LootexOrder] })).toThrow(
      /exactly one token/,
    );
  });
});
