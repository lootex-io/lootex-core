import {
  encodeAbiParameters,
  keccak256,
  pad,
  parseEther,
  toHex,
  zeroAddress,
} from 'viem';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  COLLECTION,
  ERC1155,
  FAKE_SEAPORT,
  GET_ORDER_STATUS_SELECTOR,
  addressOf,
  apiBaseUrl,
  apiClient,
  apiOwners,
  availableUnits,
  buy,
  cancel,
  compose,
  emitLog,
  freshErc1155,
  fulfill,
  giveNft,
  historyRows,
  installHostileContracts,
  isOfferedByApi,
  list,
  loadOrders,
  orderRow,
  rpcFault,
  sleep,
  storedBestListing,
  syncOrder,
  syncTx,
  testClient,
  transferErc1155,
  transferNft,
  viewAsset,
  waitFor,
  wallets,
} from '../helpers/harness';

const { seller, buyer, stranger } = wallets;
const lower = (address: string) => address.toLowerCase();
const ACTIVE = { isFillable: true, isCancelled: false, isExpired: false };
const CANCELLED = { isFillable: false, isCancelled: true, isExpired: false };

const ownerInApi = async (tokenId: number) =>
  (await apiOwners(tokenId))[0]?.address?.toLowerCase();

/**
 * One scenario per finding of verification/tlc-findings.md. Each drives the
 * running stack into the interleaving of the model's counterexample (with
 * e2e/helpers/rpc-proxy.mjs where an RPC failure or a stale read is needed)
 * and asserts the invariant the finding violates.
 */
describe('12. findings of the model-checking pass', () => {
  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await installHostileContracts();
  });
  afterEach(() => rpcFault.clear());

  it('F1: an orders/sync that read the chain before a cancel does not bring the order back', async () => {
    const tokenId = 31;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.03' });

    // the sync request gets Seaport's answer "not cancelled" ... later
    const stale = await rpcFault.add({
      client: 'api',
      method: 'eth_call',
      dataIncludes: GET_ORDER_STATUS_SELECTOR,
      action: 'hold',
      times: 1,
    });
    const sync = syncOrder(order).catch((error) => error);
    await waitFor(
      'the sync request to read the order status',
      async () => (await rpcFault.state(stale)).holding === 1,
      { timeoutMs: 8000, intervalMs: 100 },
    );

    // meanwhile the maker cancels and the cancellation is recorded
    await cancel(seller, [order]);
    expect(orderRow(order.hash)).toEqual(CANCELLED);

    await rpcFault.remove(stale);
    await sync;
    await sleep(1500);
    expect(orderRow(order.hash)).toEqual(CANCELLED);
    expect(await isOfferedByApi(order)).toBe(false);
  });

  it('F1b: orders/sync right after an ERC-1155 partial fill keeps the rest listed', async () => {
    const tokenId = await freshErc1155(addressOf(seller), 2n);
    const order = await list(seller, {
      tokenId,
      contract: ERC1155,
      tokenType: 'ERC1155',
      quantity: 2,
      price: '0.001',
    });

    // the fill handler has not run yet when the sync arrives
    const stall = await rpcFault.add({
      client: 'poller',
      method: 'eth_getLogs',
      action: 'fail',
    });
    const [loaded] = await loadOrders([order.hash]);
    await fulfill(buyer, [{ ...loaded, unitsToFill: 1n }], { sync: false });
    await syncOrder(order).catch(() => undefined);
    await rpcFault.remove(stall);

    await waitFor('the order to show 1 unit left', async () =>
      availableUnits(order.hash) === '1',
    );
    await sleep(1500);
    expect(orderRow(order.hash)).toEqual(ACTIVE);
    expect(await isOfferedByApi(order)).toBe(true);
  });

  it('F2: replaying an old transfer through orders/sync changes neither owner nor listing', async () => {
    const tokenId = 32;
    await giveNft(tokenId, addressOf(seller));
    const away = await transferNft(seller, addressOf(stranger), tokenId);
    await transferNft(stranger, addressOf(seller), tokenId);
    await waitFor(
      'the NFT poller to see the token back at the seller',
      async () => (await ownerInApi(tokenId)) === lower(addressOf(seller)),
    );
    const order = await list(seller, { tokenId, price: '0.03' });

    await syncTx(away.transactionHash);

    expect(await ownerInApi(tokenId)).toBe(lower(addressOf(seller)));
    expect(orderRow(order.hash)).toEqual(ACTIVE);
    expect(await isOfferedByApi(order)).toBe(true);
  });

  it('F3: events that only look like Seaport events are ignored', async () => {
    const tokenId = 33;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.03' });
    const offerer = pad(addressOf(seller));
    const zone = pad(zeroAddress);
    // precondition: the API has the seller as owner (the NFT poller has seen
    // giveNft's transfer). The tx sync below now answers at once instead of
    // waiting for a receipt, so this can no longer be taken for granted.
    await waitFor('the API to show the seller as owner', async () =>
      (await ownerInApi(tokenId)) === lower(addressOf(seller)),
    );

    // OrderCancelled from a contract that is not Seaport
    const forgedCancel = await emitLog(
      stranger,
      [
        keccak256(toHex('OrderCancelled(bytes32,address,address)')),
        offerer,
        zone,
      ],
      order.hash,
    );
    await syncTx(forgedCancel.transactionHash);
    expect(orderRow(order.hash)).toEqual(ACTIVE);

    // OrderFulfilled with an invented price and recipient
    const forgedFill = await emitLog(
      stranger,
      [
        keccak256(
          toHex(
            'OrderFulfilled(bytes32,address,address,address,(uint8,address,uint256,uint256)[],(uint8,address,uint256,uint256,address)[])',
          ),
        ),
        offerer,
        zone,
      ],
      encodeAbiParameters(
        [
          { type: 'bytes32' },
          { type: 'address' },
          {
            type: 'tuple[]',
            components: [
              { type: 'uint8' },
              { type: 'address' },
              { type: 'uint256' },
              { type: 'uint256' },
            ],
          },
          {
            type: 'tuple[]',
            components: [
              { type: 'uint8' },
              { type: 'address' },
              { type: 'uint256' },
              { type: 'uint256' },
              { type: 'address' },
            ],
          },
        ],
        [
          order.hash,
          addressOf(stranger),
          [[2, COLLECTION, BigInt(tokenId), 1n]],
          [[0, zeroAddress, 0n, parseEther('999'), addressOf(seller)]],
        ],
      ),
    );
    await syncTx(forgedFill.transactionHash);
    expect(
      historyRows(order.hash).filter((row) => row.category === 'sale'),
    ).toEqual([]);
    expect(await ownerInApi(tokenId)).toBe(lower(addressOf(seller)));
    expect(orderRow(order.hash)).toEqual(ACTIVE);

    // C2: orders/sync asked to read the status from another contract
    await syncOrder(order, FAKE_SEAPORT).catch(() => undefined);
    expect(orderRow(order.hash)).toEqual(ACTIVE);
    expect(await isOfferedByApi(order)).toBe(true);
  });

  it('F4: a cancel whose handler failed once is still applied by the poller', async () => {
    const tokenId = 34;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.03' });

    const outage = await rpcFault.add({
      client: 'poller',
      method: 'eth_getBlockByHash',
      action: 'fail',
      times: 1,
    });
    await cancel(seller, [order], { sync: false });
    await waitFor(
      'the poller to hit the RPC failure',
      async () => (await rpcFault.state(outage)).hits >= 1,
    );

    // nobody calls the API: only the poller can repair it
    const repaired = await waitFor(
      'the order to be marked cancelled',
      async () => orderRow(order.hash)?.isCancelled,
      { timeoutMs: 60_000 },
    );
    console.log(`[scenario 12] F4: cancel applied ${repaired.ms}ms after the failed attempt`);
    expect(orderRow(order.hash)).toEqual(CANCELLED);
  });

  it('F4 (NFT poller): a transfer whose sync failed is still applied', async () => {
    const tokenId = 36;
    await giveNft(tokenId, addressOf(seller));
    await waitFor(
      'the API to show the seller as owner',
      async () => (await ownerInApi(tokenId)) === lower(addressOf(seller)),
    );

    const outage = await rpcFault.add({
      client: 'nft',
      method: 'eth_call',
      action: 'fail',
    });
    await transferNft(seller, addressOf(stranger), tokenId);
    await waitFor(
      'the NFT poller to give up on its RPC calls',
      async () => (await rpcFault.state(outage)).hits >= 6,
    );
    await sleep(3000);
    await rpcFault.remove(outage);

    await waitFor(
      'the API to show the new owner',
      async () => (await ownerInApi(tokenId)) === lower(addressOf(stranger)),
      { timeoutMs: 60_000 },
    );
  });

  it('F5: a fill whose first handling stopped after the history row is completed on retry', async () => {
    const tokenId = await freshErc1155(addressOf(seller), 2n);
    const order = await list(seller, {
      tokenId,
      contract: ERC1155,
      tokenType: 'ERC1155',
      quantity: 2,
      price: '0.001',
    });

    // the poller can record the sale but not read the order status afterwards
    const outage = await rpcFault.add({
      client: 'poller',
      method: 'eth_call',
      dataIncludes: GET_ORDER_STATUS_SELECTOR,
      action: 'fail',
    });
    const receipt = await buy(buyer, [order.hash], { sync: false });
    await waitFor(
      'the poller to fail reading the order status',
      async () => (await rpcFault.state(outage)).hits >= 6,
      { timeoutMs: 60_000 },
    );
    await sleep(2000);
    await rpcFault.remove(outage);

    // the retry: the client's sync call, and the poller if it comes back to the block
    await syncTx(receipt.transactionHash);
    await waitFor(
      'the sold-out order to stop being offered',
      async () => orderRow(order.hash)?.isFillable === false,
      { timeoutMs: 45_000 },
    );
    expect(availableUnits(order.hash)).toBe('0');
    expect(
      historyRows(order.hash).filter((row) => row.category === 'sale'),
    ).toHaveLength(1);
  });

  it('F6: an ERC-1155 listing is withdrawn while its maker holds too few units, and returns with them', async () => {
    const tokenId = await freshErc1155(addressOf(seller), 2n);
    const order = await list(seller, {
      tokenId,
      contract: ERC1155,
      tokenType: 'ERC1155',
      quantity: 2,
      price: '0.001',
    });
    expect(storedBestListing(tokenId, ERC1155)).toBe(order.hash);

    await transferErc1155(seller, addressOf(stranger), tokenId, 1n);
    const withdrawn = await waitFor(
      'the listing to stop being offered',
      async () => !(await isOfferedByApi(order)),
      { timeoutMs: 45_000 },
    );
    console.log(`[scenario 12] F6: ERC-1155 listing withdrawn after ${withdrawn.ms}ms`);
    expect(storedBestListing(tokenId, ERC1155)).toBeUndefined();

    // decision 9: not a terminal state
    await transferErc1155(stranger, addressOf(seller), tokenId, 1n);
    await waitFor(
      'the listing to be offered again',
      () => isOfferedByApi(order),
      { timeoutMs: 45_000 },
    );
    expect(storedBestListing(tokenId, ERC1155)).toBe(order.hash);
    await buy(buyer, [order.hash]);
  });

  it('F7: opening the asset page keeps a partially filled ERC-1155 listing', async () => {
    const tokenId = await freshErc1155(addressOf(seller), 2n);
    const order = await list(seller, {
      tokenId,
      contract: ERC1155,
      tokenType: 'ERC1155',
      quantity: 2,
      price: '0.001',
    });
    const [loaded] = await loadOrders([order.hash]);
    await fulfill(buyer, [{ ...loaded, unitsToFill: 1n }]);
    await waitFor('the order to show 1 unit left', async () =>
      availableUnits(order.hash) === '1',
    );

    await viewAsset(tokenId, ERC1155);
    await sleep(3000); // the page's order check runs after the response
    expect(orderRow(order.hash)).toEqual(ACTIVE);
    expect(storedBestListing(tokenId, ERC1155)).toBe(order.hash);
    expect(await isOfferedByApi(order)).toBe(true);
  });

  it('F9: an event whose handling was cut off by a restart is handled afterwards', async () => {
    const tokenId = 35;
    await giveNft(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, price: '0.03' });

    const stuck = await rpcFault.add({
      client: 'poller',
      method: 'eth_getBlockByHash',
      action: 'hold',
    });
    await cancel(seller, [order], { sync: false });
    await waitFor(
      'the poller to be in the middle of the handler',
      async () => (await rpcFault.state(stuck)).holding >= 1,
    );
    compose('kill', 'event-poller');
    await rpcFault.remove(stuck);
    compose('start', 'event-poller');

    const handled = await waitFor(
      'the order to be marked cancelled',
      async () => orderRow(order.hash)?.isCancelled,
      { timeoutMs: 90_000 },
    );
    console.log(`[scenario 12] F9: cancel applied ${handled.ms}ms after the poller restart`);
  });

  it('F10: one signature signs in once, however many requests carry it', async () => {
    // A contract wallet: its signature is checked with an RPC call, which is
    // the window in which a second request can read the same challenge.
    const address = '0x00000000000000000000000000000000000e2e03' as const;
    await testClient.setCode({
      address,
      // accepts every ERC-1271 signature: `return 0x1626ba7e`
      bytecode: '0x631626ba7e60e01b60005260206000f3',
    });
    const { challenge } = await apiClient.auth.getChallenge({ address });
    const signature = `0x${'11'.repeat(65)}`;

    const statuses = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const response = await fetch(`${apiBaseUrl}/v3/auth/web3/sign-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            address,
            message: challenge,
            signature,
            chainFamily: 'ETH',
          }),
        });
        return response.status;
      }),
    );
    expect(statuses.filter((status) => status < 300)).toHaveLength(1);
    expect(statuses.filter((status) => status === 401)).toHaveLength(7);
  });
});
