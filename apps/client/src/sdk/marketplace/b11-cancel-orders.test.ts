/**
 * Review 4, B11 (client cancel): `cancelOrders` reads each order's status by
 * the hash Seaport computes from the parameters the cancel sends (not the
 * order book's `hash` claim), and puts every live order in one action.
 */
import { describe, expect, it, vi } from 'vitest';
import { decodeFunctionData } from 'viem';
import { SEAPORT_1_6_ABI } from '../seaport/abi';
import { SEAPORT_ADDRESS } from '../seaport/constants';
import type { LootexOrder } from '../order/types';
import { Marketplace } from './marketplace';

const chainId = 1868;
const params = (salt: string) => ({
  offerer: '0x1000000000000000000000000000000000000001',
  zone: '0x0000000000000000000000000000000000000000',
  offer: [],
  consideration: [],
  orderType: 0,
  startTime: '0',
  endTime: '1',
  zoneHash: `0x${'00'.repeat(32)}`,
  salt,
  conduitKey: `0x${'00'.repeat(32)}`,
  counter: '0',
});
const order = (salt: string, hash: string, exchangeAddress: string = SEAPORT_ADDRESS) =>
  ({
    hash,
    chainId,
    exchangeAddress,
    seaportOrder: { parameters: params(salt), signature: '0x' },
  }) as unknown as LootexOrder;

/** A chain where the order with salt "1" is cancelled; its real hash is 0x…01. */
const clientOf = () => {
  const readContract = vi.fn(async ({ functionName, args }: { functionName: string; args: unknown[] }) => {
    if (functionName === 'getOrderHash') {
      const salt = (args[0] as { salt: string }).salt;
      return `0x${salt.padStart(64, '0')}`;
    }
    if (functionName === 'getOrderStatus') {
      const cancelled = args[0] === `0x${'1'.padStart(64, '0')}`;
      return [false, cancelled, 0n, 0n];
    }
    throw new Error(functionName);
  });
  return {
    readContract,
    client: { getPublicClient: () => ({ readContract }) } as unknown as ConstructorParameters<
      typeof Marketplace
    >[0]['client'],
  };
};

describe('B11: cancelOrders', () => {
  it('a live order whose order-book hash names a cancelled order is still cancelled', async () => {
    const { client } = clientOf();
    // the book says hash 0x…01 (cancelled); the parameters are salt 2 (live)
    const live = order('2', `0x${'1'.padStart(64, '0')}`);
    const execution = await new Marketplace({ client }).cancelOrders({ chainId, orders: [live] });
    expect(execution.actions).toHaveLength(1);
    expect(execution.actions[0].ordersToCancel).toEqual([live]);
  });

  it('every live order in ONE action, whatever the case of its exchange address; the cancelled one left out', async () => {
    const { client } = clientOf();
    const a = order('2', '0xa', SEAPORT_ADDRESS.toLowerCase());
    const b = order('3', '0xb', SEAPORT_ADDRESS.toUpperCase().replace('0X', '0x'));
    const done = order('1', '0xc');
    const execution = await new Marketplace({ client }).cancelOrders({ chainId, orders: [a, b, done] });
    expect(execution.actions).toHaveLength(1);
    const tx = await execution.actions[0].buildTransaction();
    const decoded = decodeFunctionData({ abi: SEAPORT_1_6_ABI, data: tx.data as `0x${string}` });
    expect(decoded.functionName).toBe('cancel');
    expect((decoded.args?.[0] as unknown as { salt: bigint }[]).map((p) => p.salt)).toEqual([2n, 3n]);
  });

  it('nothing live: no action (the modal says "already cancelled")', async () => {
    const { client } = clientOf();
    const execution = await new Marketplace({ client }).cancelOrders({ chainId, orders: [order('1', '0xc')] });
    expect(execution.actions).toEqual([]);
  });
});
