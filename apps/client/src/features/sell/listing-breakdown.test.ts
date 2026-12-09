import { CurrencyAmount, Fraction } from '@/sdk/exports/utils';
import { formatOrderParams } from '@/sdk/marketplace/helpers/seaport/format-order-params';
import { NATIVE } from '@/sdk/token/constants';
import { describe, expect, it } from 'vitest';
import { listingBreakdown } from './listing-breakdown';

const chainId = 1868;
const ETH = NATIVE[chainId];
const seller = '0x1000000000000000000000000000000000000001' as const;
const market = '0x3000000000000000000000000000000000000003' as const;
const creator = '0x6000000000000000000000000000000000000006' as const;

/** What the order the sell modal signs pays its seller. */
const signedProceeds = (
  price: string,
  quantity: string,
  fees: { percentage: number; recipient: `0x${string}` }[],
) => {
  const input = formatOrderParams({
    tokenAddress: '0x0721000000000000000000000000000000000721',
    tokenId: '1',
    tokenType: quantity === '1' ? 'ERC721' : 'ERC1155',
    unitPrice: CurrencyAmount.fromFormattedAmount(ETH, price),
    quantity,
    duration: new Date(Date.now() + 3600_000),
    orderType: 'LISTING',
    fees,
    accountAddress: seller,
  });
  return (
    input.consideration as unknown as { recipient: string; amount: string }[]
  )
    .filter((item) => item.recipient.toLowerCase() === seller)
    .reduce((sum, item) => sum + BigInt(item.amount), 0n);
};

/** The baseline modal's formula: percentages of the whole price, as fractions, own fee included. */
const oldRevenue = (
  price: string,
  quantity: string,
  platform: number,
  creatorPct: number,
) => {
  const total = CurrencyAmount.fromFormattedAmount(ETH, price).multiply(
    quantity,
  );
  const service = total.multiply(Fraction.fromDecimal(platform).divide(100));
  const creatorFee = total.multiply(
    Fraction.fromDecimal(creatorPct).divide(100),
  );
  return BigInt(total.subtract(service).subtract(creatorFee).quotient());
};

describe('"You will receive" in the sell modal is what the signed listing pays the seller', () => {
  const cases: [
    string,
    string,
    number,
    `0x${string}`,
    number,
    `0x${string}`,
  ][] = [
    ['1', '1', 2.5, market, 5, creator],
    ['0.000000000000000039', '1', 2.5, market, 5, creator],
    ['0.333333333333333333', '7', 2.5, market, 7.77, creator],
    ['1', '1', 2.5, market, 5, seller], // the seller is the creator-fee recipient
    ['1', '3', 2.5, seller, 5, creator], // the seller is the marketplace fee recipient
    ['1', '1', 2.5, creator, 5, creator], // one address due both fees
  ];
  it.each(cases)(
    '%s x %s',
    (price, quantity, platformPct, platformTo, creatorPct, creatorTo) => {
      const platformFees = [{ percentage: platformPct, recipient: platformTo }];
      const creatorFees = [{ percentage: creatorPct, recipient: creatorTo }];
      const shown = listingBreakdown({
        currency: ETH,
        price,
        quantity,
        platformFees,
        creatorFees,
        seller,
      });
      expect(shown.revenue).toBe(
        signedProceeds(price, quantity, [...platformFees, ...creatorFees]),
      );
      expect(shown.serviceFee + shown.creatorFee + shown.revenue).toBe(
        shown.totalPrice,
      );
    },
  );

  it('the old formula showed a creator-fee recipient its own fee deducted (and rounded differently)', () => {
    const fees = [
      { percentage: 2.5, recipient: market },
      { percentage: 5, recipient: seller },
    ];
    expect(oldRevenue('1', '1', 2.5, 5)).not.toBe(
      signedProceeds('1', '1', fees),
    );
    expect(oldRevenue('0.000000000000000039', '1', 2.5, 5)).not.toBe(
      signedProceeds('0.000000000000000039', '1', [
        { percentage: 2.5, recipient: market },
        { percentage: 5, recipient: creator },
      ]),
    );
  });
});
