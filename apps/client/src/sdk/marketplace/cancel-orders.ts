import { encodeFunctionData } from 'viem';
import type { LootexOrder } from '../order/types';
import { assertUsableOrders } from '../order/usable';
import { SEAPORT_1_6_ABI } from '../seaport/abi';
import {
  type CheckedTransaction,
  checkTransaction,
} from './checked-transaction';
import { assertOrdersOnSeaport } from './fulfill-orders';

/**
 * Encodes Seaport `cancel(orders)`. The orders must all live on the configured
 * Seaport: an order from another exchange address is refused rather than
 * sending a transaction to a contract the marketplace does not know.
 */
export const buildCancelTransaction = ({
  orders,
  seaportAddress,
}: {
  orders: LootexOrder[];
  seaportAddress: `0x${string}`;
}): CheckedTransaction => {
  if (!orders.length) {
    throw new Error('No orders to cancel');
  }

  assertOrdersOnSeaport(orders, seaportAddress);
  // Z3 (review 8): an order without parameters cannot be cancelled by them
  // (it used to be a TypeError); Marketplace.cancelOrders offers the counter
  // increment for it instead
  assertUsableOrders(orders);

  const data = encodeFunctionData({
    abi: SEAPORT_1_6_ABI,
    functionName: 'cancel',
    args: [
      // @ts-ignore order parameters carry string amounts, the ABI wants bigint
      orders.map((order) => order.seaportOrder.parameters),
    ],
  });

  return checkTransaction(
    { to: orders[0].exchangeAddress, data },
    { to: seaportAddress, label: 'configured Seaport' },
  );
};

/**
 * Encodes Seaport `incrementCounter()`: cancels EVERY open order the caller
 * signed with the current counter (listings and offers, on every collection).
 * The only way for a maker to cancel an order whose parameters are unknown
 * (Z3, review 8: an unrepaired legacy order). Sent by the maker's own wallet
 * to the configured Seaport.
 */
export const buildIncrementCounterTransaction = ({
  seaportAddress,
}: {
  seaportAddress: `0x${string}`;
}): CheckedTransaction =>
  checkTransaction(
    {
      to: seaportAddress,
      data: encodeFunctionData({ abi: SEAPORT_1_6_ABI, functionName: 'incrementCounter', args: [] }),
    },
    { to: seaportAddress, label: 'configured Seaport' },
  );
