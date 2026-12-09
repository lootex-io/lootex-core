import { formatFeeConsiderations } from '@/sdk/exports/marketplace';
import type { Token } from '@/sdk/exports/token';
import { CurrencyAmount } from '@/sdk/exports/utils';

type Fee = { percentage: number; recipient: `0x${string}` };

/**
 * What one listing pays out, computed with the SAME fee items the order is
 * signed with (`formatFeeConsiderations`: each fee on the price of one unit,
 * rounded down, times the quantity; no fee to the seller itself; one item per
 * recipient). The sell modal's "You will receive" used to apply the
 * percentages to the whole price with fractions, and charged a seller who is
 * itself a fee recipient its own fee — not what the order pays (review 3).
 * Throws for a price or quantity the order builder would refuse.
 */
export const listingBreakdown = ({
  currency,
  price,
  quantity,
  platformFees,
  creatorFees,
  seller,
}: {
  currency: Token;
  /** unit price as typed */
  price: string;
  quantity: string;
  platformFees: readonly Fee[];
  creatorFees: readonly Fee[];
  /** the connected wallet: no fee item is built for it */
  seller?: `0x${string}`;
}) => {
  const units = BigInt(quantity);
  const unit = CurrencyAmount.fromFormattedAmount(currency, price || '0');
  const total = unit.quotient() * units;
  const totalPrice = CurrencyAmount.fromRawAmount(currency, total);
  const maker = seller ?? (`0x${'0'.repeat(40)}` as const);
  const sum = (fees: readonly Fee[]) =>
    formatFeeConsiderations({
      fees: [...fees],
      totalPrice,
      quantity: units,
      maker,
    }).reduce((acc, item) => acc + BigInt(item.amount), 0n);
  const serviceFee = sum(platformFees);
  const creatorFee = sum(creatorFees);
  return {
    totalPrice: total,
    serviceFee,
    creatorFee,
    revenue: total - serviceFee - creatorFee,
  };
};
