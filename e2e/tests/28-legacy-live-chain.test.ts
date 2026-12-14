import { randomBytes, randomUUID } from 'node:crypto';
import { erc721Abi, getAddress, parseEther } from 'viem';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ERC721_BURNABLE,
  SEAPORT_1_6_ABI,
  SEAPORT_ADDRESS,
  addressOf,
  apiClient,
  apiOwners,
  assetId,
  buy,
  cancel,
  ethBalance,
  freshErc721,
  historyRows,
  isOfferedByApi,
  list,
  orderStatus,
  publicClient,
  signInApiClient,
  sql,
  waitFor,
  wallets,
} from '../helpers/harness';
import { freshWallet, lastQuarantineId, lit, pollerProgress, seedLegacy } from '../helpers/legacy-seed';

const { buyer, stranger, creator } = wallets;
const lower = (address: string) => address.toLowerCase();
const CONTRACT = lower(ERC721_BURNABLE);
/** How long a poller may take to get past the block of an event it can apply. */
const POLLER_BOUND_MS = 120_000;
/** The legacy creator fee (three decimals) and what 0041 rounds it to. */
const LEGACY_FEE = '2.555';
const ROUNDED_FEE = 2.55;
const PRICE = '0.01';
/** Lifetime of the listing that is left to expire (it must outlive the seed and the first legs). */
const EXPIRY_SECONDS = 150;

const hex32 = () => `0x${randomBytes(32).toString('hex')}`;
const bytea = (text: string) => `convert_to(${lit(text)}, 'UTF8')`;
const statusById = (id: string) =>
  sql(`select status from seaport_order where id = ${lit(id)}`)[0]?.[0];

/**
 * GAP 1(c) / V1 (review 5): legacy rows -- the nasty rows of the upgrade test
 * (scripts/upgrade-test/seed-legacy.sql), brought to their post-upgrade state
 * by running the Up SQL of migrations 202612080040-0044 over them
 * (helpers/legacy-seed.ts says how) -- on a LIVE chain: their NFTs are sold
 * and transferred, their maker cancels and increments the counter, some
 * expire. Both pollers must keep advancing past every event, every event must
 * be applied, and the legacy rows must end in the right state:
 *
 *   - an open order whose stored counter is above the chain counter at the
 *     event block (legacy code never checked it): INVALIDATED
 *   - orders quarantined by 0042 for an impossible counter / salt: INVALIDATED
 *     once an event makes the server look at them (one past its end time is
 *     closed: expired or invalidated)
 *   - two wallet rows equal once lowercased: the earliest-created (here also
 *     the canonical one) kept, the other flagged legacy_quarantined, never
 *     merged; sign-in finds the kept one
 *   - real legacy orders (offerer / recipients in another case, salt / counter
 *     in a non-canonical spelling, items without item_index, a creator fee
 *     stored with three decimals) are bought, cancelled, voided by the
 *     counter and expired like any other order.
 * (orchestrator defaults, NOT yet confirmed by the product owner)
 *
 * Fresh maker wallet and fresh ERC-721 token ids per run; synthetic rows,
 * wallets and quarantine records are deleted and the collection's creator
 * fee restored afterwards, so the scenario runs twice on one stack.
 */
describe('28. legacy data on a live chain (GAP 1c, V1)', () => {
  let maker: Awaited<ReturnType<typeof freshWallet>>;
  let makerLower: string;
  const tokens: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F', bigint> = {} as never;
  const assetIds: Record<string, string> = {};
  const real: Record<'A' | 'C' | 'D' | 'E' | 'F', { hash: `0x${string}`; id: string; order: Awaited<ReturnType<typeof list>> }> =
    {} as never;
  /** synthetic legacy rows: id -> description */
  const synthetic = {
    counterAheadA: randomUUID(), // tokenA, counter 5 (chain 0)
    counterAheadB: randomUUID(), // tokenB, counter 5
    quarantinedCounterB: randomUUID(), // tokenB, counter "1.5"
    quarantinedSaltB: randomUUID(), // tokenB, salt 0x + 65 digits (>= 2^256)
    quarantinedSaltPastD: randomUUID(), // tokenD, salt 0x + 65 digits, ended a day ago
  };
  const accounts = { kept: randomUUID(), loser: randomUUID() };
  const userWallets = { kept: randomUUID(), loser: randomUUID() };
  const ownershipDup = randomUUID();
  let collectionId: string;
  let savedCollection: string[];
  const eventTxs: string[] = [];
  let migrationReport = '';
  let quarantineIdBefore: number | undefined;
  let originalSaltF = '';

  const saltOf = (id: string) =>
    sql(`select lootex_bytea_text(salt) from seaport_order where id = ${lit(id)}`)[0][0];
  const realRow = (hash: string) =>
    sql(`select id from seaport_order where hash = ${bytea(lower(hash))}`)[0]?.[0];
  const assetRowId = (tokenId: bigint) =>
    sql(
      `select a.id from asset a join contract c on c.id = a.contract_id where convert_from(c.address, 'utf8') = ${lit(CONTRACT)} and a.token_id = ${lit(tokenId.toString())}`,
    )[0]?.[0];
  const ownerInApi = async (tokenId: bigint) =>
    (await apiOwners(tokenId, ERC721_BURNABLE)).map((o) => lower(`${o.address}`));
  const quarantine = (rowId: string) =>
    sql(
      `select column_name || ':' || action from migration_quarantine where row_id = ${lit(rowId)} order by id`,
    ).map(([value]) => value);

  /** Both pollers have recorded `block` as done (an event they could not apply would hold them before it). */
  const pollersPast = (block: bigint, what: string) =>
    waitFor(
      `both pollers to get past block ${block} (${what})`,
      async () => {
        const p = pollerProgress();
        return p.seaport >= Number(block) && p.nft >= Number(block) ? p : false;
      },
      { timeoutMs: POLLER_BOUND_MS, intervalMs: 1000 },
    );

  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    maker = await freshWallet();
    makerLower = lower(addressOf(maker));

    for (const key of ['A', 'B', 'C', 'D', 'E', 'F'] as const) {
      tokens[key] = await freshErc721(addressOf(maker));
    }
    for (const key of ['A', 'B', 'C', 'D', 'E', 'F'] as const) {
      const tokenId = tokens[key];
      await waitFor(`the API to know token ${key}`, async () =>
        (await ownerInApi(tokenId).catch((): string[] => [])).includes(makerLower),
      );
      assetIds[key] = assetRowId(tokenId) as string;
      expect(assetIds[key]).toBeTruthy();
    }

    // the fixture collection's creator fee: what 0041 leaves of the legacy
    // 2.555 (set first, so that the listings below carry it)
    [[collectionId, ...savedCollection]] = sql(
      `select id, is_creator_fee::text, coalesce(creator_fee::text, '0'), coalesce(creator_fee_address, ''), coalesce(owner_address, '') from collections where contract_address = ${lit(CONTRACT)}`,
    );
    expect(collectionId).toBeTruthy();
    sql(
      `update collections set is_creator_fee = true, creator_fee = ${ROUNDED_FEE}, creator_fee_address = ${lit(lower(addressOf(creator)))} where id = ${lit(collectionId)}`,
    );
    await waitFor('the asset API to show the creator fee', async () => {
      const asset = await apiClient.assets.getAsset(assetId(tokens.A, ERC721_BURNABLE));
      return asset.collectionIsCreatorFee === true && Number(asset.collectionCreatorFee) === ROUNDED_FEE;
    });

    // real listings, signed the way the sell modal does
    const durations = { A: 24 * 3600, C: 24 * 3600, D: 24 * 3600, E: EXPIRY_SECONDS, F: 24 * 3600 };
    for (const key of ['A', 'C', 'D', 'E', 'F'] as const) {
      const order = await list(maker, {
        tokenId: tokens[key],
        contract: ERC721_BURNABLE,
        price: PRICE,
        durationSeconds: durations[key],
      });
      real[key] = { hash: order.hash as `0x${string}`, id: realRow(order.hash) as string, order };
      expect(real[key].id).toBeTruthy();
    }

    // ---- the legacy rows (HEAD-era spellings), then the migrations ----
    const makerCk = getAddress(makerLower);
    const upperRecipients = (orderId: string) =>
      `UPDATE seaport_order_asset SET item_index = NULL,
              recipient = CASE WHEN lootex_canonical_address(lootex_bytea_text(recipient)) IS NULL THEN recipient
                               ELSE convert_to('0x' || upper(substr(lootex_bytea_text(recipient), 3)), 'UTF8') END
        WHERE seaport_order_id = ${lit(orderId)};`;
    const legacy: string[] = [
      // the collection as the HEAD code stored it
      `UPDATE collections SET creator_fee = ${LEGACY_FEE}, creator_fee_address = ${lit(getAddress(addressOf(creator)))},
              owner_address = 'eth' WHERE id = ${lit(collectionId)};`,
    ];
    for (const key of ['A', 'C', 'D', 'E', 'F'] as const) {
      legacy.push(
        // review 6 (X2 / X17): the code before review 6 recorded no creation-time read blocks
        `UPDATE seaport_order SET offerer = ${bytea(makerCk)}, chain_read_block = NULL, counter_read_block = NULL,
                counter_read_block_time = NULL WHERE id = ${lit(real[key].id)};`,
        upperRecipients(real[key].id),
        `UPDATE seaport_order_history SET from_address = convert_to('0x' || upper(substr(lootex_bytea_text(from_address), 3)), 'UTF8')
          WHERE hash = ${bytea(lower(real[key].hash))} AND lootex_canonical_address(lootex_bytea_text(from_address)) IS NOT NULL;`,
      );
    }
    // F: hex salt with two more leading zeros (66 digits, upgrade-test row 2);
    // D: counter "-0"; E: decimal salt with leading zeros ("007")
    originalSaltF = saltOf(real.F.id);
    expect(originalSaltF).toMatch(/^0x0[0-9a-f]{63}$/);
    legacy.push(
      `UPDATE seaport_order SET salt = ${bytea(`0x00${saltOf(real.F.id).slice(2)}`)} WHERE id = ${lit(real.F.id)};`,
      `UPDATE seaport_order SET counter = '-0' WHERE id = ${lit(real.D.id)};`,
      `UPDATE seaport_order SET salt = ${bytea(`000${BigInt(saltOf(real.E.id)).toString()}`)} WHERE id = ${lit(real.E.id)};`,
    );
    // synthetic orders of the maker: copies of A's (legacified) rows
    const copy = (id: string, token: 'A' | 'B' | 'D', set: string) => `
      CREATE TEMP TABLE c_o ON COMMIT DROP AS SELECT * FROM seaport_order WHERE id = ${lit(real.A.id)};
      UPDATE c_o SET id = ${lit(id)}, hash = ${bytea(hex32())},
             created_at = now() - interval '30 days', updated_at = now() - interval '30 days', ${set};
      INSERT INTO seaport_order SELECT * FROM c_o;
      CREATE TEMP TABLE c_i ON COMMIT DROP AS SELECT * FROM seaport_order_asset WHERE seaport_order_id = ${lit(real.A.id)};
      UPDATE c_i SET id = gen_random_uuid(), seaport_order_id = ${lit(id)}, item_index = NULL;
      UPDATE c_i SET asset_id = ${lit(assetIds[token])}, identifier_or_criteria = ${bytea(tokens[token].toString())} WHERE side = 0;
      INSERT INTO seaport_order_asset SELECT * FROM c_i;
      DROP TABLE c_o; DROP TABLE c_i;`;
    const bigSalt = `0x1${'f'.repeat(64)}`; // 65 digits, >= 2^256
    legacy.push(
      copy(synthetic.counterAheadA, 'A', `counter = '5'`),
      copy(synthetic.counterAheadB, 'B', `counter = '5'`),
      copy(synthetic.quarantinedCounterB, 'B', `counter = '1.5'`),
      copy(synthetic.quarantinedSaltB, 'B', `salt = ${bytea(bigSalt)}`),
      copy(
        synthetic.quarantinedSaltPastD,
        'D',
        `salt = ${bytea(bigSalt)}, end_time = extract(epoch FROM now())::int - 86400`,
      ),
    );
    // the maker's ownership of A cached twice (another spelling, older)
    legacy.push(
      `INSERT INTO asset_as_eth_account (id, asset_id, quantity, owner_address, contract_id, created_at, updated_at)
       SELECT ${lit(ownershipDup)}, asset_id, quantity, ${lit(makerCk)}, contract_id, now() - interval '2 days', now() - interval '2 days'
         FROM asset_as_eth_account WHERE asset_id = ${lit(assetIds.A)} AND owner_address = ${lit(makerLower)};`,
    );
    // two accounts whose wallets are the maker's address in two spellings;
    // the earliest-created one is the canonical (lowercase) one
    const tag = randomBytes(4).toString('hex');
    legacy.push(
      `INSERT INTO user_accounts (id, username) VALUES (${lit(accounts.kept)}, ${lit(`legacy-${tag}-kept`)}),
                                                     (${lit(accounts.loser)}, ${lit(`legacy-${tag}-dup`)});`,
      `INSERT INTO user_wallets (id, account_id, transport, provider, chain_family, address, created_at) VALUES
         (${lit(userWallets.kept)}, ${lit(accounts.kept)}, 'Injected', 'METAMASK_INJECTED', 'ETH', ${lit(makerLower)}, now() - interval '2 days'),
         (${lit(userWallets.loser)}, ${lit(accounts.loser)}, 'Injected', 'METAMASK_INJECTED', 'ETH', ${lit(makerCk)}, now() - interval '1 day');`,
    );
    quarantineIdBefore = lastQuarantineId();
    migrationReport = seedLegacy(legacy.join('\n'));
  });

  afterAll(() => {
    const ids = Object.values(synthetic).map(lit).join(', ');
    sql(`update asset_extra set best_listing_order_id = null where best_listing_order_id in (${ids})`);
    sql(`delete from seaport_order_asset where seaport_order_id in (${ids})`);
    sql(`delete from seaport_order where id in (${ids})`);
    sql(`delete from user_wallets where id in (${lit(userWallets.kept)}, ${lit(userWallets.loser)})`);
    sql(`delete from user_wallets where lower(address) = ${lit(makerLower ?? '0x')}`);
    sql(`delete from user_accounts where id in (${lit(accounts.kept)}, ${lit(accounts.loser)})`);
    // the seed's records (every row the migrations changed is one of ours)
    if (quarantineIdBefore !== undefined) {
      sql(`delete from migration_quarantine where id > ${quarantineIdBefore}`);
    }
    if (collectionId && savedCollection) {
      const [isFee, fee, feeAddress, owner] = savedCollection;
      sql(
        `update collections set is_creator_fee = ${isFee === 'true'}, creator_fee = ${Number(fee)},
                creator_fee_address = ${feeAddress ? lit(feeAddress) : 'NULL'}, owner_address = ${owner ? lit(owner) : 'NULL'}
          where id = ${lit(collectionId)}`,
      );
    }
  });

  it('the migrations bring the legacy rows to their post-upgrade state', () => {
    expect(migrationReport).toBeDefined();
    // counters / salts: canonical spelling, or quarantined (and hidden)
    expect(quarantine(real.A.id)).toEqual(expect.arrayContaining(['offerer:normalised']));
    expect(quarantine(real.F.id)).toEqual(expect.arrayContaining(['salt:normalised', 'offerer:normalised']));
    expect(quarantine(real.D.id)).toEqual(expect.arrayContaining(['counter:normalised']));
    expect(quarantine(real.E.id)).toEqual(expect.arrayContaining(['salt:normalised']));
    expect(quarantine(synthetic.quarantinedCounterB)).toContain('counter:quarantined');
    expect(quarantine(synthetic.quarantinedSaltB)).toContain('salt:quarantined');
    expect(quarantine(synthetic.quarantinedSaltPastD)).toContain('salt:quarantined');
    for (const id of [synthetic.quarantinedCounterB, synthetic.quarantinedSaltB]) {
      expect(sql(`select legacy_quarantined, shape_failing, status from seaport_order where id = ${lit(id)}`)[0]).toEqual([
        't',
        't',
        'active',
      ]);
    }
    expect(sql(`select counter from seaport_order where id = ${lit(real.D.id)}`)[0][0]).toBe('0');
    // review 6, X7: the start-up repair recovered the signed item order of the legacy rows from
    // their order hash (the synthetic copies carry a made-up hash: no item order matches them)
    expect(
      sql(`select count(*) from seaport_order_asset where seaport_order_id = ${lit(real.A.id)} and item_index is null`)[0][0],
    ).toBe('0');
    expect(
      sql(`select outcome from order_signed_item_repair where order_id = ${lit(real.A.id)}`)[0][0],
    ).toBe('matched');
    expect(
      sql(`select outcome from order_signed_item_repair where order_id = ${lit(synthetic.counterAheadA)}`)[0][0],
    ).toBe('no-match');
    expect(
      sql(`select lootex_bytea_text(offerer) from seaport_order where id = ${lit(real.A.id)}`)[0][0],
    ).toBe(makerLower);
    // the creator fee: rounded half-down, recipient lowercased, 'eth' owner cleared
    expect(quarantine(collectionId)).toEqual(
      expect.arrayContaining(['creator_fee:rounded', 'creator_fee_address:normalised']),
    );
    expect(
      sql(`select creator_fee::text, creator_fee_address, coalesce(owner_address, 'NULL') from collections where id = ${lit(collectionId)}`)[0],
    ).toEqual([String(ROUNDED_FEE), lower(addressOf(creator)), 'NULL']);
    // collisions once lowercased: never merged
    expect(quarantine(ownershipDup)).toEqual(['owner_address:removed']);
    expect(quarantine(userWallets.loser)).toEqual(['address:quarantined']);
    expect(
      sql(
        `select id, account_id, address, legacy_quarantined from user_wallets where lower(address) = ${lit(makerLower)} order by created_at`,
      ),
    ).toEqual([
      [userWallets.kept, accounts.kept, makerLower, 'f'],
      [userWallets.loser, accounts.loser, getAddress(makerLower), 't'],
    ]);
  });

  it('quarantined orders are hidden; sign-in finds the kept wallet and merges nothing', async () => {
    for (const id of [synthetic.quarantinedCounterB, synthetic.quarantinedSaltB]) {
      const [hash] = sql(`select lootex_bytea_text(hash) from seaport_order where id = ${lit(id)}`)[0];
      expect(await isOfferedByApi({ hash: hash as `0x${string}` })).toBe(false);
    }
    await signInApiClient(addressOf(maker), (message) => maker.signMessage({ message }));
    expect(
      sql(
        `select id, account_id, address, legacy_quarantined from user_wallets where lower(address) = ${lit(makerLower)} order by created_at`,
      ),
    ).toEqual([
      [userWallets.kept, accounts.kept, makerLower, 'f'],
      [userWallets.loser, accounts.loser, getAddress(makerLower), 't'],
    ]);
  });

  it('sale of a legacy listing whose NFT also has a counter-ahead listing: applied, pollers advance', async () => {
    const creatorBefore = await ethBalance(addressOf(creator));
    const receipt = await buy(buyer, [real.A.hash], { sync: false });
    eventTxs.push(receipt.transactionHash);
    const progress = await pollersPast(receipt.blockNumber, 'sale');
    console.log(`[scenario 28] pollers past the sale after ${progress.ms}ms`);

    await waitFor('the sale to be recorded', async () => orderStatus(real.A.hash) === 'filled');
    expect(historyRows(real.A.hash)).toEqual(
      expect.arrayContaining([
        // the activity rows the other scenarios check (01, 13): the sale with
        // its transaction, the listing row marked Fulfilled
        expect.objectContaining({ category: 'sale', txHash: lower(receipt.transactionHash) }),
        expect.objectContaining({ category: 'list', status: 'Fulfilled' }),
      ]),
    );
    await waitFor('the API to show the buyer as owner', async () => {
      const owners = await ownerInApi(tokens.A);
      return owners.length === 1 && owners[0] === lower(addressOf(buyer));
    });
    expect(
      sql(`select owner_address from asset_as_eth_account where asset_id = ${lit(assetIds.A)} and quantity <> '0'`),
    ).toEqual([[lower(addressOf(buyer))]]);
    // the rounded creator fee was paid
    expect((await ethBalance(addressOf(creator))) - creatorBefore).toBe(
      (parseEther(PRICE) * BigInt(Math.round(ROUNDED_FEE * 100))) / 10_000n,
    );
    // counter ahead of the chain at the event block: never fillable
    await waitFor('the counter-ahead listing of A to be invalidated', async () =>
      statusById(synthetic.counterAheadA) === 'invalidated',
    );
  });

  it('cancel of a legacy listing (offerer / recipients in another case, no item_index): applied', async () => {
    const [receipt] = await cancel(maker, [real.C.order], { sync: false });
    eventTxs.push(receipt.transactionHash);
    await pollersPast(receipt.blockNumber, 'cancel');
    await waitFor('the cancel to be applied', async () => orderStatus(real.C.hash) === 'cancelled');
  });

  it('V11: a legacy listing whose hex salt had more than 64 digits is still buyable after 0042', async () => {
    // 0042 "normalises" 0x00 + 64 digits by dropping EVERY leading zero; a
    // salt with leading zeros of its own (most SDK salts) then has < 64
    // digits, a form the purchase modal's shape check refuses
    expect(saltOf(real.F.id)).toBe(originalSaltF);
    const receipt = await buy(buyer, [real.F.hash], { sync: false });
    eventTxs.push(receipt.transactionHash);
    await pollersPast(receipt.blockNumber, 'sale of F');
    await waitFor('the sale of F to be recorded', async () => orderStatus(real.F.hash) === 'filled');
  });

  it('transfer of an NFT with counter-ahead and quarantined listings: applied, those listings invalidated', async () => {
    const hash = await maker.writeContract({
      address: ERC721_BURNABLE,
      abi: erc721Abi,
      functionName: 'transferFrom',
      args: [addressOf(maker), addressOf(stranger), tokens.B],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    eventTxs.push(receipt.transactionHash);
    await pollersPast(receipt.blockNumber, 'transfer');
    await waitFor('the API to show the new owner of B', async () => {
      const owners = await ownerInApi(tokens.B);
      return owners.length === 1 && owners[0] === lower(addressOf(stranger));
    });
    for (const id of [synthetic.counterAheadB, synthetic.quarantinedCounterB, synthetic.quarantinedSaltB]) {
      await waitFor(`legacy listing ${id} of B to be invalidated`, async () => statusById(id) === 'invalidated', {
        timeoutMs: 30_000,
      });
    }
  });

  it('expiry: the legacy listing with a decimal salt expires; a quarantined one past its end is closed', async () => {
    await waitFor('the legacy listing E to expire', async () => orderStatus(real.E.hash) === 'expired', {
      timeoutMs: (EXPIRY_SECONDS + 120) * 1000,
      intervalMs: 2000,
    });
    expect(['expired', 'invalidated']).toContain(statusById(synthetic.quarantinedSaltPastD));
  }, (EXPIRY_SECONDS + 180) * 1000);

  it('CounterIncremented voids the legacy listing stored with counter "-0"', async () => {
    const hash = await maker.writeContract({
      address: SEAPORT_ADDRESS as `0x${string}`,
      abi: SEAPORT_1_6_ABI,
      functionName: 'incrementCounter',
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    eventTxs.push(receipt.transactionHash);
    await pollersPast(receipt.blockNumber, 'counter');
    await waitFor('the "-0" listing to be cancelled', async () => orderStatus(real.D.hash) === 'cancelled');
  });

  it('no event of this scenario was dead-lettered or left retrying; pollers still advancing', async () => {
    const txs = eventTxs.map((tx) => lit(lower(tx))).join(', ');
    expect(sql(`select event_key, status, attempts, poller, transient_failures, block_number,
      created_at, resolved_at, left(last_error, 300) from poller_dead_letter where lower(tx_hash) in (${txs})`)).toEqual([]);
    const head = await publicClient.getBlockNumber();
    await pollersPast(head, 'head at the end');
  });
});
