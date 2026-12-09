import { describe, expect, it } from 'vitest';
import { http, createWalletClient, parseErc6492Signature, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { activeChain } from '@/sdk/chains/constants';
import { CurrencyAmount } from '@/sdk/utils/currency-amount';
import {
  ERC721_BURNABLE,
  SEAPORT_ADDRESS,
  WETH,
  addressOf,
  apiClient,
  assetId,
  chainId,
  feesFor,
  freshErc721,
  historyRows,
  marketplace,
  orderStatus,
  rpcUrl,
  sendTransaction,
  statusOf,
  testClient,
  waitFor,
  wallets,
} from '../helpers/harness';
import { rpcCounts } from '../helpers/w2';

/**
 * Review 8 Z6: `POST orders/bulk` with offers the bidder can not pay. As
 * found every order opened its own read session and waited for its own
 * confirmation at a newer block: 50 unfunded offers from a throwaway wallet
 * took 40-50 s and 500-700 RPC calls, stored 50 `unfunded` rows and 50 OFFER
 * activity rows, with no per-maker cap.
 *
 * Now (verification/public-endpoints.md, POST orders/bulk): one read session
 * and at most one newer-block confirmation per request; the RPC calls of the
 * API for a request of n orders are at most creationRpcBound(n)
 * (apps/server/src/api/v3/order/order.service.ts); no activity row for an
 * order stored unfunded; at most MAX_OPEN_UNFUNDED_PER_MAKER (20) open
 * unfunded orders per maker. Counted through the e2e rpc-proxy (caller `api`).
 */
const ORDERS = 12;
const MAX_OPEN_UNFUNDED_PER_MAKER = 20;
const HEAD_ATTEMPTS = 4;
const CALL_ATTEMPTS = 4;
/** apps/server/src/api/v3/order/order.service.ts creationRpcBound(n, 1) */
const creationRpcBound = (n: number) =>
  2 * (HEAD_ATTEMPTS + CALL_ATTEMPTS) + n * 2 * (2 + 2) * CALL_ATTEMPTS + n * (1 + 1 + 2 + 4) + 1;
/** what the same request may take at most (it waited ~1 s per order as found) */
const WALL_CLOCK_BOUND_MS = 10_000;

/** a wallet with gas and no WETH: every offer it makes is unfunded */
const throwaway = async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  await testClient.setBalance({ address: account.address, value: parseEther('1') });
  return createWalletClient({ account, chain: activeChain, transport: http(rpcUrl) });
};

/** the make-offer modal with several offers selected: signed with one bulk signature, not posted */
const signOffers = async (w: Awaited<ReturnType<typeof throwaway>>, tokenId: bigint, count: number) => {
  const fees = await feesFor(tokenId, ERC721_BURNABLE);
  const execution = await marketplace.createOrders({
    chainId,
    accountAddress: addressOf(w as never),
    walletClient: w as never,
    orders: Array.from({ length: count }, (_, i) => ({
      tokenAddress: ERC721_BURNABLE,
      tokenId: tokenId.toString(),
      tokenType: 'ERC721' as const,
      quantity: 1,
      // distinct prices: distinct orders
      unitPrice: CurrencyAmount.fromFormattedAmount(WETH, `${1 + i / 1000}`),
      duration: new Date(Date.now() + 24 * 3600 * 1000),
      orderType: 'OFFER' as const,
      fees,
    })),
  });
  for (const action of execution.actions) {
    if (action.type === 'approve') await sendTransaction(w as never, await action.buildTransaction());
  }
  const create = execution.actions.find((action) => action.type === 'create');
  if (create?.type !== 'create') throw new Error('no create action');
  const { seaportOrders } = await create.createOrders({
    createOrdersOnOrderbook: false,
    enableBulkOrder: true,
    encodeSignature: (signature) => parseErc6492Signature(signature).signature,
  });
  // the body the SDK posts (sdk/marketplace/marketplace.ts)
  return seaportOrders.map((order) => ({
    ...order.parameters,
    signature: parseErc6492Signature(order.signature as `0x${string}`).signature,
    hash: order.orderHash,
    exchangeAddress: SEAPORT_ADDRESS.toLowerCase() as `0x${string}`,
    category: 'OFFER' as const,
    chainId: chainId.toString(),
    counter: order.parameters.counter.toString(),
  }));
};

describe('36. POST orders/bulk does bounded work (review 8 Z6)', () => {
  it(`${ORDERS} unfunded offers: one read session, at most creationRpcBound RPC calls, no activity rows`, async () => {
    const tokenId = await freshErc721(addressOf(wallets.seller));
    await waitFor('the API to know the minted token', () =>
      apiClient.assets.getAsset(assetId(tokenId, ERC721_BURNABLE)).catch(() => null),
    );
    const bidder = await throwaway();
    const bodies = await signOffers(bidder, tokenId, ORDERS);

    await rpcCounts.reset();
    const started = Date.now();
    const stored = await apiClient.orders.createBulkOrders(bodies as never);
    const took = Date.now() - started;
    const counts = await rpcCounts.get();
    const calls = counts.api?.total ?? 0;
    console.log(
      `[scenario 36] ${ORDERS} unfunded offers: ${took} ms, ${calls} RPC calls by the API (bound ${creationRpcBound(ORDERS)}) ${JSON.stringify(counts.api?.methods ?? {})}`,
    );

    expect(stored).toHaveLength(ORDERS);
    expect(calls).toBeLessThanOrEqual(creationRpcBound(ORDERS));
    // one session, at most one confirmation: at most 2 x HEAD_ATTEMPTS heads
    expect(counts.api?.methods?.eth_blockNumber ?? 0).toBeLessThanOrEqual(2 * HEAD_ATTEMPTS);
    expect(took).toBeLessThan(WALL_CLOCK_BOUND_MS);
    for (const body of bodies) {
      expect(orderStatus(body.hash)).toBe('unfunded');
      // not an activity: no OFFER row in the feed
      expect(historyRows(body.hash)).toEqual([]);
    }
  });

  it(`at most ${MAX_OPEN_UNFUNDED_PER_MAKER} open unfunded orders per maker: past it the request stores nothing (400)`, async () => {
    const tokenId = await freshErc721(addressOf(wallets.seller));
    await waitFor('the API to know the minted token', () =>
      apiClient.assets.getAsset(assetId(tokenId, ERC721_BURNABLE)).catch(() => null),
    );
    const bidder = await throwaway();
    const first = await signOffers(bidder, tokenId, MAX_OPEN_UNFUNDED_PER_MAKER - 2);
    expect(await apiClient.orders.createBulkOrders(first as never)).toHaveLength(MAX_OPEN_UNFUNDED_PER_MAKER - 2);
    const more = await signOffers(bidder, tokenId, 3);
    expect(await statusOf(() => apiClient.orders.createBulkOrders(more as never))).toBe(400);
    for (const body of more) expect(orderStatus(body.hash)).toBeUndefined();
  });
});
