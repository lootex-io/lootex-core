import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  zeroAddress,
  zeroHash,
} from 'viem';
import { describe, expect, it } from 'vitest';
import type { LootexOrder } from '../order/types';
import { SEAPORT_1_6_ABI } from '../seaport/abi';
import { SEAPORT_ADDRESS } from '../seaport/constants';
import { ItemType } from '../seaport/types';
import {
  assertApprovalOperator,
  buildApprovalTransaction,
  buildSeaportApprovalTransaction,
} from './approval-transaction';
import { buildCancelTransaction } from './cancel-orders';
import { checkTransaction } from './checked-transaction';

const target = '0x1000000000000000000000000000000000000001';
const other = '0x2000000000000000000000000000000000000002';
const token = '0x3000000000000000000000000000000000000003';
const foreignSeaport = '0x0000000000000068F116a894984e2DB1123eB395';

describe('checkTransaction', () => {
  it('brands a transaction with the expected target and value', () => {
    const tx = checkTransaction(
      { to: target, data: '0x1234', value: 5n },
      { to: target, value: 5n },
    );
    expect(tx).toEqual({ to: target, data: '0x1234', value: 5n });
  });

  it('defaults the expected value to 0', () => {
    expect(
      checkTransaction({ to: target, data: '0x' }, { to: target }).value,
    ).toBe(0n);
  });

  it('refuses another target', () => {
    expect(() =>
      checkTransaction(
        { to: other, data: '0x' },
        { to: target, label: 'configured Seaport' },
      ),
    ).toThrow(/target 0x2000.* is not the configured Seaport 0x1000/);
  });

  it('refuses another value', () => {
    expect(() =>
      checkTransaction({ to: target, data: '0x', value: 1n }, { to: target }),
    ).toThrow(/value 1 does not match the expected value 0/);
    expect(() =>
      checkTransaction({ to: target, data: '0x' }, { to: target, value: 2n }),
    ).toThrow(/value 0 does not match the expected value 2/);
  });
});

describe('approval transactions', () => {
  it('approves the configured Seaport on the token itself', () => {
    const tx = buildSeaportApprovalTransaction({
      token,
      itemType: ItemType.ERC20,
    });
    expect(tx.to).toBe(token);
    expect(tx.value).toBe(0n);
    const { functionName, args } = decodeFunctionData({
      abi: erc20Abi,
      data: tx.data,
    });
    expect(functionName).toBe('approve');
    expect(args[0]).toBe(SEAPORT_ADDRESS);
  });

  it('refuses to approve another operator for Seaport', () => {
    expect(() =>
      buildSeaportApprovalTransaction({
        token,
        itemType: ItemType.ERC721,
        operator: other,
      }),
    ).toThrow(/not the configured Seaport/);
  });

  it('reads the operator from the calldata', () => {
    const data = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [other, 1n],
    });
    expect(() => assertApprovalOperator(data, target)).toThrow(/grants 0x2000/);
    expect(
      buildApprovalTransaction({
        token,
        itemType: ItemType.ERC1155,
        operator: target,
      }).to,
    ).toBe(token);
  });
});

describe('buildCancelTransaction', () => {
  const order = (exchangeAddress: `0x${string}`) =>
    ({
      hash: `0x${'11'.repeat(32)}`,
      exchangeAddress,
      seaportOrder: {
        parameters: {
          offerer: target,
          zone: zeroAddress,
          offer: [],
          consideration: [],
          orderType: 0,
          startTime: '1',
          endTime: '2',
          zoneHash: zeroHash,
          salt: '1',
          conduitKey: zeroHash,
          counter: '0',
        },
      },
    }) as unknown as LootexOrder;

  it('cancels orders of the configured Seaport', () => {
    const tx = buildCancelTransaction({
      orders: [order(SEAPORT_ADDRESS)],
      seaportAddress: SEAPORT_ADDRESS,
    });
    expect(tx.to).toBe(SEAPORT_ADDRESS);
    expect(tx.value).toBe(0n);
    expect(
      decodeFunctionData({ abi: SEAPORT_1_6_ABI, data: tx.data }).functionName,
    ).toBe('cancel');
  });

  it('refuses an order of another exchange address', () => {
    expect(() =>
      buildCancelTransaction({
        orders: [order(SEAPORT_ADDRESS), order(foreignSeaport)],
        seaportAddress: SEAPORT_ADDRESS,
      }),
    ).toThrow(/not on the configured Seaport/);
  });
});
