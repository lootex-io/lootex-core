import { describe, expect, it } from 'vitest';
import { http, createWalletClient, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { activeChain } from '@/sdk/chains/constants';
import {
  ERC1155,
  addressOf,
  buy,
  freshErc1155,
  listMany,
  rpcUrl,
  sql,
  statusOf,
  testClient,
  waitFor,
  wallets,
} from '../helpers/harness';

/**
 * Review 9 S1 (class B: cheaply stalling the pollers). As found there was no
 * cap on open listings per (maker, asset), and when an asset changed hands
 * the poller re-derived EVERY open listing of the holders inside the event,
 * with no budget (each a head read plus pinned eth_calls; when the seller
 * still holds enough units nothing changes and nothing is written). N
 * one-unit listings of an ERC-1155 token and one fill made the round
 * outrun POLLER_MAX_RUN_MS: the watchdog abandoned it before progress was
 * saved, the next round read the same range - for ever.
 *
 * Now: at most MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE (20) open listings per
 * maker and token (400 beyond, nothing stored); inside an event at most
 * EVENT_POLLER_SIDE_MAX_PER_EVENT listings are re-derived (this stack: 5,
 * docker-compose.e2e.yml), the rest is DEFERRED to the persisted retry path
 * (poller_dead_letter 'order-revalidate', status retrying, no attempt
 * counted); the event is applied and progress saved at once, and the retry
 * path re-derives every deferred listing after the range.
 * Model: specs/PollerProgress.tla "sideBudget", L_SideFloodSettles.
 */
const CAP = 20;
const PER_EVENT = Number(process.env.E2E_POLLER_SIDE_MAX_PER_EVENT ?? 5);
/** the fill's block is passed by both pollers within this (a 20-listing flood) */
const PROGRESS_BOUND_MS = 30_000;

const throwaway = async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  await testClient.setBalance({ address: account.address, value: parseEther('1') });
  return createWalletClient({ account, chain: activeChain, transport: http(rpcUrl) });
};

const listings = (tokenId: bigint, count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => ({
    tokenId,
    price: `${0.001 + (from + i) / 100_000}`,
    quantity: 1,
    contract: ERC1155,
    tokenType: 'ERC1155' as const,
  }));

const openListingIds = (maker: string, tokenId: bigint) =>
  sql(
    `select so.id from seaport_order so join seaport_order_asset soa on soa.seaport_order_id = so.id
      where lootex_bytea_text(so.offerer) = '${maker.toLowerCase()}' and so.category = 'listing'
        and so.status in ('active', 'unfunded') and soa.item_type = 3
        and lootex_bytea_text(soa.identifier_or_criteria) = '${tokenId}'`,
  ).map(([id]) => id);

const seaportProgress = () =>
  Number(sql(`select last_polled_block from poller_progress order by chain_id limit 1`)[0][0]);
const nftProgress = () =>
  Number(sql(`select last_polled_block from poller_progress_project where project_name like 'NFT_Transfer_%' limit 1`)[0][0]);

describe('37 review 9 S1: side re-derivations are bounded; no set of stored orders stalls the pollers', () => {
  it('refuses more than 20 open listings of one token by one maker (400, nothing stored)', async () => {
    const maker = await throwaway();
    const tokenId = await freshErc1155(addressOf(maker as never), 40n);
    const status = await statusOf(() => listMany(maker as never, listings(tokenId, CAP + 1)));
    const stored = openListingIds(addressOf(maker as never), tokenId).length;
    console.log(`S1 cap: ${CAP + 1} listings in one bulk -> ${status}, stored ${stored}`);
    expect(status).toBe(400);
    expect(stored).toBe(0);
    // up to the cap is fine, one more in a later request is refused
    await listMany(maker as never, listings(tokenId, CAP));
    expect(openListingIds(addressOf(maker as never), tokenId).length).toBe(CAP);
    expect(await statusOf(() => listMany(maker as never, listings(tokenId, 1, CAP)))).toBe(400);
  });

  it('one fill of a token with 20 open listings: the event is applied at once, the rest deferred and re-derived by the retry path', async () => {
    const maker = await throwaway();
    const makerAddress = addressOf(maker as never);
    const tokenId = await freshErc1155(makerAddress, 40n);
    const created = await listMany(maker as never, listings(tokenId, CAP));
    const ids = openListingIds(makerAddress, tokenId);
    expect(ids.length).toBe(CAP);

    // the buyer takes one unit; no PUT orders/sync (the pollers do the work)
    const started = Date.now();
    const receipt = await buy(wallets.buyer, [created[0].hash as `0x${string}`], { sync: false });
    const block = Number(receipt.blockNumber);
    const seaport = await waitFor('the Seaport poller to pass the fill', async () => seaportProgress() >= block, {
      timeoutMs: PROGRESS_BOUND_MS,
      intervalMs: 250,
    });
    const nft = await waitFor('the NFT poller to pass the transfer', async () => nftProgress() >= block, {
      timeoutMs: PROGRESS_BOUND_MS,
      intervalMs: 250,
    });
    console.log(
      `S1 fill at block ${block}: Seaport poller past it ${seaport.ms} ms after the receipt, NFT poller by ${seaport.ms + nft.ms} ms (${Date.now() - started} ms incl. the purchase)`,
    );

    // the 19 listings left were re-derived: PER_EVENT inside the event, the
    // rest deferred to the retry path (no attempt, no failure counted)
    const rest = openListingIds(makerAddress, tokenId);
    expect(rest.length).toBe(CAP - 1);
    const list = rest.map((id) => `'${id}'`).join(',');
    const deferred = sql(
      `select event_key, attempts, transient_failures from poller_dead_letter
        where poller = 'order-revalidate' and event_key in (${list}) and last_error like '[deferred]%'`,
    );
    console.log(`S1 deferred to the retry path: ${deferred.length} of ${rest.length}`);
    expect(deferred.length).toBeGreaterThanOrEqual(rest.length - PER_EVENT);
    for (const [, attempts] of deferred) expect(Number(attempts)).toBe(0);

    // the retry path re-derives every deferred listing (10 rows a round)
    const resolved = await waitFor(
      'every deferred re-derivation to be resolved',
      async () =>
        Number(
          sql(
            `select count(*) from poller_dead_letter where poller = 'order-revalidate'
              and event_key in (${list}) and status <> 'resolved'`,
          )[0][0],
        ) === 0,
      { timeoutMs: 120_000, intervalMs: 1_000 },
    );
    console.log(`S1 all deferred re-derivations resolved after ${resolved.ms} ms`);
    // the maker still holds 39 units: every listing stays active, none parked
    expect(
      sql(`select count(*) from seaport_order where id in (${list}) and status = 'active'`)[0][0],
    ).toBe(`${CAP - 1}`);
  });
});
