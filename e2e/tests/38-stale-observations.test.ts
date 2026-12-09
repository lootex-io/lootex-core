import { describe, expect, it } from 'vitest';
import { http, createWalletClient, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { activeChain } from '@/sdk/chains/constants';
import {
  ERC1155,
  ERC721_BURNABLE,
  addressOf,
  apiOwners,
  burnErc721,
  freshErc1155,
  freshErc721,
  list,
  listMany,
  orderStatus,
  publicClient,
  rpcFault,
  rpcUrl,
  sql,
  testClient,
  transferErc1155,
  waitFor,
  wallets,
} from '../helpers/harness';

/**
 * Review 10 (class C): a write derived from an OLDER or UNKNOWN-AGE
 * observation never overrides or erases a NEWER chain-derived fact.
 *
 * T1  a burned ERC-721 keeps its former owner. The poller's burn is trusted
 *     at the head it read the logs up to; as found, when the stored
 *     owner_read_block was above that head (a read on a branch a shallow
 *     reorg removed - simulated here by setting the stored block above the
 *     node's head), the write was discarded and the event still marked done:
 *     the owner row kept the former owner for good. Now the owner is read
 *     at or past the stored block (the event is retried while the node is
 *     below it) and the burn is written.
 * T2  the Seaport poller's retry of a deferred listing resolved its row after
 *     the NFT poller (another lock) had deferred it again at a newer block
 *     (the maker sold every unit meanwhile): the newer deferral was erased
 *     and the listing stayed active. The retry's balance read is held in the
 *     RPC proxy so the transfer and the NFT poller's deferral land between
 *     the retry's read and its resolution - deterministically.
 * Models: specs/AssetOwnership.tla (readAtStored), specs/PollerProgress.tla
 * (resolveAtRead). DB tests: core/dao/stale-writes.review10.dbtest.ts.
 */
const ZERO = '0x0000000000000000000000000000000000000000';
const BALANCE_OF_1155 = '0x00fdd58e'; // balanceOf(address,uint256)
const ROW_TIMEOUT_MS = 15_000; // REVAL_RETRY_ROW_TIMEOUT_MS

const throwaway = async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  await testClient.setBalance({ address: account.address, value: parseEther('1') });
  return createWalletClient({ account, chain: activeChain, transport: http(rpcUrl) });
};
const assetIdOf = (contract: string, tokenId: bigint) =>
  sql(
    `select a.id from asset a join contract c on c.id = a.contract_id
      where lootex_bytea_text(c.address) = '${contract.toLowerCase()}' and a.token_id = '${tokenId}'`,
  )[0]?.[0];
const ownerRow = (assetId: string) =>
  sql(`select owner_address, owner_read_block from asset_as_eth_account where asset_id = '${assetId}'`);
const orderId = (hash: string) => sql(`select id from seaport_order where hash = '${hash}'`)[0][0];
const deadLetter = (id: string) =>
  sql(
    `select status, block_number, transient_failures from poller_dead_letter
      where poller = 'order-revalidate' and event_key = '${id}'`,
  )[0];

describe('38 review 10: older / unknown-age observations never override a newer chain fact', () => {
  it('T1: a burn whose stored owner read block is above the poller head is applied once the chain passes it (never dropped)', async () => {
    const { seller } = wallets;
    const tokenId = await freshErc721(addressOf(seller));
    const assetId = await waitFor('the NFT poller to import the minted token', async () => {
      const id = assetIdOf(ERC721_BURNABLE, tokenId);
      return id && ownerRow(id)[0]?.[0] === addressOf(seller).toLowerCase() ? id : undefined;
    }, { timeoutMs: 90_000, intervalMs: 1000 });
    const order = await list(seller, { tokenId, contract: ERC721_BURNABLE, price: '0.01' });
    expect(orderStatus(order.hash)).toBe('active');

    // the stored owner was read at a block above the node's head: a read on
    // a branch a shallow reorg then removed
    const head = Number(await publicClient.getBlockNumber());
    const stored = head + 50;
    sql(`update asset_as_eth_account set owner_read_block = ${stored} where asset_id = '${assetId.value}'`);

    const receipt = await burnErc721(seller, tokenId);
    const burnBlock = Number((receipt as { blockNumber: bigint }).blockNumber);
    expect(burnBlock).toBeLessThan(stored);
    // the node is below the stored read block: the burn is retried (a
    // transient failure recorded, the event not marked done) - as found it
    // was "applied" at once, the write discarded, nothing retried
    const retried = await waitFor('the burn to be retried while the node is below the stored read block', async () =>
      sql(
        `select status, transient_failures from poller_dead_letter
          where poller = 'nft-transfer' and event_key like '${ERC721_BURNABLE.toLowerCase()}%:${tokenId}:%'
            and transient_failures > 0`,
      )[0], { timeoutMs: 60_000, intervalMs: 500 });
    console.log(`T1 burn at block ${burnBlock}, stored read block ${stored}: retried ${JSON.stringify(retried.value)}; owner row ${JSON.stringify(ownerRow(assetId.value))}`);
    // the chain is mined past the stored block (the removed branch's height)
    const gap = stored - Number(await publicClient.getBlockNumber()) + 1;
    if (gap > 0) await testClient.mine({ blocks: gap });
    const after = await waitFor('the owner row to record the burn', async () => {
      const row = ownerRow(assetId.value);
      return row.length === 1 && row[0][0] === ZERO ? row : undefined;
    }, { timeoutMs: 120_000, intervalMs: 1000 });
    await waitFor('the listing of the burned token to stop being offered', async () =>
      orderStatus(order.hash) === 'invalidated', { timeoutMs: 60_000 });
    console.log(`T1 owner row after ${after.ms} ms: ${JSON.stringify(after.value)}`);
    expect(Number(after.value[0][1])).toBeGreaterThanOrEqual(stored);
    const owners = await apiOwners(tokenId, ERC721_BURNABLE);
    expect(owners.every((o) => o.address?.toLowerCase() === ZERO)).toBe(true);
    expect(orderStatus(order.hash)).toBe('invalidated');
  });

  it('T2: a deferral made by the NFT poller while the Seaport poller retries the listing survives the retry; the listing ends not offered', async () => {
    const maker = await throwaway();
    const makerAddress = addressOf(maker as never);
    const tokenId = await freshErc1155(makerAddress, 10n);
    // six one-unit listings; the NFT poller re-derives 5 inside an event
    // (this stack's budget) and defers the most expensive one: X
    const created = await listMany(
      maker as never,
      Array.from({ length: 6 }, (_, i) => ({
        tokenId,
        price: `${0.001 + i / 100_000}`,
        quantity: 1,
        contract: ERC1155,
        tokenType: 'ERC1155' as const,
      })),
    );
    const x = orderId(created[5].hash);

    // the Seaport poller's balance reads of this contract are held
    const hold = await rpcFault.add({ client: 'poller', method: 'eth_call', to: ERC1155, dataIncludes: BALANCE_OF_1155, action: 'hold' });
    try {
      // an event of the token (one unit to the maker itself): X deferred at B0
      const first = await transferErc1155(maker as never, makerAddress, tokenId, 1n);
      const b0 = Number(first.blockNumber);
      await waitFor('X to be deferred', async () => deadLetter(x)?.[0] === 'retrying', { timeoutMs: 60_000, intervalMs: 250 });
      // the Seaport poller's retry of X has read the head and waits for its balance read
      const held = await waitFor('the retry of X to be held', async () => (await rpcFault.state(hold)).holding > 0, {
        timeoutMs: 60_000,
        intervalMs: 100,
      });
      const heldAt = Date.now();
      // meanwhile the maker sells every unit: the NFT poller defers X at B1
      const sale = await transferErc1155(maker as never, addressOf(wallets.buyer), tokenId, 10n);
      const b1 = Number(sale.blockNumber);
      await waitFor('the NFT poller to defer X at the sale block', async () => Number(deadLetter(x)?.[1]) >= b1, {
        timeoutMs: ROW_TIMEOUT_MS - 3_000,
        intervalMs: 100,
      });
      console.log(`T2 X deferred at ${b0}; retry held after ${held.ms} ms; deferred again at ${deadLetter(x)?.[1]} (sale ${b1}) ${Date.now() - heldAt} ms into the hold`);
      // the deferral landed while the retry was held (before its row timeout)
      expect(Date.now() - heldAt).toBeLessThan(ROW_TIMEOUT_MS);
    } finally {
      await rpcFault.remove(hold);
    }
    // the retry answers "the maker holds it" (its read was at the older head)
    // and resolves - now only a row of a block it read at or past
    // (an ERC-1155 listing whose maker lacks the units is 'unfunded': not
    // offered, back once the units are)
    const settled = await waitFor('X to stop being offered', async () => orderStatus(created[5].hash) !== 'active', {
      timeoutMs: 90_000,
      intervalMs: 1000,
    });
    console.log(`T2 X ${orderStatus(created[5].hash)} after ${settled.ms} ms; row ${JSON.stringify(deadLetter(x))}`);
    expect(deadLetter(x)?.[0]).toBe('resolved');
    expect(Number(deadLetter(x)?.[2])).toBe(0); // never timed out: the race, not a failure
    // the same state as the five re-derived inside the sale's event
    for (const c of created) expect(orderStatus(c.hash)).toBe(orderStatus(created[0].hash));
    expect(orderStatus(created[0].hash)).not.toBe('active');
  });
});
