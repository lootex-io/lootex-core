import { getAddress } from 'viem';
import { feeDue } from '../../../order/order-shape';
import { ItemType } from '../../../seaport/types';
import { isNativeToken } from '../../../token/token';
import type { Token } from '../../../token/types';
import type { CurrencyAmount } from '../../../utils/currency-amount';

/**
 * Fee items of a new order: each recipient's share of the price of one unit,
 * rounded down, times the quantity — exactly what the server requires
 * (`feeDue` of order-shape.ts, basis points, integer arithmetic), and a
 * multiple of the quantity so that every partial fill is exact.
 *
 * Coinciding recipients (review 3, T6), the same rules as the validator:
 * - a fee whose recipient is the maker is not built (a listing keeps that
 *   share in its proceeds; an offer would only pay its maker back, and the
 *   validator refuses such an item);
 * - one address due several fees gets ONE item, the sum of its fees, each
 *   rounded on its own.
 * A fee that rounds to 0 is left out: Seaport refuses a zero-amount item.
 * A percentage `parseFeePercent` refuses (e.g. 1e-7) throws.
 */
export const formatFeeConsiderations = ({
  fees,
  totalPrice,
  quantity = 1n,
  maker,
}: {
  fees: { percentage: number | string; recipient: `0x${string}` }[];
  totalPrice: CurrencyAmount<Token>;
  quantity?: bigint;
  /** the order's maker: no fee item is built for it */
  maker: `0x${string}`;
}) => {
  const total = totalPrice.quotient();
  const due = new Map<string, { recipient: `0x${string}`; amount: bigint }>();
  for (const fee of fees) {
    const key = fee.recipient.toLowerCase();
    if (key === maker.toLowerCase()) continue;
    const entry = due.get(key) ?? { recipient: fee.recipient, amount: 0n };
    entry.amount += feeDue(total, quantity, fee.percentage);
    due.set(key, entry);
  }
  return [...due.values()]
    .filter((fee) => fee.amount > 0n)
    .map((fee) => ({
      itemType:
        ItemType[isNativeToken(totalPrice.currency) ? 'NATIVE' : 'ERC20'],
      token: getAddress(totalPrice.currency.address),
      identifier: '0',
      amount: fee.amount.toString(),
      recipient: fee.recipient,
    }));
};
