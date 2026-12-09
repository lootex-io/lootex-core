import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, parseAbi } from 'viem';
import {
  ERC721_BURNABLE,
  GET_ORDER_STATUS_SELECTOR,
  SEAPORT_ADDRESS,
  addressOf,
  cancel,
  freshErc721,
  list,
  orderStatus,
  restartPollers,
  rpcFault,
  sendTransaction,
  sql,
  waitFor,
  wallets,
} from '../helpers/harness';

const { seller } = wallets;
const seaport = SEAPORT_ADDRESS;
const counterOf = (hash: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`bad hash ${hash}`);
  return BigInt(sql(`select counter from seaport_order where hash = '${hash}'`)[0][0]);
};

/** poller_dead_letter of one Seaport log: status, attempts, transient failures */
const seaportDeadLetter = (txHash: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new Error(`bad hash ${txHash}`);
  const [row] = sql(
    `select status, attempts, transient_failures from poller_dead_letter where poller = 'seaport' and event_key like '${txHash.toLowerCase()}:%'`,
  );
  return row && { status: row[0], attempts: Number(row[1]), transientFailures: Number(row[2]) };
};

/**
 * The pollers against a chain that does not behave: a Seaport counter
 * incremented while new orders are signed with the new counter (G12), and an
 * RPC endpoint that is down for longer than the attempt budget (R13).
 * See verification/statechart-order.md T4 / T5, invariants S7 / L1.
 */
describe('19. pollers', () => {
  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => rpcFault.clear());

  it('G12: CounterIncremented cancels the orders of the old counter, not one already signed with the new counter', async () => {
    const tokenId = await freshErc721(addressOf(seller));
    const old = await list(seller, { tokenId, contract: ERC721_BURNABLE, price: '0.01' });
    expect(orderStatus(old.hash)).toBe('active');

    // the Seaport poller can not read logs for a while: it will see the
    // CounterIncremented only after the maker has signed with the new counter
    const blind = await rpcFault.add({ client: 'poller', method: 'eth_getLogs', action: 'fail' });
    await sendTransaction(seller, {
      to: seaport,
      data: encodeFunctionData({
        abi: parseAbi(['function incrementCounter() returns (uint256)']),
        functionName: 'incrementCounter',
      }),
    });
    const renewed = await list(seller, { tokenId, contract: ERC721_BURNABLE, price: '0.02' });
    expect(orderStatus(renewed.hash)).toBe('active');
    // Seaport 1.6 raises the counter by a large pseudo-random step: compared as numbers
    expect(counterOf(renewed.hash) > counterOf(old.hash)).toBe(true);

    await rpcFault.remove(blind);
    await waitFor(
      'the poller to apply CounterIncremented to the old order',
      async () => orderStatus(old.hash) === 'cancelled',
      { timeoutMs: 90_000, intervalMs: 1000 },
    );
    expect(orderStatus(renewed.hash)).toBe('active');
  });

  describe('R13: an RPC outage longer than the attempt budget', () => {
    // two attempts, short backoff: the old behaviour parked within ~30 s
    beforeAll(() => restartPollers({ maxAttempts: 2, maxBackoffMs: 1000 }));
    afterAll(() => restartPollers());

    it('parks nothing; the cancel is applied once the RPC endpoint is back', async () => {
      const tokenId = await freshErc721(addressOf(seller));
      const order = await list(seller, { tokenId, contract: ERC721_BURNABLE, price: '0.01' });

      // the node fails every getOrderStatus of the poller (not a revert)
      const outage = await rpcFault.add({
        client: 'poller',
        method: 'eth_call',
        dataIncludes: GET_ORDER_STATUS_SELECTOR,
        action: 'fail',
      });
      const [receipt] = await cancel(seller, [order], { sync: false });
      const txHash = receipt.transactionHash;

      // well past the budget of 2 attempts
      const failing = await waitFor(
        'the cancel to fail on the RPC endpoint more often than the attempt budget',
        async () => {
          const row = seaportDeadLetter(txHash);
          return row && row.transientFailures >= 4 ? row : undefined;
        },
        { timeoutMs: 120_000, intervalMs: 1000 },
      );
      // not one attempt used up, not parked (the API may have seen the
      // cancel meanwhile through its own reads: only the poller is cut off)
      expect(failing.value).toMatchObject({ status: 'retrying', attempts: 0 });

      await rpcFault.remove(outage);
      await waitFor(
        'the cancel to be applied after the outage',
        async () => orderStatus(order.hash) === 'cancelled',
        { timeoutMs: 90_000, intervalMs: 1000 },
      );
      await waitFor('its dead letter to be resolved', async () =>
        seaportDeadLetter(txHash)?.status === 'resolved',
      );
    });
  });
});
