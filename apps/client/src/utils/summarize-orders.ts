import type { LootexOrder } from '@/sdk/exports/order';
import { getFulfillerSummary } from '@/sdk/exports/order';
import type { Token } from '@/sdk/exports/token';
import { CurrencyAmount } from '@/sdk/exports/utils';

/**
 * What the purchase modal shows as "You will pay": for every order, the
 * currency Seaport will actually take from the buyer, read from the order's
 * own consideration (sdk/order/shape-check.ts) for the units being bought —
 * not the price the order book states. An order of any other shape throws
 * (strictValidateOrders has already filtered those out).
 */
export const summarizeOrders = <T extends LootexOrder>(orders: T[]) => {
  const currencyAmountsByOrders = orders.map((order) => {
    const summary = getFulfillerSummary(order);
    // "You will pay" is a buyer's figure: an offer here would hide that its
    // fulfilment hands over the fulfiller's NFT (S3)
    if (summary.kind !== 'listing') {
      throw new Error(`Order ${order.hash} is a ${summary.kind}, not a listing`);
    }
    return new CurrencyAmount(summary.currency as Token, summary.pays);
  });

  const currencyAmounts = Object.entries(
    currencyAmountsByOrders.reduce<
      Record<string, Record<string, CurrencyAmount<Token>>>
    >((previous, current) => {
      // calculate total token amount with different symbol and chainId
      const previousCurrencyAmount =
        previous?.[current.currency.chainId]?.[current.currency.symbol];

      const currencyAmount = previousCurrencyAmount?.add(current) ?? current;

      previous[current.currency.chainId] = {
        ...(previous[current.currency.chainId] ?? {}),
        [current.currency.symbol]: currencyAmount,
      };
      return previous;
    }, {}),
  ).flatMap(([, chainCurrencyAmounts]) => {
    return Object.entries(chainCurrencyAmounts).map(([, currencyAmount]) => {
      return currencyAmount;
    });
  });

  return {
    orders,
    currencyAmounts,
  };
};
