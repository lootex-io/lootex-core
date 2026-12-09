import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  E2E_OPERATOR_TOKEN,
  ERC721_BURNABLE,
  GET_ORDER_STATUS_SELECTOR,
  REVERT_ERROR,
  addressOf,
  apiBaseUrl,
  apiOwners,
  burnErc721,
  cancel,
  deadLetters,
  freshErc721,
  giveNft,
  list,
  orderRow,
  orderStatus,
  requeueDeadLetter,
  restartPollers,
  rpcFault,
  seaportPollerBlock,
  waitFor,
  wallets,
} from '../helpers/harness';

const { seller } = wallets;
const lower = (address: string) => address.toLowerCase();
const ACTIVE = { isFillable: true, isCancelled: false, isExpired: false };
const CANCELLED = { isFillable: false, isCancelled: true, isExpired: false };
const ZERO = '0x0000000000000000000000000000000000000000';
/** `tokenURI(uint256)` */
const TOKEN_URI_SELECTOR = '0xc87b56dd';

const ownerInApi = async (tokenId: number | bigint, contract?: string) =>
  (await apiOwners(tokenId, contract))[0]?.address?.toLowerCase();

const apiDeadLetters = async (status: string) => {
  // operators only since second review S19
  const response = await fetch(
    `${apiBaseUrl}/v3/orders/event-poller/dead-letters?status=${status}&limit=500`,
    { headers: { 'x-operator-token': E2E_OPERATOR_TOKEN } },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    id: string;
    eventKey: string;
    attempts: number;
    lastError: string | null;
  }[];
};

/**
 * Operations: what happens to an event no poller can apply (the poison pill:
 * bounded retry, dead letter, operator re-queue) and an ERC-721 burn seen by
 * the NFT poller. See verification/invariants.md S7 / L1 and decision 13.
 */
describe('15. operations', () => {
  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => rpcFault.clear());

  describe('poison pill: an event that keeps failing is parked, the poller moves on, an operator re-queues it', () => {
    // a small budget so that the test does not wait for 20 attempts
    beforeAll(() => restartPollers({ maxAttempts: 3, maxBackoffMs: 1000 }));
    afterAll(() => restartPollers());

    it('Seaport poller: a cancel it can not apply is parked; later events are applied; the re-queued cancel is applied', async () => {
      const tokenId = 40;
      await giveNft(tokenId, addressOf(seller));
      // the NFT poller re-derives the asset's listings from chain when it
      // syncs a transfer (which would also see the cancel): let it finish first
      await waitFor(
        'the NFT poller to sync the transfer to the seller',
        async () => (await ownerInApi(tokenId)) === lower(addressOf(seller)),
        { timeoutMs: 60_000 },
      );
      const poisoned = await list(seller, { tokenId, price: '0.03' });

      // Seaport's answer to the poller's getOrderStatus is a revert: its
      // cancel handler fails by itself (an RPC outage would not park it, R13)
      const outage = await rpcFault.add({
        client: 'poller',
        method: 'eth_call',
        dataIncludes: GET_ORDER_STATUS_SELECTOR,
        action: 'fail',
        error: REVERT_ERROR,
      });
      const [receipt] = await cancel(seller, [poisoned], { sync: false });
      const txHash = receipt.transactionHash;

      const parked = await waitFor(
        'the cancel to be parked in poller_dead_letter',
        async () => deadLetters(txHash).find((d) => d.status === 'parked'),
        { timeoutMs: 120_000, intervalMs: 1000 },
      );
      console.log(`[scenario 15] cancel parked after ${parked.ms}ms`);
      expect(parked.value).toMatchObject({ poller: 'seaport', attempts: 3 });
      // nobody applied it, and the poller is past its block
      expect(orderRow(poisoned.hash)).toEqual(ACTIVE);
      await waitFor(
        'the Seaport poller to move past the parked block',
        async () => seaportPollerBlock() >= Number(receipt.blockNumber),
      );

      // the operator endpoint shows it, without URLs in the error
      const listed = (await apiDeadLetters('parked')).find((d) =>
        d.eventKey.startsWith(lower(txHash)),
      );
      expect(listed?.attempts).toBe(3);
      expect(listed?.lastError ?? '').not.toMatch(/https?:\/\//);

      // the cause is fixed; a later cancel goes through the poller as usual
      await rpcFault.remove(outage);
      await giveNft(41, addressOf(seller));
      const later = await list(seller, { tokenId: 41, price: '0.03' });
      await cancel(seller, [later], { sync: false });
      await waitFor(
        'the later cancel to be applied by the poller',
        async () => orderRow(later.hash)?.isCancelled,
        { timeoutMs: 60_000 },
      );
      expect(orderRow(poisoned.hash)).toEqual(ACTIVE);

      // re-queue: the parked cancel is applied and its row resolved
      requeueDeadLetter(parked.value.id);
      await waitFor(
        'the re-queued cancel to be applied',
        async () => orderRow(poisoned.hash)?.isCancelled,
        { timeoutMs: 60_000 },
      );
      expect(orderRow(poisoned.hash)).toEqual(CANCELLED);
      expect(deadLetters(txHash).map((d) => d.status)).toEqual(['resolved']);
    });

    it('NFT poller: a minted token it can not import is parked and applied after a re-queue', async () => {
      // the token's tokenURI reverts: it can not be imported, the poller's
      // handler fails by itself (G14; an RPC outage would not park it, R13)
      const outage = await rpcFault.add({
        client: 'nft',
        method: 'eth_call',
        dataIncludes: TOKEN_URI_SELECTOR,
        action: 'fail',
        error: REVERT_ERROR,
      });
      const tokenId = await freshErc721(addressOf(seller));
      const parked = await waitFor(
        'the mint to be parked',
        async () =>
          deadLetters(`:${tokenId}:`).find(
            (d) =>
              d.poller === 'nft-transfer' &&
              d.status === 'parked' &&
              d.eventKey.startsWith(lower(ERC721_BURNABLE)),
          ),
        { timeoutMs: 180_000, intervalMs: 1000 },
      );
      // not imported: the API does not know the token
      expect(await ownerInApi(tokenId, ERC721_BURNABLE).catch(() => undefined)).toBeUndefined();

      await rpcFault.remove(outage);
      requeueDeadLetter(parked.value.id);
      await waitFor(
        'the re-queued mint to be applied',
        async () => (await ownerInApi(tokenId, ERC721_BURNABLE)) === lower(addressOf(seller)),
        { timeoutMs: 60_000 },
      );
      await waitFor('the dead letter to be resolved', async () =>
        deadLetters(`:${tokenId}:`).some((d) => d.id === parked.value.id && d.status === 'resolved'),
      );
    });
  });

  it('ERC-721 burn: the NFT poller records the burn and the burned token\'s listing stops being offered', async () => {
    const tokenId = await freshErc721(addressOf(seller));
    await waitFor(
      'the NFT poller to import the minted token',
      async () => (await ownerInApi(tokenId, ERC721_BURNABLE)) === lower(addressOf(seller)),
      { timeoutMs: 90_000, intervalMs: 1000 },
    );
    const order = await list(seller, {
      tokenId,
      contract: ERC721_BURNABLE,
      price: '0.01',
    });
    expect(orderStatus(order.hash)).toBe('active');

    await burnErc721(seller, tokenId);
    await waitFor(
      'the listing of the burned token to stop being offered',
      async () => orderStatus(order.hash) === 'invalidated',
      { timeoutMs: 60_000 },
    );
    const owners = await apiOwners(tokenId, ERC721_BURNABLE);
    expect(owners.every((o) => o.address?.toLowerCase() === ZERO)).toBe(true);
  });
});
