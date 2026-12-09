import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  COLLECTION,
  SEAPORT_1_6_ABI,
  SEAPORT_ADDRESS,
  addressOf,
  apiClient,
  apiOwners,
  assetId,
  buy,
  cancel,
  chainId,
  giveNft,
  historyRows,
  isOfferedByApi,
  list,
  orderRow,
  orderStatus,
  publicClient,
  signOnly,
  signedIn,
  sleep,
  statusOf,
  storedBestListing,
  syncOrder,
  transferNft,
  waitFor,
  wallets,
} from '../helpers/harness';

const { seller, buyer, stranger } = wallets;
const lower = (address: string) => address.toLowerCase();

const ownerInApi = async (tokenId: number) =>
  (await apiOwners(tokenId))[0]?.address?.toLowerCase();

const disable = (
  api: Awaited<ReturnType<typeof signedIn>>,
  query: Record<string, string>,
) =>
  api.request<{ hash: string }[]>({
    method: 'PUT',
    // review 6, X3: a path never carries a query; the SDK adds `query`
    path: '/v3/orders/disable',
    query,
  });

const collectionFloor = async () => {
  const response = await apiClient.request<{ floorPrice: number }>({
    method: 'GET',
    path: '/v3/collections/order/floor-price',
    query: { contractAddress: COLLECTION, chainId },
  });
  return Number(response.floorPrice);
};

/** The product decisions of verification/decisions.md, as behaviour. */
describe('13. product decisions', () => {
  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('1 + 4: disable acts on exactly the given orders of the signed-in account, and is final', async () => {
    await giveNft(37, addressOf(seller));
    await giveNft(38, addressOf(seller));
    const first = await list(seller, { tokenId: 37, price: '0.03' });
    const second = await list(seller, { tokenId: 38, price: '0.03' });

    // somebody else's session cannot disable them
    const strangerApi = await signedIn(stranger);
    await disable(strangerApi, { ids: first.id }).catch(() => undefined);
    expect(orderRow(first.hash)?.isFillable).toBe(true);

    const sellerApi = await signedIn(seller);
    const disabled = await disable(sellerApi, { ids: first.id });
    expect(disabled.map((order) => order.hash)).toEqual([first.hash]);
    expect(orderRow(first.hash)?.isFillable).toBe(false);
    expect(orderRow(second.hash)?.isFillable).toBe(true);
    await waitFor('the asset to stop naming it as its best listing', async () =>
      storedBestListing(37) !== first.hash,
    );

    // still valid on chain, but nothing re-activates it
    await syncOrder(first).catch(() => undefined);
    await sleep(1000);
    expect(orderRow(first.hash)?.isFillable).toBe(false);
    expect(orderStatus(first.hash)).toBe('disabled');
    expect(orderStatus(second.hash)).toBe('active');
  });

  it('2: a listing does not revive when the NFT returns to its maker', async () => {
    const tokenId = 39;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.03' });

    await transferNft(seller, addressOf(stranger), tokenId);
    await waitFor(
      'the listing to stop being offered',
      async () => !(await isOfferedByApi(order)),
    );
    await transferNft(stranger, addressOf(seller), tokenId);
    await waitFor(
      'the API to show the seller as owner again',
      async () => (await ownerInApi(tokenId)) === lower(addressOf(seller)),
    );

    await syncOrder(order).catch(() => undefined);
    await sleep(1000);
    expect(orderRow(order.hash)?.isFillable).toBe(false);
    expect(orderStatus(order.hash)).toBe('invalidated');

    // the maker relists
    const relisted = await list(seller, { tokenId, price: '0.03' });
    expect(storedBestListing(tokenId)).toBe(relisted.hash);
  });

  it('3 + 6: a filled order stays filled when its maker cancels it afterwards', async () => {
    const tokenId = 0;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.03' });
    await buy(buyer, [order.hash]);
    await waitFor('the order to be marked filled', async () =>
      orderRow(order.hash)?.isFillable === false,
    );

    await cancel(seller, [order]);
    await sleep(12_000); // the poller sees the cancel as well

    expect(orderRow(order.hash)?.isCancelled).toBe(false);
    expect(orderStatus(order.hash)).toBe('filled');
    expect(
      historyRows(order.hash).find((row) => row.category === 'list')?.status,
    ).toBe('Fulfilled');
  });

  it('8: the collection floor is the cheapest listing that can be bought, and follows a sale', async () => {
    const tokenId = 28;
    await giveNft(tokenId, addressOf(seller));
    const cheapest = await list(seller, { tokenId, price: '0.00001' });
    await waitFor('the floor to be the new listing', async () =>
      (await collectionFloor()) === 0.00001,
    );
    // the collection page (its API answer is refreshed in the background)
    const { collectionSlug } = await apiClient.assets.getAsset(assetId(tokenId));
    const pageFloor = async () =>
      Number((await apiClient.collections.getCollection(collectionSlug)).floorPrice);
    await waitFor('the collection page to show the same floor', async () =>
      (await pageFloor()) === 0.00001,
    );

    await buy(buyer, [cheapest.hash]);
    await waitFor(
      'the floor to move off the sold listing',
      async () => (await collectionFloor()) !== 0.00001,
      { timeoutMs: 30_000 },
    );
    await waitFor(
      'the collection page to follow',
      async () => (await pageFloor()) === (await collectionFloor()),
      { timeoutMs: 60_000 },
    );
  });

  it('10: an order that is already cancelled on chain is not accepted', async () => {
    const tokenId = 37;
    await giveNft(tokenId, addressOf(seller));
    const { seaportOrder } = await signOnly(seller, 'LISTING', {
      tokenId,
      price: '0.031',
    });
    const hash = await seller.writeContract({
      address: SEAPORT_ADDRESS,
      abi: SEAPORT_1_6_ABI,
      functionName: 'cancel',
      args: [[seaportOrder.parameters as never]],
    });
    await publicClient.waitForTransactionReceipt({ hash });

    const status = await statusOf(() =>
      apiClient.orders.createOrder({
        ...seaportOrder.parameters,
        signature: seaportOrder.signature,
        hash: seaportOrder.orderHash,
        exchangeAddress: SEAPORT_ADDRESS.toLowerCase() as `0x${string}`,
        category: 'LISTING',
        chainId: chainId.toString(),
        counter: seaportOrder.parameters.counter.toString(),
      } as Parameters<typeof apiClient.orders.createOrder>[0]),
    );
    expect(status).toBe(400);
    expect(orderRow(seaportOrder.orderHash)).toBeUndefined();
  });
});
