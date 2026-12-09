import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ERC721_BURNABLE,
  acceptOffer,
  addressOf,
  apiBaseUrl,
  buy,
  cancel,
  freshErc721,
  list,
  makeOffer,
  orderStatus,
  erc721BurnableAbi,
  publicClient,
  rpcFault,
  seaportPollerBlock,
  syncOrder,
  waitFor,
  wallets,
  wethBalance,
  wrapEth,
} from '../helpers/harness';

const { seller, buyer, bidder, bidder2 } = wallets;

const proxyUrl = process.env.E2E_RPC_PROXY_URL as string;
type Counts = Record<string, { total: number; methods: Record<string, number> }>;
const resetCounts = async () => {
  await fetch(`${proxyUrl}/__control/counts`, { method: 'DELETE' });
};
const readCounts = async () =>
  (await (await fetch(`${proxyUrl}/__control/counts`)).json()) as Counts;

/**
 * Review 7 Y3 / Y4: the server's RPC endpoint is load-balanced over two
 * backends, one at the head and one a block behind it, answering in turn
 * (rpc-proxy 'lag' rule, for the API and both pollers). A maker who has not
 * just changed anything on chain must be able to list, offer, buy, accept and
 * cancel with no 5xx answer of the API, every order must get the state the
 * chain says, and the pollers must keep advancing.
 *
 * As found: every decision read asked the head again and pinned its eth_call
 * to that head; the next request went to the other backend, which lacked
 * that block ("header not found") or answered a head below the required one,
 * and the three immediate retries kept the same phase: POST orders answered
 * 503, the re-derivation right after it failed and was only logged.
 */
describe('31. load-balanced RPC with a backend one block behind', () => {
  const apiAnswers: { method: string; url: string; status: number }[] = [];
  let originalFetch: typeof fetch;
  let lagRules: string[] = [];

  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    originalFetch = globalThis.fetch;
    const recording = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await originalFetch(input as RequestInfo, init);
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      if (url.startsWith(apiBaseUrl)) {
        apiAnswers.push({ method: (init?.method ?? 'GET').toUpperCase(), url, status: response.status });
      }
      return response;
    };
    Object.defineProperty(recording, 'name', { value: 'fetch' });
    globalThis.fetch = recording as typeof fetch;
    await wrapEth(bidder, '0.2');
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    await rpcFault.clear();
  });

  const waitBlocks = async (n: number) => {
    const start = await publicClient.getBlockNumber();
    await waitFor(`${n} more blocks`, async () => (await publicClient.getBlockNumber()) >= start + BigInt(n), {
      timeoutMs: 30_000,
      intervalMs: 250,
    });
  };

  it('RPC calls of one POST orders and of one re-derivation (GET orders/sync), healthy node', async () => {
    const tokenId = await freshErc721(addressOf(seller));
    await waitBlocks(2);
    await resetCounts();
    const order = await list(seller, { tokenId, contract: ERC721_BURNABLE, price: '0.001' });
    const create = (await readCounts()).api ?? { total: 0, methods: {} };
    // let the throttled read-path re-derivations of the listing pass
    await new Promise((r) => setTimeout(r, 16_000));
    await resetCounts();
    await syncOrder(order);
    const sync = (await readCounts()).api ?? { total: 0, methods: {} };
    console.log(`Y4 RPC calls, healthy node: POST orders (listing) ${JSON.stringify(create)}; GET orders/sync ${JSON.stringify(sync)}`);
    expect(orderStatus(order.hash)).toBe('active');
    await cancel(seller, [order]);
  }, 120_000);

  it('list, offer, buy, accept and cancel: zero 5xx, every order as the chain says, pollers advance', async () => {
    // tokens the maker has held for a while (not minted in the last block)
    const listed = await freshErc721(addressOf(seller));
    const offered = await freshErc721(addressOf(seller));
    const cancelled = await freshErc721(addressOf(seller));
    await waitBlocks(3);

    lagRules = [
      await rpcFault.add({ client: 'api', action: 'lag' }),
      await rpcFault.add({ client: 'poller', action: 'lag' }),
      await rpcFault.add({ client: 'nft', action: 'lag' }),
    ];
    const pollerStart = seaportPollerBlock();

    // list (one POST orders: count the RPC calls the API makes for it)
    await resetCounts();
    const listing = await list(seller, { tokenId: listed, contract: ERC721_BURNABLE, price: '0.001' });
    const perListing = (await readCounts()).api ?? { total: 0, methods: {} };
    console.log(`Y4 RPC calls of one POST orders (listing) behind the lagging backend: ${JSON.stringify(perListing)}`);
    expect(orderStatus(listing.hash)).toBe('active');

    // offer in WETH on another token of the seller
    const offer = await makeOffer(bidder, { tokenId: offered, contract: ERC721_BURNABLE, price: '0.001' });
    expect(orderStatus(offer.hash)).toBe('active');

    // Y3: an offer its bidder can not pay is stored `unfunded` by POST
    // orders itself (derived before the insert), never `active` - also
    // behind the lagging backend (as found the re-derivation after the
    // insert failed here and the offer stayed active)
    const poor = await wethBalance(addressOf(bidder2));
    const unpaid = await makeOffer(bidder2, {
      tokenId: offered,
      contract: ERC721_BURNABLE,
      price: (Number(poor / 10n ** 18n) + 1000).toString(),
    });
    expect(orderStatus(unpaid.hash)).toBe('unfunded');

    // a listing that the maker cancels
    const toCancel = await list(seller, { tokenId: cancelled, contract: ERC721_BURNABLE, price: '0.002' });
    expect(orderStatus(toCancel.hash)).toBe('active');

    // buy, accept, cancel
    const bought = await buy(buyer, [listing.hash as `0x${string}`]);
    expect(bought.status).toBe('success');
    const accepted = await acceptOffer(seller, offer.hash as `0x${string}`);
    expect(accepted.status).toBe('success');
    const [cancelReceipt] = await cancel(seller, [toCancel]);
    expect(cancelReceipt.status).toBe('success');

    const burnableOwner = (tokenId: bigint) =>
      publicClient.readContract({ address: ERC721_BURNABLE, abi: erc721BurnableAbi, functionName: 'ownerOf', args: [tokenId] });
    expect((await burnableOwner(listed)).toLowerCase()).toBe(addressOf(buyer).toLowerCase());
    expect((await burnableOwner(offered)).toLowerCase()).toBe(addressOf(bidder).toLowerCase());

    const lastBlock = Number(cancelReceipt.blockNumber);
    await waitFor(
      'the Seaport poller to pass the last trade, every order in the state the chain says',
      async () =>
        seaportPollerBlock() >= lastBlock &&
        orderStatus(listing.hash) === 'filled' &&
        orderStatus(offer.hash) === 'filled' &&
        orderStatus(toCancel.hash) === 'cancelled',
      { timeoutMs: 90_000, intervalMs: 500 },
    );
    expect(seaportPollerBlock()).toBeGreaterThan(pollerStart);

    // the lagging backend really answered (the rule is not a no-op)
    let hits = 0;
    for (const id of lagRules) hits += (await rpcFault.state(id)).hits;
    expect(hits).toBeGreaterThan(10);

    const serverErrors = apiAnswers.filter((a) => a.status >= 500);
    expect(serverErrors).toEqual([]);
  });
});
