import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ERC721_BURNABLE,
  addressOf,
  cancel,
  freshErc721,
  list,
  orderStatus,
  publicClient,
  rpcFault,
  sql,
  syncOrder,
  waitFor,
  wallets,
} from '../helpers/harness';

const { seller } = wallets;

const hex32 = (hash: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`bad hash ${hash}`);
  return hash.toLowerCase();
};
const seaportProgress = () =>
  Number(sql(`select last_polled_block from poller_progress order by chain_id limit 1`)[0][0]);
/** CANCEL rows of the activity feed for one tx: written only when the cancel event is applied */
const cancelRows = (txHash: string) =>
  Number(
    sql(
      `select count(*) from seaport_order_history where category = 'cancel' and tx_hash = convert_to('${hex32(txHash)}', 'utf8')`,
    )[0][0],
  );

/**
 * S11 (review 2): the Seaport poller's RPC endpoint is load-balanced and the
 * node that answers the logs is behind the one that answered the head. A
 * node that has not reached a block has neither its header nor its logs
 * (rpc-proxy 'answer' rules: eth_getLogs -> [], eth_getBlockByNumber(n) ->
 * null, "latest" still answered by anvil). The poller must not record the
 * blocks it did not see as done. See verification/invariants.md S7,
 * specs/PollerProgress.tla PollLagging.
 */
describe('20. poller and a lagging RPC node', () => {
  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => rpcFault.clear());

  it('S11: blocks served by a node behind them are read again, the cancel in them is applied', async () => {
    const tokenId = await freshErc721(addressOf(seller));
    const order = await list(seller, { tokenId, contract: ERC721_BURNABLE, price: '0.01' });

    // from now on the logs node of the Seaport poller "lags"
    const noLogs = await rpcFault.add({ client: 'poller', method: 'eth_getLogs', action: 'answer', result: [] });
    const noHeader = await rpcFault.add({
      client: 'poller',
      method: 'eth_getBlockByNumber',
      paramsExclude: '"latest"',
      action: 'answer',
      result: null,
    });
    const [receipt] = await cancel(seller, [order], { sync: false });
    const block = Number(receipt.blockNumber);
    const hitsAtCancel = (await rpcFault.state(noLogs)).hits;

    // the poller has tried the range with the cancel in it (the head it sees
    // includes that block), and must not have moved past it
    await waitFor(
      'the poller to read the range of the cancel from the lagging node',
      // a round that started after the cancel was mined, and one more
      async () => (await rpcFault.state(noLogs)).hits >= hitsAtCancel + 2,
      { timeoutMs: 60_000, intervalMs: 500 },
    );
    expect(seaportProgress()).toBeLessThan(block);
    expect(cancelRows(receipt.transactionHash)).toBe(0);

    // the node catches up
    await rpcFault.remove(noLogs);
    await rpcFault.remove(noHeader);
    await waitFor(
      'the cancel to be applied by the poller once the node has the block',
      async () => cancelRows(receipt.transactionHash) === 1,
      { timeoutMs: 90_000, intervalMs: 1000 },
    );
    expect(seaportProgress()).toBeGreaterThanOrEqual(block);
  });
});

/**
 * Review 6 X2 (class "every chain read that decides order state is
 * pinned"): the API's RPC node lags. As found `GET orders/sync` re-derived
 * the order from an unpinned read: a node that had not seen the token's mint
 * / purchase answered "the maker does not own it" and the listing was
 * invalidated for good. Now every decision read is made at a node that has
 * reached the block of the order's creation-time reads
 * (`seaport_order.chain_read_block`) and the latest block the server has
 * observed; a node behind that is "try again", never a verdict.
 * rpc-proxy rules (API only): eth_blockNumber answers a block before the
 * listing; ownerOf answers the zero address (what a node before the mint
 * says). See specs/OrderLifecycle.tla "pinnedReads", invariants S47.
 */
describe('20b. X2: an API node behind the order decides nothing', () => {
  afterEach(() => rpcFault.clear());

  it('GET orders/sync from a node behind the listing leaves it active', async () => {
    const tokenId = await freshErc721(addressOf(seller));
    const order = await list(seller, { tokenId, contract: ERC721_BURNABLE, price: '0.01' });
    const head = Number(await publicClient.getBlockNumber());
    const readBlock = Number(
      sql(`select coalesce(chain_read_block, 0) from seaport_order where hash = '${hex32(order.hash)}'`)[0][0],
    );
    expect(orderStatus(hex32(order.hash))).toBe('active');

    await rpcFault.add({
      client: 'api',
      method: 'eth_blockNumber',
      action: 'answer',
      result: `0x${((readBlock || head) - 3).toString(16)}`,
    });
    await rpcFault.add({
      client: 'api',
      method: 'eth_call',
      dataIncludes: '6352211e',
      action: 'answer',
      result: `0x${'0'.repeat(64)}`,
    });
    await syncOrder(order).catch(() => undefined);
    expect(orderStatus(hex32(order.hash))).toBe('active');
    // POST orders recorded where its checks read the chain
    expect(readBlock).toBeGreaterThan(0);
    expect(readBlock).toBeLessThanOrEqual(head);

    // the node catches up: decided from a node that has the block
    await rpcFault.clear();
    await syncOrder(order).catch(() => undefined);
    expect(orderStatus(hex32(order.hash))).toBe('active');
  });
});
