import { parseEther } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  COLLECTION,
  acceptOffer,
  addressOf,
  apiClient,
  apiOwners,
  chainId,
  giveNft,
  historyRows,
  isOfferedByApi,
  makeOffer,
  orderRow,
  ownerOf,
  statusOf,
  waitFor,
  wallets,
  wethBalance,
  wrapEth,
} from '../helpers/harness';

const { seller, bidder } = wallets;

describe('3. offer in WETH, accepted by the owner', () => {
  it('moves the NFT and the WETH and marks the offer filled', async () => {
    const tokenId = 3;
    await giveNft(tokenId, addressOf(seller));
    await wrapEth(bidder, '1');

    const offer = await makeOffer(bidder, { tokenId, price: '0.05' });
    expect(offer.category).toBe('offer');
    expect(offer.priceSymbol).toBe('WETH');
    expect(offer.price).toBe(0.05);
    expect(await isOfferedByApi(offer)).toBe(true);

    // the owner sees it among the offers received, once the NFT poller has
    // seen the token arrive in the seller's wallet (regression: this route
    // answered 500 for an unknown username)
    await waitFor('the offer among the offers the seller received', async () => {
      const received = await apiClient.orders.getReceivedOffers({
        chainId: chainId.toString(),
        userAddress: [addressOf(seller)],
        limit: 20,
        page: 1,
      } as Parameters<typeof apiClient.orders.getReceivedOffers>[0]);
      return received.items.some(
        (item) =>
          item.assetTokenId === tokenId.toString() &&
          item.contractAddress.toLowerCase() === COLLECTION,
      );
    });
    expect(
      await statusOf(() =>
        apiClient.orders.getReceivedOffers({
          chainId: chainId.toString(),
          username: 'nobody-by-this-name',
          limit: 20,
          page: 1,
        } as Parameters<typeof apiClient.orders.getReceivedOffers>[0]),
      ),
    ).toBe(200);

    const sellerBefore = await wethBalance(addressOf(seller));
    const bidderBefore = await wethBalance(addressOf(bidder));
    const receipt = await acceptOffer(seller, offer.hash);

    expect(receipt.status).toBe('success');
    expect((await ownerOf(tokenId)).toLowerCase()).toBe(
      addressOf(bidder).toLowerCase(),
    );
    expect((await wethBalance(addressOf(seller))) - sellerBefore).toBe(
      parseEther('0.05'),
    );
    expect(bidderBefore - (await wethBalance(addressOf(bidder)))).toBe(
      parseEther('0.05'),
    );

    await waitFor('offer to be marked filled', async () => {
      const row = orderRow(offer.hash);
      return row && !row.isFillable;
    });
    expect(orderRow(offer.hash)).toEqual({
      isFillable: false,
      isCancelled: false,
      isExpired: false,
    });
    expect(await isOfferedByApi(offer)).toBe(false);
    await waitFor('the sale in the order history', async () =>
      historyRows(offer.hash).some(
        (row) =>
          row.category === 'sale' && row.txHash === receipt.transactionHash,
      ),
    );
    await waitFor('the API to show the bidder as owner', async () => {
      const owners = await apiOwners(tokenId);
      return (
        owners.length === 1 &&
        owners[0].address?.toLowerCase() === addressOf(bidder).toLowerCase()
      );
    });
  });
});
