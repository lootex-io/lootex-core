import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  erc721Abi,
  isAddressEqual,
  maxInt256,
} from 'viem';
import { SEAPORT_ADDRESS } from '../seaport/constants';
import { ItemType } from '../seaport/types';
import {
  type CheckedTransaction,
  checkTransaction,
} from './checked-transaction';

/**
 * Throws unless the approval calldata grants `expectedOperator` and nobody else.
 * Reads the encoded bytes, so it also catches a builder that encoded the wrong
 * argument.
 */
export const assertApprovalOperator = (
  data: `0x${string}`,
  expectedOperator: `0x${string}`,
) => {
  const decoded = (() => {
    try {
      return decodeFunctionData({ abi: erc20Abi, data });
    } catch {
      return decodeFunctionData({ abi: erc721Abi, data });
    }
  })();

  if (
    decoded.functionName !== 'approve' &&
    decoded.functionName !== 'setApprovalForAll'
  ) {
    throw new Error(
      `Refusing to send: ${decoded.functionName} is not an approval`,
    );
  }

  const operator = decoded.args?.[0] as `0x${string}`;
  if (!isAddressEqual(operator, expectedOperator)) {
    throw new Error(
      `Refusing to send: approval grants ${operator}, not the configured operator ${expectedOperator}`,
    );
  }
};

/**
 * Approval of one token for one operator: `approve(operator, max)` for ERC-20,
 * `setApprovalForAll(operator, true)` for ERC-721 / ERC-1155. The transaction
 * targets the token being approved and carries no value.
 */
export const buildApprovalTransaction = ({
  token,
  itemType,
  operator,
  amount,
}: {
  token: `0x${string}`;
  itemType: ItemType;
  operator: `0x${string}`;
  /** ERC-20 only: approve exactly this much instead of an unlimited amount */
  amount?: bigint;
}): CheckedTransaction => {
  const data =
    itemType === ItemType.ERC20
      ? encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [operator, amount ?? maxInt256],
        })
      : encodeFunctionData({
          abi: erc721Abi,
          functionName: 'setApprovalForAll',
          args: [operator, true],
        });

  assertApprovalOperator(data, operator);

  return checkTransaction(
    { to: token, data },
    { to: token, label: 'token being approved' },
  );
};

/** Approval for the configured Seaport, the only operator orders settle through. */
export const buildSeaportApprovalTransaction = ({
  token,
  itemType,
  operator = SEAPORT_ADDRESS,
  amount,
}: {
  token: `0x${string}`;
  itemType: ItemType;
  /** ERC-20 only: approve exactly this much (a fulfilment) */
  amount?: bigint;
  /** Must be the configured Seaport; passed by callers that read allowances for it */
  operator?: `0x${string}`;
}): CheckedTransaction => {
  if (!isAddressEqual(operator, SEAPORT_ADDRESS)) {
    throw new Error(
      `Refusing to approve ${operator}: it is not the configured Seaport ${SEAPORT_ADDRESS}`,
    );
  }
  return buildApprovalTransaction({ token, itemType, operator, amount });
};
