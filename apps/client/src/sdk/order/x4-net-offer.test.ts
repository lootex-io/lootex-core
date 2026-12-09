/**
 * Review 6, X4: "a better offer needs no acceptance" compared the GROSS offer
 * (`summary.receives`), so a refetched offer of 1.01 WETH carrying a 0.50
 * WETH "fee" counted as better than the 1.0 WETH clicked, went through
 * without the seller accepting it, and the banner stated the gross.
 *
 * Now: an offer is better only when the seller NETS more (the checked net
 * per unit against the net the fee policy leaves of the shown price; for a
 * listing, the buyer's total outflow), the banner states the net, and an
 * order whose fees exceed the fee policy is refused client-side (shape check
 * with the fee context; Marketplace.acceptOffers reads the policy itself
 * when the caller does not hand it one).
 */
import { describe, expect, it, vi } from 'vitest';

const getOrders = vi.fn();
const getPlatformFeeInfo = vi.fn();
const getAsset = vi.fn();
vi.mock('../api/api-client', () => ({
  createApiClient: () => ({
    orders: { getOrders, getPlatformFeeInfo },
    assets: { getAsset },
  }),
}));

import { formatOrderParams } from '../marketplace/helpers/seaport/format-order-params';
import { Marketplace } from '../marketplace/marketplace';
import type { CreateOrderType } from '../marketplace/types';
import { SEAPORT_ADDRESS } from '../seaport/constants';
import { formatOrder } from '../seaport/format-order';
import { NATIVE, WETH9 } from '../token/constants';
import { CurrencyAmount } from '../utils/currency-amount';
import {
  type FeePolicy,
  OrderShapeError,
  type OfferOrder,
  getFulfillerSummary,
  toOfferOrder,
} from './shape-check';
import { priceDifference } from './trade-intent';
import type { LootexOrder } from './types';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;
const user = '0x2000000000000000000000000000000000000002' as const;
const market = '0x3000000000000000000000000000000000000003' as const;
const nft = '0x0721000000000000000000000000000000000721' as const;

const built = (
  orderType: CreateOrderType,
  price: string,
  feePercent: number,
): LootexOrder => {
  const currency = orderType === 'LISTING' ? NATIVE[chainId] : WETH9[chainId];
  const input = formatOrderParams({
    tokenAddress: nft,
    tokenId: '7',
    tokenType: 'ERC721',
    unitPrice: CurrencyAmount.fromFormattedAmount(currency, price),
    quantity: 1,
    duration: new Date(Date.now() + 24 * 3600 * 1000),
    orderType,
    fees: feePercent ? [{ percentage: feePercent, recipient: market }] : [],
    accountAddress: maker,
  });
  return {
    hash: `0x${'11'.repeat(32)}`,
    chainId,
    exchangeAddress: SEAPORT_ADDRESS,
    category: orderType === 'LISTING' ? 'listing' : 'offer',
    offerer: maker,
    endTime: Math.floor(Date.now() / 1000) + 3600,
    considerationCriteria: [],
    seaportOrder: {
      parameters: formatOrder({ ...input, offerer: maker, counter: '0' }),
      signature: `0x${'ab'.repeat(65)}`,
    },
  } as unknown as LootexOrder;
};

/** the marketplace charges 2.5 % to `market`; no creator fee */
const policy: FeePolicy = {
  marketplace: { recipient: market, percent: '2.5' },
  creator: () => null,
};

const shown = { unitPrice: '1.0', currencySymbol: 'WETH' };

describe('X4: a better offer is one that nets the seller more', () => {
  it('a higher gross offer whose fee exceeds the policy is refused (client shape check with the fee context)', () => {
    const bait = built('OFFER', '1.01', 49.5); // 1.01 offered, ~0.5 "fee"
    expect(() => priceDifference({ ...bait, unitsToFill: 1n }, shown, policy)).toThrow(
      OrderShapeError,
    );
  });

  it('without a fee policy nothing can be judged better: the change must be accepted', () => {
    const bait = built('OFFER', '1.01', 49.5);
    expect(priceDifference({ ...bait, unitsToFill: 1n }, shown)?.needsAcceptance).toBe(true);
  });

  it('a higher offer within the policy is better, and the difference states the NET', () => {
    const better = built('OFFER', '1.01', 2.5);
    const difference = priceDifference({ ...better, unitsToFill: 1n }, shown, policy);
    expect(difference?.needsAcceptance).toBe(false);
    // 1.01 - 2.5 % = 0.98475 net now; 1.0 - 2.5 % = 0.975 net shown
    expect(difference?.checked.net).toBe(984750000000000000n);
    expect(difference?.shown.net).toBe(975000000000000000n);
  });

  it('a lower offer needs acceptance, even one that carries no fee at all', () => {
    // 0.99 with no fee nets 0.99 > 0.975 (1.0 - 2.5 %), but the gross fell:
    // a fee the order does not carry is not a reason to skip the seller's
    // acceptance - only a higher gross that also nets more is better
    const lowerGross = built('OFFER', '0.99', 0);
    expect(
      priceDifference({ ...lowerGross, unitsToFill: 1n }, shown, policy)?.needsAcceptance,
    ).toBe(true);
  });

  it('listings: better is a lower total outflow for the buyer (the price paid, fees included)', () => {
    const listing = built('LISTING', '0.9', 2.5);
    const difference = priceDifference(
      { ...listing, unitsToFill: 1n },
      { unitPrice: '1.0', currencySymbol: 'ETH' },
      policy,
    );
    expect(difference?.needsAcceptance).toBe(false);
    expect(difference?.checked.net).toBe(getFulfillerSummary(listing).pays);
  });

  it('another currency symbol always needs acceptance (product default)', () => {
    const better = built('OFFER', '2', 2.5);
    expect(
      priceDifference({ ...better, unitsToFill: 1n }, { unitPrice: '1', currencySymbol: 'ETH' }, policy)
        ?.needsAcceptance,
    ).toBe(true);
  });
});

describe('X4: Marketplace.acceptOffers refuses an offer whose fees exceed the policy', () => {
  const unreachable = {
    getPublicClient: () => {
      throw new Error('chain read reached');
    },
    baseUrl: 'http://api.test/api',
  } as unknown as ConstructorParameters<typeof Marketplace>[0]['client'];

  const intentOf = (order: LootexOrder) => {
    const summary = getFulfillerSummary(order);
    return {
      orderHash: order.hash,
      contract: nft,
      tokenId: '7',
      units: summary.units,
      currency: summary.currency.address,
      pays: summary.pays,
      receives: summary.receives,
    };
  };

  it('with the policy handed in', async () => {
    const bait = toOfferOrder(built('OFFER', '1.01', 49.5)) as OfferOrder;
    await expect(
      new Marketplace({ client: unreachable }).acceptOffers({
        chainId,
        orders: [bait],
        accountAddress: user,
        intents: [intentOf(bait)],
        feePolicy: policy,
      }),
    ).rejects.toThrow(OrderShapeError);
  });

  it('with the policy read from the API when the caller hands none', async () => {
    getPlatformFeeInfo.mockResolvedValue({ platformFee: '2.5', platformFeeAddress: market });
    getAsset.mockResolvedValue({
      collectionCreatorFee: '0',
      collectionCreatorFeeAddress: null,
      collectionIsCreatorFee: false,
    });
    const bait = toOfferOrder(built('OFFER', '1.01', 49.5)) as OfferOrder;
    await expect(
      new Marketplace({ client: unreachable }).acceptOffers({
        chainId,
        orders: [bait],
        accountAddress: user,
        intents: [intentOf(bait)],
      }),
    ).rejects.toThrow(OrderShapeError);
    expect(getPlatformFeeInfo).toHaveBeenCalled();
    expect(getAsset).toHaveBeenCalledWith({
      chainShortName: expect.any(String),
      contractAddress: nft,
      tokenId: '7',
    });
  });

  it('an offer within the policy passes the check (and goes on to read the chain)', async () => {
    const fair = toOfferOrder(built('OFFER', '1.01', 2.5)) as OfferOrder;
    await expect(
      new Marketplace({ client: unreachable }).acceptOffers({
        chainId,
        orders: [fair],
        accountAddress: user,
        intents: [intentOf(fair)],
        feePolicy: policy,
      }),
    ).rejects.toThrow('chain read reached');
  });
});

describe('X6: Marketplace.acceptOffers refuses an offer without the caller\'s asset', () => {
  it('an intent with no contract or no token id is refused before anything else', async () => {
    const offer = toOfferOrder(built('OFFER', '1', 2.5)) as OfferOrder;
    const summary = getFulfillerSummary(offer);
    const intent = {
      orderHash: offer.hash,
      contract: nft,
      tokenId: '7',
      units: summary.units,
      currency: summary.currency.address,
      pays: summary.pays,
      receives: summary.receives,
    };
    const marketplace = new Marketplace({
      client: {
        getPublicClient: () => {
          throw new Error('chain read reached');
        },
      } as never,
    });
    for (const missing of [{ contract: '' }, { tokenId: undefined }, { tokenId: '' }]) {
      await expect(
        marketplace.acceptOffers({
          chainId,
          orders: [offer],
          accountAddress: user,
          intents: [{ ...intent, ...missing } as never],
          feePolicy: policy,
        }),
      ).rejects.toThrow(/only for the asset the caller shows/);
    }
  });
});
