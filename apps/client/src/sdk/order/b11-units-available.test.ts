/**
 * Review 4, B11 (buildFulfillTransaction): the units filled are bounded by
 * what is still available, not only by the quantity signed — Seaport fills
 * only what is left, so the units and amounts shown and checked would not be
 * what is traded.
 */
import { describe, expect, it } from 'vitest';
import { buildFulfillTransaction } from '../marketplace/fulfill-orders';
import { formatOrderParams } from '../marketplace/helpers/seaport/format-order-params';
import { SEAPORT_ADDRESS } from '../seaport/constants';
import { formatOrder } from '../seaport/format-order';
import { NATIVE } from '../token/constants';
import { CurrencyAmount } from '../utils/currency-amount';
import { OrderShapeError, getFulfillerSummary } from './shape-check';
import type { LootexOrder } from './types';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;

const partlyFilled = (available: string, unitsToFill?: bigint): LootexOrder => {
  const input = formatOrderParams({
    tokenAddress: '0x1155000000000000000000000000000000001155',
    tokenId: '3',
    tokenType: 'ERC1155',
    unitPrice: CurrencyAmount.fromFormattedAmount(NATIVE[chainId], '0.1'),
    quantity: 10,
    duration: new Date(Date.now() + 3600_000),
    orderType: 'LISTING',
    fees: [],
    accountAddress: maker,
  });
  const parameters = formatOrder({ ...input, offerer: maker, counter: '0' });
  // the order book's remaining units of the NFT item
  (parameters.offer[0] as { availableAmount?: string }).availableAmount = available;
  return {
    hash: `0x${'11'.repeat(32)}`,
    chainId,
    exchangeAddress: SEAPORT_ADDRESS,
    category: 'listing',
    offerer: maker,
    endTime: Math.floor(Date.now() / 1000) + 3600,
    considerationCriteria: [],
    seaportOrder: { parameters, signature: `0x${'ab'.repeat(65)}` },
    ...(unitsToFill !== undefined ? { unitsToFill } : {}),
  } as unknown as LootexOrder;
};

describe('B11: units filled never exceed the units left', () => {
  it('5 of a listing with 2 left is refused (Seaport would deliver 2 while 5 are shown)', () => {
    expect(() => getFulfillerSummary(partlyFilled('2', 5n))).toThrow(OrderShapeError);
    expect(() =>
      buildFulfillTransaction({
        orders: [partlyFilled('2', 5n)],
        accountAddress: '0x2000000000000000000000000000000000000002',
        seaportAddress: SEAPORT_ADDRESS,
      } as unknown as Parameters<typeof buildFulfillTransaction>[0]),
    ).toThrow();
  });

  it('2 of 2 left is fine; unset means all that is left (2), paid for 2', () => {
    expect(getFulfillerSummary(partlyFilled('2', 2n)).units).toBe(2n);
    const all = getFulfillerSummary(partlyFilled('2'));
    expect(all.units).toBe(2n);
    expect(all.pays).toBe(200_000_000_000_000_000n);
  });
});
