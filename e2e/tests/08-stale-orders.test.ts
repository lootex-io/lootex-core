import { describe, expect, it } from 'vitest';
import {
  COLLECTION,
  acceptOffer,
  addressOf,
  apiClient,
  apiOwners,
  buy,
  chainId,
  fulfill,
  giveNft,
  isOfferedByApi,
  list,
  loadOrders,
  makeOffer,
  orderRow,
  ownerOf,
  sleep,
  transferNft,
  waitFor,
  wallets,
  wrapEth,
} from '../helpers/harness';

const { seller, buyer, bidder, stranger } = wallets;
const lower = (address: string) => address.toLowerCase();

/** The query the asset page uses to find the listing behind its buy button. */
const bestListing = async (tokenId: number) => {
  const { orders } = await apiClient.orders.getOrders({
    chainId,
    contractAddress: COLLECTION,
    tokenId: tokenId.toString(),
    category: 'LISTING',
    endTimeGt: Math.floor(Date.now() / 1000),
    sortBy: [
      ['price', 'ASC'],
      ['endTime', 'ASC'],
    ],
    isCancelled: false,
    isFillable: true,
    isExpired: false,
    limit: 1,
    page: 1,
  });
  return orders[0];
};

describe('8. stale orders', () => {
  it('a listing stops being offered after the seller transfers the NFT away', async () => {
    const tokenId = 19;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.03' });
    expect(await isOfferedByApi(order)).toBe(true);

    // a plain transfer: no Seaport event, nobody calls the API
    await transferNft(seller, addressOf(stranger), tokenId);
    const transferredAt = Date.now();
    // only the NFT transfer poller can notice this
    const moved = await waitFor('the NFT poller to move the owner', async () =>
      (await apiOwners(tokenId))[0]?.address?.toLowerCase() ===
        lower(addressOf(stranger)),
    );
    await waitFor(
      'the listing to stop being offered',
      async () => !(await isOfferedByApi(order)),
    );
    console.log(
      `[scenario 8] plain transfer: owner updated by the NFT poller after ${moved.ms}ms, listing withdrawn ${Date.now() - transferredAt}ms after the transfer`,
    );
    expect(orderRow(order.hash)?.isFillable).toBe(false);
    expect(await bestListing(tokenId)).toBeUndefined();
    await expect(buy(buyer, [order.hash])).rejects.toThrow(
      /Order book returned 0 of 1 orders/,
    );
    // the collection grid no longer shows a price for it either
    const { items } = await apiClient.explore.assets({
      chainId: chainId.toString(),
      walletAddress: addressOf(stranger),
      limit: 20,
      page: 1,
    });
    const item = items.find((asset) => asset.assetTokenId === tokenId.toString());
    expect(item).toBeDefined();
    expect(item?.order?.listing ?? null).toBeNull();
  });

  it('an offer survives a change of owner and can be accepted by the new one', async () => {
    const tokenId = 29;
    await giveNft(tokenId, addressOf(seller));
    await wrapEth(bidder, '1');
    const offer = await makeOffer(bidder, { tokenId, price: '0.02' });
    const listing = await list(seller, { tokenId, price: '0.03' });

    await buy(buyer, [listing.hash]);
    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(buyer)));
    await waitFor('the API to show the buyer as owner', async () =>
      (await apiOwners(tokenId))[0]?.address?.toLowerCase() ===
        lower(addressOf(buyer)),
    );
    // regression: every order touching the NFT used to be disabled on transfer
    expect(orderRow(listing.hash)?.isFillable).toBe(false);
    expect(orderRow(offer.hash)?.isFillable).toBe(true);
    expect(await isOfferedByApi(offer)).toBe(true);

    await acceptOffer(buyer, offer.hash);
    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(bidder)));
    await waitFor('offer to be marked filled', async () => {
      const row = orderRow(offer.hash);
      return row && !row.isFillable;
    });
  });

  it('two listings of one NFT: after one fills, the other is not left active', async () => {
    const tokenId = 20;
    await giveNft(tokenId, addressOf(seller));
    const expensive = await list(seller, { tokenId, price: '0.05' });
    const cheap = await list(seller, { tokenId, price: '0.02' });
    expect((await bestListing(tokenId))?.hash).toBe(cheap.hash);

    await buy(buyer, [cheap.hash]);
    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(buyer)));

    const gone = await waitFor(
      'the second listing to stop being offered',
      async () => !(await isOfferedByApi(expensive)),
    );
    console.log(
      `[scenario 8] second listing withdrawn ${gone.ms}ms after the first was bought`,
    );
    expect(orderRow(expensive.hash)?.isFillable).toBe(false);
    expect(orderRow(cheap.hash)?.isFillable).toBe(false);
    expect(await bestListing(tokenId)).toBeUndefined();
  });

  it('an expired listing is not returned as active', async () => {
    const tokenId = 21;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, {
      tokenId,
      price: '0.03',
      durationSeconds: 8,
    });
    const [copy] = await loadOrders([order.hash]);
    expect((await bestListing(tokenId))?.hash).toBe(order.hash);

    await sleep(Math.max(0, order.endTime * 1000 - Date.now()) + 2000);

    // the asset page never shows it past its end time...
    expect(await bestListing(tokenId)).toBeUndefined();
    // ...and the server marks it expired by itself
    const expired = await waitFor('the order to be marked expired', async () =>
      orderRow(order.hash)?.isExpired,
    );
    console.log(
      `[scenario 8] expired listing marked ${expired.ms}ms after its end time`,
    );
    expect(orderRow(order.hash)?.isFillable).toBe(false);
    expect(await isOfferedByApi(order)).toBe(false);
    expect(await loadOrders([order.hash])).toHaveLength(0);
    await expect(fulfill(buyer, [copy])).rejects.toThrow(/revert/i);
    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(seller)));
  });
});
