import { isAddressEqual } from 'viem';

declare const checkedTransactionBrand: unique symbol;

/**
 * A transaction whose target and value were compared against what the SDK
 * expected. The wallet hook only accepts this type, so a raw `{ to, data, value }`
 * object built in a feature does not type-check.
 * Only `checkTransaction` creates it (enforced by `src/architecture.test.ts`).
 */
export type CheckedTransaction = {
  readonly to: `0x${string}`;
  readonly data: `0x${string}`;
  readonly value: bigint;
  readonly [checkedTransactionBrand]: true;
};

export type UncheckedTransaction = {
  to: `0x${string}`;
  data: `0x${string}`;
  value?: bigint;
};

export type ExpectedTransaction = {
  /** The only contract this transaction may call */
  to: `0x${string}`;
  /** Native value it must carry, 0 when left out */
  value?: bigint;
  /** What `to` is, for the error message (e.g. "configured Seaport") */
  label?: string;
};

/**
 * Last check before a transaction can be handed to the wallet: throws when the
 * target is not the expected contract or the value differs from the expected
 * value (default 0), and brands the result.
 */
export const checkTransaction = (
  transaction: UncheckedTransaction,
  expected: ExpectedTransaction,
): CheckedTransaction => {
  if (!isAddressEqual(transaction.to, expected.to)) {
    throw new Error(
      `Refusing to send: transaction target ${transaction.to} is not the ${
        expected.label ?? 'expected contract'
      } ${expected.to}`,
    );
  }

  const value = transaction.value ?? 0n;
  const expectedValue = expected.value ?? 0n;
  if (value !== expectedValue) {
    throw new Error(
      `Refusing to send: transaction value ${value} does not match the expected value ${expectedValue}`,
    );
  }

  return {
    to: transaction.to,
    data: transaction.data,
    value,
  } as CheckedTransaction;
};
