import { describe, expect, it } from 'vitest';
import {
  SEAPORT_1_6_ABI,
  SEAPORT_ADDRESS,
  addressOf,
  buy,
  cancel,
  chainId,
  fulfill,
  giveNft,
  isOfferedByApi,
  list,
  loadOrders,
  marketplace,
  orderRow,
  ownerOf,
  publicClient,
  waitFor,
  wallets,
} from '../helpers/harness';

const { seller, buyer } = wallets;

const isCancelledOnChain = async (hash: `0x${string}`) => {
  const [, isCancelled] = await publicClient.readContract({
    address: SEAPORT_ADDRESS,
    abi: SEAPORT_1_6_ABI,
    functionName: 'getOrderStatus',
    args: [hash],
  });
  return isCancelled;
};

describe('4. listing cancelled on-chain by the seller', () => {
  it('is cancelled in the API and can no longer be bought', async () => {
    const tokenId = 4;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.03' });
    // what a buyer who opened the page before the cancellation still holds
    const [staleOrder] = await loadOrders([order.hash]);

    const [receipt] = await cancel(seller, [order]);
    expect(receipt.status).toBe('success');
    expect(await isCancelledOnChain(order.hash)).toBe(true);

    await waitFor('order to be marked cancelled', async () =>
      orderRow(order.hash)?.isCancelled,
    );
    expect(orderRow(order.hash)).toEqual({
      isFillable: false,
      isCancelled: true,
      isExpired: false,
    });
    expect(await isOfferedByApi(order)).toBe(false);

    // buying through the order book: the order is not handed out any more
    await expect(buy(buyer, [order.hash])).rejects.toThrow(
      /Order book returned 0 of 1 orders/,
    );
    // buying with a stale copy: the purchase modal's validation rejects it...
    const [validation] = await marketplace.strictValidateOrders({
      chainId,
      orders: [staleOrder],
    });
    expect(validation.isValid).toBe(false);
    // ...and Seaport itself refuses, before any ETH leaves the buyer
    await expect(fulfill(buyer, [staleOrder])).rejects.toThrow(/revert/i);
    expect((await ownerOf(tokenId)).toLowerCase()).toBe(
      addressOf(seller).toLowerCase(),
    );
  });

  it('is cancelled by the event poller when the client does not sync', async () => {
    const tokenId = 5;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.03' });

    await cancel(seller, [order], { sync: false });
    const cancelled = await waitFor(
      'the Seaport event poller to mark the order cancelled',
      async () => orderRow(order.hash)?.isCancelled,
    );
    console.log(
      `[scenario 4] order cancelled by event poller ${cancelled.ms}ms after the receipt`,
    );
    expect(orderRow(order.hash)?.isFillable).toBe(false);
    expect(await isOfferedByApi(order)).toBe(false);
  });
});
