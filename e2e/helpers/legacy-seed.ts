/**
 * Legacy data on a live chain (scenario 28): rows in the form the code before
 * the review-4 migrations stored them (mixed-case addresses, a creator fee
 * with three decimals, counters / salts in non-canonical or impossible
 * spellings, order items without `item_index`), brought to the state an
 * upgrade leaves them in by running the Up SQL of the migrations themselves.
 *
 * How (chosen over hand-writing the post-upgrade state, which would drift from
 * the migrations): ONE transaction that
 *   1. drops the CHECK constraints the legacy values violate -- only
 *      constraints the migrations below drop and re-create (validated)
 *      themselves, so nothing else is ever unprotected;
 *   2. writes the legacy rows (the caller's SQL);
 *   3. runs the `-- +goose Up` section of 202612080040 ... 202612080044, read
 *      from db/migrations at run time (so the scenario follows any change to
 *      them); they are written to be re-runnable (IF NOT EXISTS, DROP ... IF
 *      EXISTS, pg_temp helpers) and touch only rows that are not canonical,
 *      i.e. only the rows of step 2 on a database that is already migrated;
 *   3b. VALIDATEs again every CHECK that was validated before (0043 adds
 *      its CHECKs NOT VALID since review 5 and leaves validation to a later
 *      migration -- the same statement);
 *   4. commits. Other sessions never see the constraints missing (DDL is
 *      transactional; they wait on the table locks for the few hundred ms).
 * `seedLegacy` then checks that every CHECK constraint that existed before
 * exists again, and runs what the server does at its first start after the
 * migrations for rows without `item_index` (review 6, X7): the signed item
 * order repair (apps/server/src/core/order-shape/signed-order-repair.ts, the
 * compiled module of the running API container), which recovers each such
 * order's item order from its order hash and writes it as `item_index`. Only
 * the write half: statuses stay with the pollers this scenario watches (an
 * order no item order of which matches is logged, not invalidated).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { http, createWalletClient, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { E2E_PROJECT, activeChain, rpcUrl, testClient } from './harness';

const repoRoot = process.env.E2E_REPO_ROOT as string;

/**
 * The migrations an upgrade from the baseline runs on legacy rows (review 4),
 * plus review 5's 202612080051, which every upgrade runs right after them
 * (it pads the hex salts 0042 shortened, keeps quarantined orders hidden and
 * converges address duplicates).
 */
export const LEGACY_MIGRATIONS = [
  '202612080040_migration_quarantine',
  '202612080041_collection_creator_fee_quarantine',
  '202612080042_order_uint_quarantine',
  '202612080043_address_canonical',
  '202612080044_legacy_schema_defaults',
  '202612080051_legacy_quarantine_review5',
  // review 9 S3: one owner row per ERC-721 asset (every upgrade runs it; it
  // re-creates the index dropped below and repairs what 0043 left)
  '202612090010_erc721_one_owner_row',
] as const;

/**
 * Unique indexes a legacy row of scenario 28 violates (the maker's ownership
 * of A cached twice, as before 0043); each is re-created by one of
 * LEGACY_MIGRATIONS (202612090010).
 */
const INDEXES_DROPPED_FOR_LEGACY_ROWS = ['asset_as_eth_account_erc721_one_owner'];

/**
 * CHECK constraints a legacy value of scenario 28 violates; each is dropped
 * and re-created by one of LEGACY_MIGRATIONS (0041: creator fee, 0042:
 * counter / salt, 0043: every `*_canonical` address check).
 */
const DROPPED_FOR_LEGACY_ROWS: [table: string, constraint: string][] = [
  ['collections', 'collections_creator_fee_two_decimals'],
  ['collections', 'collections_creator_fee_address_canonical'],
  ['collections', 'collections_owner_address_canonical'],
  ['seaport_order', 'seaport_order_counter_canonical'],
  ['seaport_order', 'seaport_order_salt_uint256'],
  ['seaport_order', 'seaport_order_offerer_canonical'],
  ['seaport_order_asset', 'seaport_order_asset_recipient_canonical'],
  ['seaport_order_history', 'seaport_order_history_from_address_canonical'],
  ['user_wallets', 'user_wallets_address_canonical'],
  ['asset_as_eth_account', 'asset_as_eth_account_owner_address_canonical'],
];

/** The `-- +goose Up` part of a migration file. */
export const migrationUp = (name: string) => {
  const text = fs.readFileSync(path.join(repoRoot, 'db/migrations', `${name}.sql`), 'utf8');
  const up = text.indexOf('-- +goose Up');
  const down = text.indexOf('-- +goose Down');
  if (up < 0 || down < up) throw new Error(`${name}: no goose Up section`);
  return text.slice(up, down);
};

/** Runs a psql script (stdin) in the stack's Postgres, stopping at the first error. */
export const psqlScript = (script: string): string =>
  execFileSync(
    'docker',
    [
      'compose', '-p', E2E_PROJECT, 'exec', '-T', 'postgres',
      'psql', '-U', 'lootex', '-d', 'dex-mainnet', '-X', '-q', '-At', '-F', '\t',
      '-v', 'ON_ERROR_STOP=1',
    ],
    { input: script, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  );

const checkConstraints = () =>
  psqlScript(
    `SELECT conrelid::regclass || '.' || conname || ' ' || convalidated FROM pg_constraint WHERE contype = 'c' AND conrelid <> 0 ORDER BY 1;`,
  )
    .split('\n')
    .filter(Boolean);

/**
 * Writes `legacySql` with the constraints its values violate dropped, then
 * runs the Up SQL of LEGACY_MIGRATIONS over it, in one transaction. Returns
 * the NOTICE output of the migrations (their quarantine report).
 */
export const seedLegacy = (legacySql: string) => {
  const before = checkConstraints();
  const script = [
    'BEGIN;',
    // step 1: only constraints the migrations below re-create
    ...DROPPED_FOR_LEGACY_ROWS.map(
      ([table, constraint]) => `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${constraint};`,
    ),
    ...INDEXES_DROPPED_FOR_LEGACY_ROWS.map((index) => `DROP INDEX IF EXISTS ${index};`),
    // step 2
    legacySql,
    // step 3
    ...LEGACY_MIGRATIONS.map((name) => `-- ${name}\n${migrationUp(name)}`),
    // step 3b: 0043 adds its CHECKs NOT VALID (review 5, V11) and a later
    // migration validates them outside its transaction; on this database
    // they were validated before, so validate them again here (a legacy
    // row the migrations left non-canonical and unflagged fails the seed)
    ...before
      .filter((c) => c.endsWith(' true'))
      .map((c) => c.slice(0, -' true'.length).split('.'))
      .map(([table, constraint]) => `ALTER TABLE ${table} VALIDATE CONSTRAINT ${constraint};`),
    'COMMIT;',
  ].join('\n');
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const out = execFileSync(
        'docker',
        [
          'compose', '-p', E2E_PROJECT, 'exec', '-T', 'postgres',
          'psql', '-U', 'lootex', '-d', 'dex-mainnet', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
        ],
        { input: script, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const after = checkConstraints();
      const missing = before.filter((c) => !after.includes(c));
      if (missing.length > 0) {
        throw new Error(`constraints not restored by the migrations: ${missing.join(', ')}`);
      }
      return `${out}\n${repairSignedItemOrder()}`;
    } catch (error) {
      lastError = error;
      // a deadlock with a poller / the API on the table locks: the
      // transaction was rolled back as a whole, run it again
      if (!/deadlock detected/.test(String((error as { stderr?: string }).stderr ?? error))) break;
    }
  }
  const stderr = (lastError as { stderr?: string }).stderr;
  throw new Error(`seedLegacy failed: ${stderr ?? lastError}`);
};

/**
 * Review 6, X7: the start-up signed item order repair of the server, run in
 * the API container on every order that has an item without `item_index`
 * and is not in its log yet (on this stack: the rows a seed just wrote).
 * `invalidateUnrecoverable: false`: writes item_index and the log only.
 * Returns the repair's report (JSON).
 */
export const repairSignedItemOrder = (): string => {
  const ids = psqlScript(
    `SELECT DISTINCT a.seaport_order_id FROM seaport_order_asset a
      WHERE a.item_index IS NULL
        AND NOT EXISTS (SELECT 1 FROM order_signed_item_repair r WHERE r.order_id = a.seaport_order_id);`,
  )
    .split('\n')
    .filter(Boolean);
  if (ids.length === 0) return 'signed item order repair: nothing to do';
  const script = `
    const { Sequelize } = require('sequelize');
    const { SignedOrderRepair } = require('./dist/core/order-shape/signed-order-repair.js');
    (async () => {
      const e = process.env;
      const sequelize = new Sequelize(e.POSTGRES_DATABASE, e.POSTGRES_USERNAME, e.POSTGRES_PASSWORD, {
        host: e.POSTGRES_HOST, port: Number(e.POSTGRES_PORT), dialect: 'postgres', logging: false,
        dialectOptions: { options: '-c standard_conforming_strings=on' },
      });
      const report = await new SignedOrderRepair({ sequelize, invalidate: async () => [] })
        .repair({ maxShare: 0, orderIds: JSON.parse(e.REPAIR_IDS), invalidateUnrecoverable: false });
      console.log('signed item order repair: ' + JSON.stringify(report));
      await sequelize.close();
    })().catch((error) => { console.error(error); process.exit(1); });`;
  return execFileSync(
    'docker',
    [
      'compose', '-p', E2E_PROJECT, 'exec', '-T', '-e', `REPAIR_IDS=${JSON.stringify(ids)}`,
      'backend-api', 'node', '-e', script,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
};

/** A wallet nobody used on this fork (counter 0), funded with ETH. */
export const freshWallet = async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  await testClient.setBalance({ address: account.address, value: parseEther('10') });
  return createWalletClient({ account, chain: activeChain, transport: http(rpcUrl) });
};

/** EIP-55 spelling of an address (what the HEAD-era DTO stored). */
export { getAddress as checksummed } from 'viem';

/** A SQL string literal of a value the scenario built itself (hex, digits, uuid). */
export const lit = (value: string) => {
  if (!/^[0-9a-zA-Z.+\-_ ]*$/.test(value)) throw new Error(`unexpected literal ${value}`);
  return `'${value}'`;
};

/** Highest migration_quarantine id so far (the seed's records are those above it). */
export const lastQuarantineId = () =>
  Number(psqlScript('SELECT coalesce(max(id), 0) FROM migration_quarantine;').trim());

/** Last block each poller has recorded as done. */
export const pollerProgress = () => {
  const [seaport] = psqlScript(
    'SELECT max(last_polled_block) FROM poller_progress;',
  ).trim().split('\n');
  const [nft] = psqlScript(
    "SELECT max(last_polled_block) FROM poller_progress_project WHERE project_name LIKE 'NFT\\_Transfer\\_%';",
  ).trim().split('\n');
  return { seaport: Number(seaport), nft: Number(nft) };
};
