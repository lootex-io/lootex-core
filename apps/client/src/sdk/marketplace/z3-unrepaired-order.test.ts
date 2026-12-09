/**
 * Review 8, Z3: since review 7 the API answers `seaportOrder: null` for a
 * legacy order whose signed parameters it could not repair. Every SDK path
 * that read `order.seaportOrder.parameters` threw a TypeError, which aborted
 * the WHOLE batch (one such listing in a cart made every other listing
 * unbuyable) and left the maker unable to cancel from the UI.
 *
 * Now: the order is refused per order, with an explanation; the others are
 * checked as before. A cancel of such an order explains why it cannot be
 * cancelled by its parameters and offers the counter-increment path (which
 * cancels every open order of the maker; the modal says so).
 */
import { decodeFunctionData } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import type { LootexOrder } from '../order/types';
import { SEAPORT_1_6_ABI } from '../seaport/abi';
import { SEAPORT_ADDRESS } from '../seaport/constants';
import { buildCancelTransaction } from './cancel-orders';
import { batchValidateOrders } from './helpers/batch-validate-orders';
import { checkIsOrderFulfillable } from './helpers/check-is-order-fulfillable';
import { Marketplace } from './marketplace';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;
const nft = '0x0721000000000000000000000000000000000721' as const;

const params = (salt: string) => ({
  offerer: maker,
  zone: '0x0000000000000000000000000000000000000000',
  offer: [
    {
      itemType: 2,
      token: nft,
      identifierOrCriteria: '7',
      startAmount: '1',
      endAmount: '1',
    },
  ],
  consideration: [],
  orderType: 0,
  startTime: '0',
  endTime: String(2 ** 40),
  zoneHash: `0x${'00'.repeat(32)}`,
  salt,
  conduitKey: `0x${'00'.repeat(32)}`,
  counter: '0',
});

const usable = (salt: string, hash: string) =>
  ({
    id: salt,
    hash,
    chainId,
    offerer: maker,
    exchangeAddress: SEAPORT_ADDRESS,
    endTime: 2 ** 40,
    seaportOrder: { parameters: params(salt), signature: '0x' },
  }) as unknown as LootexOrder;

/** what the API returns for an unrepaired legacy order */
const unrepaired = {
  ...usable('9', `0x${'9'.repeat(64)}`),
  seaportOrder: null,
} as unknown as LootexOrder;

const clientOf = () => {
  const readContract = vi.fn(
    async ({
      functionName,
      args,
    }: { functionName: string; args: unknown[] }) => {
      switch (functionName) {
        case 'getOrderHash':
          return `0x${(args[0] as { salt: string }).salt.padStart(64, '0')}`;
        case 'getOrderStatus':
          return [false, false, 0n, 0n];
        case 'ownerOf':
          return maker;
        case 'isApprovedForAll':
          return true;
        case 'balanceOf':
        case 'allowance':
          return 10n ** 30n;
        default:
          throw new Error(functionName);
      }
    },
  );
  const publicClient = {
    readContract,
    getBalance: async () => 10n ** 30n,
    call: async () => ({}),
  };
  return {
    readContract,
    client: {
      getPublicClient: () => publicClient,
    } as unknown as ConstructorParameters<typeof Marketplace>[0]['client'],
  };
};

describe('Z3: an order whose seaportOrder is null (unrepaired legacy order)', () => {
  it('strictValidateOrders refuses it per order, with the reason, and still checks the others', async () => {
    const { client, readContract } = clientOf();
    const good = usable('2', '0xa');
    const results = await new Marketplace({ client }).strictValidateOrders({
      chainId,
      orders: [good, unrepaired],
    });
    expect(results).toHaveLength(2);
    expect(results[1].isValid).toBe(false);
    expect(results[1].invalidReasons.join(' ')).toMatch(
      /could not be repaired|no Seaport parameters/,
    );
    expect(results[1].invalidReasons).toHaveLength(1);
    // the other order was still read on chain (its owner), and only it
    expect(
      readContract.mock.calls.filter(([c]) => c.functionName === 'ownerOf'),
    ).toHaveLength(1);
    expect(results[0].invalidReasons.join(' ')).not.toMatch(
      /no Seaport parameters/,
    );
  });

  it('validateOrders answers false for it, true for the others, without throwing', async () => {
    const { client } = clientOf();
    const results = await new Marketplace({ client }).validateOrders({
      chainId,
      orders: [usable('2', '0xa'), unrepaired],
    });
    expect(results).toEqual([true, false]);
  });

  it('the helpers do not dereference it (batchValidateOrders, checkIsOrderFulfillable)', async () => {
    const { client } = clientOf();
    expect(
      await batchValidateOrders({
        client,
        orders: [usable('2', '0xa'), unrepaired],
      }),
    ).toEqual([true, false]);
    expect(
      await checkIsOrderFulfillable({ client, order: unrepaired, chainId }),
    ).toBe(false);
  });

  it('cancelOrders cancels the others, refuses it with an explanation and offers the counter increment', async () => {
    const { client } = clientOf();
    const live = usable('2', '0xa');
    const execution = await new Marketplace({ client }).cancelOrders({
      chainId,
      orders: [live, unrepaired],
    });
    expect(execution.actions).toHaveLength(1);
    expect(execution.actions[0].ordersToCancel).toEqual([live]);
    expect(execution.refused).toEqual([
      {
        order: unrepaired,
        reason: expect.stringMatching(/could not be repaired/),
      },
    ]);
    expect(execution.counterIncrement?.explanation).toMatch(
      /every open listing and offer/,
    );
    const tx = await execution.counterIncrement?.buildTransaction();
    expect(tx?.to.toLowerCase()).toBe(SEAPORT_ADDRESS.toLowerCase());
    expect(
      decodeFunctionData({
        abi: SEAPORT_1_6_ABI,
        data: tx?.data as `0x${string}`,
      }).functionName,
    ).toBe('incrementCounter');
  });

  it('cancelOrders of only such an order: no cancel action, the counter increment offered', async () => {
    const { client } = clientOf();
    const execution = await new Marketplace({ client }).cancelOrders({
      chainId,
      orders: [unrepaired],
    });
    expect(execution.actions).toEqual([]);
    expect(execution.refused).toHaveLength(1);
    expect(execution.counterIncrement).toBeDefined();
  });

  it('buildCancelTransaction refuses it with an explanation, not a TypeError', () => {
    expect(() =>
      buildCancelTransaction({
        orders: [unrepaired],
        seaportAddress: SEAPORT_ADDRESS,
      }),
    ).toThrow(/could not be repaired/);
  });
});
