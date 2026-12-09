import { encodeFunctionData } from 'viem';
import { erc20WrappedAbi } from '../abi/erc20-wrapped';
import {
  type CheckedTransaction,
  checkTransaction,
} from '../marketplace/checked-transaction';
import { WETH9 } from './constants';
import type { Token } from './types';

/**
 * Wraps `amount` of native currency with `deposit()` on the chain's wrapped
 * native token. Refuses any other token, so the value can only go to the
 * configured WETH9 contract.
 */
export const buildWrapTransaction = (
  token: Token,
  amount: bigint,
): CheckedTransaction => {
  const wrappedNative = WETH9[token.chainId];
  if (!wrappedNative) {
    throw new Error(`No wrapped native token known for chain ${token.chainId}`);
  }
  if (amount <= 0n) {
    throw new Error('Amount to wrap has to be positive');
  }

  return checkTransaction(
    {
      to: token.address,
      data: encodeFunctionData({
        abi: erc20WrappedAbi,
        functionName: 'deposit',
      }),
      value: amount,
    },
    {
      to: wrappedNative.address,
      value: amount,
      label: `wrapped native token (${wrappedNative.symbol})`,
    },
  );
};
