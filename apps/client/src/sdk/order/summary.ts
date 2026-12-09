import { isAddressEqual } from 'viem';
import { getChain } from '../chains/constants';
import { ItemType } from '../seaport/types';
import { NATIVE, WETH9 } from '../token/constants';
import type { Token } from '../token/types';
import { CurrencyAmount } from '../utils/currency-amount';
import { getFulfillerSummary, getOrderShape } from './shape-check';
import type { LootexOrder } from './types';

export const summarizeTokensOfOrders = (orders: LootexOrder[]) => {
  // from each order's checked shape (review 2, S2): the offered amount of an
  // offer, the fulfiller's payment for the units of a listing
  const tokensOfOrders = orders.map((order) => {
    const summary = getFulfillerSummary(order);
    const shape = getOrderShape(order);
    return {
      type: shape.currency.itemType === ItemType.ERC20 ? 'ERC20' : 'NATIVE',
      address: shape.currency.token as `0x${string}`,
      amount: summary.kind === 'listing' ? summary.pays : summary.receives,
      chainId: order.chainId,
    };
  });

  const tokens = Object.values(
    tokensOfOrders.reduce<
      Record<
        string,
        {
          address: `0x${string}`;
          amount: bigint;
          chainId: number;
          type: string;
        }
      >
    >((acc, current) => {
      const key = `${current.address}-${current.chainId}`;

      if (!acc[key]) {
        acc[key] = { ...current };
      } else {
        acc[key].amount += current.amount;
      }

      return acc;
    }, {}),
  );

  return tokens;
};

export const seaportTokenToCurrencyAmount = (token: {
  type: string;
  address: `0x${string}`;
  amount: bigint;
  chainId: number;
}) => {
  const chain = getChain(token.chainId);

  if (!chain) {
    throw new Error(
      `Chain not found for seaport token ${JSON.stringify(token)}`,
    );
  }

  let currency: Token;

  if (token.type === 'NATIVE') {
    currency = NATIVE[token.chainId];
  } else if (isAddressEqual(token.address, WETH9[token.chainId].address)) {
    currency = WETH9[token.chainId];
  } else {
    throw new Error(`Unknown seaport token ${JSON.stringify(token)}`);
  }

  return CurrencyAmount.fromRawAmount(currency, token.amount);
};
