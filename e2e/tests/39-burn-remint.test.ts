import { describe, expect, it } from 'vitest';
import {
  ERC721_BURNABLE,
  addressOf,
  apiOwners,
  burnErc721,
  buy,
  erc721BurnableAbi,
  freshErc721,
  list,
  orderStatus,
  publicClient,
  rpcFault,
  sql,
  waitFor,
  wallets,
} from '../helpers/harness';

/**
 * Review 11 U1 (class C): a burn log never closes the valid listing of a
 * re-minted token. The burnable fixture (contracts/E2E721.sol) has an open
 * `mint` that accepts a burned id again (a bridge / wrapper re-issuing it).
 *
 * As found the NFT poller "trusted" a burn log it read itself: the zero
 * address written as valid for the head it read the logs up to, and every
 * open listing of the token invalidated with no chain read. Burned, re-minted
 * to the buyer, the buyer lists (the creation-time chain checks pass), then
 * the poller applies the burn log late: the buyer's valid listing was closed
 * for good. Now the burn log is applied like any transfer: `ownerOf` read at
 * or past the head, the listings re-derived from the chain.
 *
 * The NFT poller's eth_getLogs fail in the RPC proxy while the burn, the
 * re-mint and the listing happen, so it applies both logs afterwards, in log
 * order (burn first), at a head past both. Model: specs/AssetOwnership.tla
 * "burnRead" (O10). DB test: core/dao/burn-remint.review11.dbtest.ts.
 */
const ZERO = '0x0000000000000000000000000000000000000000';

const assetIdOf = (tokenId: bigint) =>
  sql(
    `select a.id from asset a join contract c on c.id = a.contract_id
      where lootex_bytea_text(c.address) = '${ERC721_BURNABLE.toLowerCase()}' and a.token_id = '${tokenId}'`,
  )[0]?.[0];
const ownerRow = (assetId: string) =>
  sql(`select owner_address, owner_read_block from asset_as_eth_account where asset_id = '${assetId}'`);
const progress = () =>
  Number(sql(`select max(last_polled_block) from poller_progress_project where project_name like 'NFT_Transfer%'`)[0]?.[0] ?? 0);

const imported = async (tokenId: bigint, owner: string) =>
  (
    await waitFor('the NFT poller to import the minted token', async () => {
      const id = assetIdOf(tokenId);
      return id && ownerRow(id)[0]?.[0] === owner.toLowerCase() ? id : undefined;
    }, { timeoutMs: 90_000, intervalMs: 1000 })
  ).value as string;

describe('39 review 11: a late burn log never closes the listing of a re-minted token', () => {
  it('burn, re-mint to the buyer, the buyer lists, then the poller applies the range: listing stays active and is bought; owner row is the buyer', async () => {
    const { seller, buyer, seller2, stranger } = wallets;
    const tokenId = await freshErc721(addressOf(seller));
    const assetId = await imported(tokenId, addressOf(seller));

    // the NFT poller reads no logs until released
    const blind = await rpcFault.add({ client: 'nft', method: 'eth_getLogs', action: 'fail' });
    let order: Awaited<ReturnType<typeof list>>;
    let mintBlock: number;
    try {
      const burn = await burnErc721(seller, tokenId);
      const hash = await stranger.writeContract({
        address: ERC721_BURNABLE,
        abi: erc721BurnableAbi,
        functionName: 'mint',
        args: [addressOf(buyer), tokenId],
      });
      const mint = await publicClient.waitForTransactionReceipt({ hash });
      mintBlock = Number(mint.blockNumber);
      console.log(`U1 burn at ${burn.blockNumber}, re-mint to the buyer at ${mintBlock}; NFT progress ${progress()}`);
      // the poller has not applied the burn yet: the row still names the seller
      expect(ownerRow(assetId)[0]?.[0]).toBe(addressOf(seller).toLowerCase());
      order = await list(buyer, { tokenId, contract: ERC721_BURNABLE, price: '0.01' });
      expect(orderStatus(order.hash)).toBe('active');
    } finally {
      await rpcFault.remove(blind);
    }

    // the poller applies the range: the burn log first, then the re-mint
    await waitFor('the NFT poller to pass the re-mint block', async () => progress() >= mintBlock, {
      timeoutMs: 120_000,
      intervalMs: 1000,
    });
    const row = await waitFor('the owner row to name the buyer', async () => {
      const r = ownerRow(assetId);
      return r.length === 1 && r[0][0] === addressOf(buyer).toLowerCase() ? r : undefined;
    }, { timeoutMs: 30_000, intervalMs: 500 });
    console.log(`U1 after the range: owner row ${JSON.stringify(row.value)}, listing ${orderStatus(order.hash)}`);
    expect(Number(row.value[0][1])).toBeGreaterThanOrEqual(mintBlock);
    expect(orderStatus(order.hash)).toBe('active');
    const owners = await apiOwners(tokenId, ERC721_BURNABLE);
    expect(owners.map((o) => o.address?.toLowerCase())).toEqual([addressOf(buyer).toLowerCase()]);

    // and it can be bought
    const receipt = await buy(seller2, [order.hash]);
    expect(receipt.status).toBe('success');
    const owner = await publicClient.readContract({
      address: ERC721_BURNABLE,
      abi: erc721BurnableAbi,
      functionName: 'ownerOf',
      args: [tokenId],
    });
    expect(owner.toLowerCase()).toBe(addressOf(seller2).toLowerCase());
    await waitFor('the listing to be marked filled', async () => orderStatus(order.hash) === 'filled', {
      timeoutMs: 60_000,
    });
    await burnErc721(seller2, tokenId).catch(() => undefined);
  });

  it('plain burn: the owner row ends as the zero address and the former owner\'s listing is invalidated', async () => {
    const { seller } = wallets;
    const tokenId = await freshErc721(addressOf(seller));
    const assetId = await imported(tokenId, addressOf(seller));
    const order = await list(seller, { tokenId, contract: ERC721_BURNABLE, price: '0.01' });
    expect(orderStatus(order.hash)).toBe('active');
    const burn = await burnErc721(seller, tokenId);
    const row = await waitFor('the owner row to record the burn', async () => {
      const r = ownerRow(assetId);
      return r.length === 1 && r[0][0] === ZERO ? r : undefined;
    }, { timeoutMs: 90_000, intervalMs: 1000 });
    await waitFor('the listing of the burned token to be invalidated', async () =>
      orderStatus(order.hash) === 'invalidated', { timeoutMs: 60_000 });
    console.log(`U1 plain burn at ${burn.blockNumber}: owner row ${JSON.stringify(row.value)}`);
    expect(Number(row.value[0][1])).toBeGreaterThanOrEqual(Number(burn.blockNumber));
    expect(orderStatus(order.hash)).toBe('invalidated');
  });
});
