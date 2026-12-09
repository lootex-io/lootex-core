import { decodeFunctionData, erc20Abi, maxInt256, maxUint256 } from 'viem';
import { describe, expect, it } from 'vitest';
import type { Client } from '../client/index';
import { checkBalancesAndApprovals } from './check-balances-and-approvals';
import { SEAPORT_ADDRESS } from './constants';
import { ItemType, type OrderComponents } from './types';

const MAKER = '0x1111111111111111111111111111111111111111' as const;
const WETH = '0x4200000000000000000000000000000000000006' as const;
const NFT = '0x2222222222222222222222222222222222222222' as const;

/** A public client that answers balance / allowance / approval reads. */
const fakeClient = (allowance = 0n) =>
  ({
    getPublicClient: () => ({
      getBalance: async () => 10n ** 30n,
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'allowance') return allowance;
        if (functionName === 'balanceOf') return 10n ** 30n;
        if (functionName === 'ownerOf') return MAKER;
        if (functionName === 'isApprovedForAll') return false;
        throw new Error(`unexpected read ${functionName}`);
      },
    }),
  }) as unknown as Client;

const offerOrder = (amount: bigint, tokenId = '1'): OrderComponents =>
  ({
    offerer: MAKER,
    zone: `0x${'0'.repeat(40)}`,
    offer: [
      {
        itemType: ItemType.ERC20,
        token: WETH,
        identifierOrCriteria: '0',
        startAmount: amount.toString(),
        endAmount: amount.toString(),
      },
    ],
    consideration: [
      {
        itemType: ItemType.ERC721,
        token: NFT,
        identifierOrCriteria: tokenId,
        startAmount: '1',
        endAmount: '1',
        recipient: MAKER,
      },
    ],
    orderType: 1,
    startTime: '1',
    endTime: '2',
    zoneHash: `0x${'0'.repeat(64)}`,
    salt: '1',
    conduitKey: `0x${'0'.repeat(64)}`,
    totalOriginalConsiderationItems: 1,
    counter: '0',
  }) as unknown as OrderComponents;

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
};

const approvedAmount = async (action: {
  buildTransaction: () => Promise<{ data?: `0x${string}` }>;
}) => {
  const tx = await action.buildTransaction();
  const decoded = decodeFunctionData({
    abi: erc20Abi,
    data: tx.data as `0x${string}`,
  });
  return decoded.args?.[1] as bigint;
};

describe('checkBalancesAndApprovals', () => {
  it('S21/G5: never writes into the orders it is given (inputs deep-frozen)', async () => {
    const orders = deepFreeze([offerOrder(5n, '1'), offerOrder(7n, '1')]);
    const before = JSON.stringify(orders);
    // a helper that writes the sum into an order throws on a frozen object
    // (ES modules run in strict mode) and the test fails
    const result = await checkBalancesAndApprovals({
      client: fakeClient(),
      accountAddress: MAKER,
      operator: SEAPORT_ADDRESS,
      allOrderComponents: orders,
      chainId: 1,
    });
    expect(JSON.stringify(orders)).toBe(before);
    // the sum lives in the helper's own copy
    expect(result.uniqueTokens[0].startAmount).toBe('12');
    expect(result.uniqueTokens[0]).not.toBe(orders[0].offer[0]);
  });

  it('a frozen input really rejects a write (the guard above is not vacuous)', () => {
    const order = deepFreeze(offerOrder(5n));
    expect(() => {
      (order.offer[0] as { startAmount: string }).startAmount = '6';
    }).toThrow(TypeError);
  });

  it('open item: an offer approval is never unlimited by default (exactly what these orders need)', async () => {
    const { approvalActions } = await checkBalancesAndApprovals({
      client: fakeClient(),
      accountAddress: MAKER,
      operator: SEAPORT_ADDRESS,
      allOrderComponents: [offerOrder(5n)],
      chainId: 1,
    });
    expect(approvalActions).toHaveLength(1);
    const amount = await approvedAmount(approvalActions[0]);
    expect(amount).not.toBe(maxInt256);
    expect(amount).not.toBe(maxUint256);
    expect(amount).toBe(5n);
  });

  it("open item: approves what the maker's open offers plus these need, and asks only when the allowance is short", async () => {
    const erc20Approvals = {
      [WETH.toLowerCase()]: { required: 105n, approve: 105n },
    };
    const short = await checkBalancesAndApprovals({
      client: fakeClient(100n),
      accountAddress: MAKER,
      operator: SEAPORT_ADDRESS,
      allOrderComponents: [offerOrder(5n)],
      chainId: 1,
      erc20Approvals,
    });
    // 100 covers this offer alone, not the open ones too
    expect(short.approvalActions).toHaveLength(1);
    expect(await approvedAmount(short.approvalActions[0])).toBe(105n);

    const enough = await checkBalancesAndApprovals({
      client: fakeClient(105n),
      accountAddress: MAKER,
      operator: SEAPORT_ADDRESS,
      allOrderComponents: [offerOrder(5n)],
      chainId: 1,
      erc20Approvals,
    });
    expect(enough.approvalActions).toHaveLength(0);
  });

  it('open item: unlimited only when asked for', async () => {
    const { approvalActions } = await checkBalancesAndApprovals({
      client: fakeClient(),
      accountAddress: MAKER,
      operator: SEAPORT_ADDRESS,
      allOrderComponents: [offerOrder(5n)],
      chainId: 1,
      erc20Approvals: {
        [WETH.toLowerCase()]: { required: 5n, approve: maxUint256 },
      },
    });
    expect(await approvedAmount(approvalActions[0])).toBe(maxUint256);
  });

  it('an approval may never be for less than what is required', async () => {
    await expect(
      checkBalancesAndApprovals({
        client: fakeClient(),
        accountAddress: MAKER,
        operator: SEAPORT_ADDRESS,
        allOrderComponents: [offerOrder(5n)],
        chainId: 1,
        erc20Approvals: { [WETH.toLowerCase()]: { required: 4n, approve: 4n } },
      }),
    ).rejects.toThrow();
  });
});
