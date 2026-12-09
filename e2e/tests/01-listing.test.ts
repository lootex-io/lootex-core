import { parseEther } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  addressOf,
  apiOwners,
  buy,
  ethBalance,
  giveNft,
  historyRows,
  isOfferedByApi,
  list,
  orderRow,
  ownerOf,
  waitFor,
  wallets,
} from '../helpers/harness';

const { seller, buyer } = wallets;

const ownedByBuyerInApi = async (tokenId: number) => {
  const owners = await apiOwners(tokenId);
  return (
    owners.length === 1 &&
    owners[0].address?.toLowerCase() === addressOf(buyer).toLowerCase()
  );
};

describe('1. listing for native ETH, bought as a single order', () => {
  it('moves the NFT and the ETH and marks the order filled', async () => {
    const tokenId = 1;
    await giveNft(tokenId, addressOf(seller));

    const order = await list(seller, { tokenId, price: '0.01' });
    expect(order.isFillable).toBe(true);
    expect(order.price).toBe(0.01);
    expect(order.seaportOrder.parameters.conduitKey).toMatch(/^0x0{64}$/);
    expect(order.seaportOrder.parameters.zone).toMatch(/^0x0{40}$/);
    expect(await isOfferedByApi(order)).toBe(true);

    const sellerBefore = await ethBalance(addressOf(seller));
    const receipt = await buy(buyer, [order.hash]);

    // chain
    expect(receipt.status).toBe('success');
    expect((await ownerOf(tokenId)).toLowerCase()).toBe(
      addressOf(buyer).toLowerCase(),
    );
    // no marketplace fee and no creator fee are configured by default
    expect((await ethBalance(addressOf(seller))) - sellerBefore).toBe(
      parseEther('0.01'),
    );

    // order book
    await waitFor('order to be marked filled', async () => {
      const row = orderRow(order.hash);
      return row && !row.isFillable;
    });
    expect(orderRow(order.hash)).toEqual({
      isFillable: false,
      isCancelled: false,
      isExpired: false,
    });
    expect(await isOfferedByApi(order)).toBe(false);
    await waitFor('the sale in the order history', async () =>
      historyRows(order.hash).some(
        (row) =>
          row.category === 'sale' && row.txHash === receipt.transactionHash,
      ),
    );

    // asset owner in the API
    await waitFor('the API to show the buyer as owner', () =>
      ownedByBuyerInApi(tokenId),
    );
  });
});

describe('2. same, but the client never calls orders/sync', () => {
  it('the pollers alone mark the order filled and move the owner', async () => {
    const tokenId = 2;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.02' });

    const receipt = await buy(buyer, [order.hash], { sync: false });
    expect(receipt.status).toBe('success');
    const minedAt = Date.now();

    // Only the Seaport event poller writes the sale (with its tx hash) and
    // the Fulfilled status; only the NFT transfer poller or that same event
    // can move the owner. Nothing else knows about the transaction.
    const [filled, owner] = await Promise.all([
      waitFor('the Seaport event poller to record the sale', async () => {
        const rows = historyRows(order.hash);
        return (
          rows.some(
            (row) =>
              row.category === 'sale' && row.txHash === receipt.transactionHash,
          ) && rows.some((row) => row.status === 'Fulfilled')
        );
      }),
      waitFor('the owner to move in the API', () => ownedByBuyerInApi(tokenId)),
    ]);
    console.log(
      `[scenario 2] without orders/sync: owner updated ${owner.ms}ms and order marked filled by the Seaport event poller ${filled.ms}ms after the receipt (${Date.now() - minedAt}ms in total)`,
    );
    expect(orderRow(order.hash)).toEqual({
      isFillable: false,
      isCancelled: false,
      isExpired: false,
    });
    expect(await isOfferedByApi(order)).toBe(false);
  });
});
