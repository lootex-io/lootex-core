-- Legacy rows for scripts/upgrade-test.sh, written against the schema of git
-- HEAD's migrations (202512180083 and before). Each row is something the
-- HEAD-era code could store (or an operator could have created) that a later
-- migration has to normalise or quarantine without aborting. The expected
-- report is scripts/upgrade-test/expected-quarantine.txt (keep both in step).
--
-- Not seedable on HEAD (documented in the notes): a negative creator fee (the
-- HEAD CHECK already refused it).
\set ON_ERROR_STOP on
BEGIN;

-- ids are fixed so that the expected report can name them
\set soneium '''aa1c5300-9664-11ef-acb9-01124c8a3894'''

-- accounts and wallets: two ETH wallets equal once lowercased, a mixed-case
-- one, a Solana one (base58, case-sensitive: must stay untouched)
INSERT INTO user_accounts (id, username) VALUES
  ('00000000-0000-4000-8000-0000000000a1', 'legacy-a'),
  ('00000000-0000-4000-8000-0000000000a2', 'legacy-b'),
  ('00000000-0000-4000-8000-0000000000a3', 'legacy-c');
INSERT INTO user_wallets (id, account_id, transport, provider, chain_family, address, created_at) VALUES
  ('00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000a1', 'Injected', 'METAMASK_INJECTED', 'ETH',
   '0xAbCdEf0123456789abcdef0123456789ABCDEF01', now() - interval '2 days'),
  ('00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000a2', 'Injected', 'METAMASK_INJECTED', 'ETH',
   '0xabcdef0123456789abcdef0123456789abcdef01', now() - interval '1 day'),
  ('00000000-0000-4000-8000-0000000000b3', '00000000-0000-4000-8000-0000000000a3', 'Injected', 'METAMASK_INJECTED', 'ETH',
   '0x00000000000000000000000000000000000000Aa', now()),
  ('00000000-0000-4000-8000-0000000000b4', '00000000-0000-4000-8000-0000000000a3', 'Injected', 'PHANTOM_INJECTED', 'SOL',
   'So1anaBase58AddressKeepsItsCase', now()),
  -- review 5, V11: a row of another chain family whose text IS the lowercase
  -- form of an (older) ETH row's address: lowercasing the ETH row would hit
  -- the unique key (the first 202612080043 aborted here)
  ('00000000-0000-4000-8000-0000000000b5', '00000000-0000-4000-8000-0000000000a3', 'Injected', 'PHANTOM_INJECTED', 'SOL',
   '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', now()),
  ('00000000-0000-4000-8000-0000000000b6', '00000000-0000-4000-8000-0000000000a2', 'Injected', 'METAMASK_INJECTED', 'ETH',
   '0xBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbb', now() - interval '3 days');

-- contracts: two equal once lowercased (the lowercase one is kept), one junk
INSERT INTO contract (id, address, blockchain_id, chain_id, created_at) VALUES
  ('00000000-0000-4000-8000-0000000000c1', convert_to('0xFc8E7bDa94874F6BaA591dD70aF0Fda1fCa201AB', 'UTF8'), :soneium, 1868, now() - interval '2 days'),
  ('00000000-0000-4000-8000-0000000000c2', convert_to('0xfc8e7bda94874f6baa591dd70af0fda1fca201ab', 'UTF8'), :soneium, 1868, now() - interval '1 day'),
  ('00000000-0000-4000-8000-0000000000c3', convert_to('0x0721000000000000000000000000000000000721', 'UTF8'), :soneium, 1868, now()),
  ('00000000-0000-4000-8000-0000000000c4', convert_to('not-an-address', 'UTF8'), :soneium, 1868, now());

-- currency: a checksummed duplicate of a seeded (lowercase) currency
INSERT INTO currency (id, address, name, symbol, decimals, is_native, is_wrapped, blockchain_id)
SELECT '00000000-0000-4000-8000-0000000000d1', convert_to('0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', 'UTF8'),
       name, symbol, decimals, is_native, is_wrapped, blockchain_id
  FROM currency WHERE address = convert_to('0x82af49447d8a07e3bd95bd0d56f35241523fbab1', 'UTF8')
 LIMIT 1;

-- collections: creator fees with 3+ decimals / out of range, a zero-address
-- recipient, two rows equal once lowercased, the old default owner 'eth'
INSERT INTO collections (id, contract_address, name, slug, chain_id, creator_fee, is_creator_fee, creator_fee_address, owner_address, created_at) VALUES
  ('00000000-0000-4000-8000-0000000000e1', '0x0721000000000000000000000000000000000721', 'fee 2.555', 'legacy-fee-2555', 1868, 2.555, true,
   '0x2222222222222222222222222222222222222222', 'eth', now()),
  ('00000000-0000-4000-8000-0000000000e2', '0x3333333333333333333333333333333333333333', 'fee 50', 'legacy-fee-50', 1868, 50, true,
   '0x2222222222222222222222222222222222222222', NULL, now()),
  ('00000000-0000-4000-8000-0000000000e3', '0x4444444444444444444444444444444444444444', 'zero recipient', 'legacy-zero-recipient', 1868, 1.5, true,
   '0x0000000000000000000000000000000000000000', NULL, now()),
  ('00000000-0000-4000-8000-0000000000e4', '0xFC8E7BDA94874F6BAA591DD70AF0FDA1FCA201AB', 'dup upper', 'legacy-dup-upper', 1868, 0, false,
   NULL, NULL, now() - interval '2 days'),
  ('00000000-0000-4000-8000-0000000000e5', '0xfc8e7bda94874f6baa591dd70af0fda1fca201ab', 'dup lower', 'legacy-dup-lower', 1868, 0, false,
   NULL, NULL, now() - interval '1 day'),
  ('00000000-0000-4000-8000-0000000000e6', '0x6666666666666666666666666666666666666666', 'fee 10.004', 'legacy-fee-10004', 1868, 10.004, true,
   '0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa', NULL, now()),
  ('00000000-0000-4000-8000-0000000000e7', '0x7777777777777777777777777777777777777777', 'fee 1e-7', 'legacy-fee-tiny', 1868, 0.0000001, true,
   '0x2222222222222222222222222222222222222222', NULL, now());

-- an asset (of the kept contract c3) and its ownership cache: one owner in
-- two spellings (the more recently updated row stays), one junk owner
INSERT INTO asset (id, token_id, contract_id) VALUES
  ('00000000-0000-4000-8000-0000000000f1', '1', '00000000-0000-4000-8000-0000000000c3');
INSERT INTO asset_as_eth_account (id, asset_id, quantity, owner_address, contract_id, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000000f2', '00000000-0000-4000-8000-0000000000f1', '1',
   '0xAbCdEf0123456789abcdef0123456789ABCDEF01', '00000000-0000-4000-8000-0000000000c3', now() - interval '1 day'),
  ('00000000-0000-4000-8000-0000000000f3', '00000000-0000-4000-8000-0000000000f1', '1',
   '0xabcdef0123456789abcdef0123456789abcdef01', '00000000-0000-4000-8000-0000000000c3', now()),
  ('00000000-0000-4000-8000-0000000000f4', '00000000-0000-4000-8000-0000000000f1', '1',
   'nobody', '00000000-0000-4000-8000-0000000000c3', now());

-- trading statistics: a mixed-case contract and a junk one
INSERT INTO collection_trading_data (id, contract_address, chain_id, trading_volume, trading_count, floor_price, time) VALUES
  ('00000000-0000-4000-8000-000000000101', '0x0721000000000000000000000000000000000ABC', 1868, 1, 1, 1, now()),
  ('00000000-0000-4000-8000-000000000102', 'junk', 1868, 1, 1, 1, now());

-- a trading_record_log created by hand before its migration, with a duplicate
-- hour (202512180084 must not stop on its unique index)
CREATE TABLE trading_record_log
(
  id         uuid                                   NOT NULL PRIMARY KEY,
  time       timestamp with time zone               NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);
INSERT INTO trading_record_log (id, time, created_at) VALUES
  ('00000000-0000-4000-8000-000000000201', '2026-01-01T00:00:00Z', now() - interval '1 hour'),
  ('00000000-0000-4000-8000-000000000202', '2026-01-01T00:00:00Z', now());

-- orders (HEAD schema: no status column; flags only). Times: `past` ended a
-- day ago (the expiry job must expire it), `future` ends in a day.
CREATE TEMP TABLE o (n int, salt bytea, counter text, offerer text, fillable boolean, cancelled boolean, past boolean);
INSERT INTO o VALUES
  (1,  convert_to('007', 'UTF8'), '0', '0xAbCdEf0123456789abcdef0123456789ABCDEF01', true, false, false),
  (2,  convert_to('0x000000' || repeat('ab', 32), 'UTF8'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, false),
  (3,  convert_to('0x' || repeat('f', 65), 'UTF8'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, true),
  (4,  convert_to('1', 'UTF8'), '-0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, false),
  (5,  convert_to('2', 'UTF8'), '-1', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, true),
  (6,  convert_to('3', 'UTF8'), '1.5', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, false),
  (7,  decode('00', 'hex'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, true),
  (8,  convert_to('+5', 'UTF8'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, false),
  (9,  convert_to('9', 'UTF8'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', false, true, false),
  (10, convert_to('10', 'UTF8'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, true),
  (11, convert_to('11', 'UTF8'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, false),
  (12, convert_to('12', 'UTF8'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, false),
  -- review 5, V11: hex salts shorter than a 32-byte word (the shape check
  -- refuses them; 202612080051 pads them), one only after 202612080042
  -- dropped its leading zeros (14: 0xfe, not 13's 0xff: two orders with
  -- the same parameters would have the same order hash -- review 6, X7)
  (13, convert_to('0x00ff', 'UTF8'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, false),
  (14, convert_to(' 0X' || repeat('0', 68) || 'fe', 'UTF8'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, false),
  -- review 5, V10: quarantined only for a junk exchange_address (set below):
  -- the start-up sweep must not un-hide it
  (15, convert_to('15', 'UTF8'), '0', '0xabcdef0123456789abcdef0123456789abcdef01', true, false, false);

INSERT INTO seaport_order (id, offerer, signature, hash, category, order_type, start_time, end_time,
                           is_fillable, is_cancelled, is_expired, is_validated, total_original_consideration_items,
                           zone, zone_hash, counter, conduit_key, salt, price, exchange_address, chain_id, per_price, offer_type)
SELECT ('00000000-0000-4000-8000-0000000003' || lpad(n::text, 2, '0'))::uuid,
       convert_to(offerer, 'UTF8'), convert_to('0x' || repeat('11', 65), 'UTF8'),
       convert_to('0x' || lpad(to_hex(n), 64, '0'), 'UTF8'), 'listing', 1, -- PARTIAL_OPEN
       extract(epoch FROM now())::int - 172800,
       CASE WHEN past THEN extract(epoch FROM now())::int - 86400 ELSE extract(epoch FROM now())::int + 86400 END,
       fillable, cancelled, false, false, 1,
       convert_to('0x0000000000000000000000000000000000000000', 'UTF8'), convert_to('0x' || repeat('0', 64), 'UTF8'),
       counter, convert_to('0x' || repeat('0', 64), 'UTF8'), salt, 0.01,
       convert_to('0xA313D4F11E69A320A68167E7AAFACEA8F3413593', 'UTF8'), 1868, 0.01, 'Normal'
  FROM o;

UPDATE seaport_order SET exchange_address = convert_to('junk-exchange', 'UTF8')
 WHERE id = '00000000-0000-4000-8000-000000000315';

-- items (no item_index: HEAD had none). The NFT token is stored checksummed as
-- the HEAD DTO did; order 12's consideration recipient is junk.
INSERT INTO seaport_order_asset (id, seaport_order_id, side, item_type, asset_id, token, identifier_or_criteria,
                                 start_amount, end_amount, recipient, available_amount, is_fillable)
SELECT ('00000000-0000-4000-8000-0000000004' || lpad(n::text, 2, '0'))::uuid,
       ('00000000-0000-4000-8000-0000000003' || lpad(n::text, 2, '0'))::uuid, 0, 2,
       '00000000-0000-4000-8000-0000000000f1'::uuid,
       convert_to('0xFc8E7bDa94874F6BaA591dD70aF0Fda1fCa201AB', 'UTF8'), convert_to('1', 'UTF8'),
       convert_to('1', 'UTF8'), convert_to('1', 'UTF8'), NULL, convert_to('1', 'UTF8'), true
  FROM o
UNION ALL
SELECT ('00000000-0000-4000-8000-0000000005' || lpad(n::text, 2, '0'))::uuid,
       ('00000000-0000-4000-8000-0000000003' || lpad(n::text, 2, '0'))::uuid, 1, 0, NULL,
       convert_to('0x0000000000000000000000000000000000000000', 'UTF8'), convert_to('0', 'UTF8'),
       convert_to('10000000000000000', 'UTF8'), convert_to('10000000000000000', 'UTF8'),
       convert_to(CASE WHEN n = 12 THEN 'garbage' ELSE offerer END, 'UTF8'),
       convert_to('10000000000000000', 'UTF8'), true
  FROM o;

-- review 6, X7: listings of the public anvil test key #0 (signed for real by
-- scripts/upgrade-test/sign-legacy-orders.cjs after this seed) whose two fee
-- items have the SAME amount and recipients in mixed case: '0xBb..' sorts
-- before '0xaa..' as the strings the client signed, after 202612080043's
-- lowercasing '0xaa..' sorts first -- HEAD's guess of the item order flipped
-- them and the reconstructed hash no longer matched. Items are written in
-- neither order. 316: genuine hash (the start-up repair must recover the
-- signed order); 317: the same with a placeholder hash no item order matches
-- (the repair must report and invalidate it).
INSERT INTO seaport_order (id, offerer, signature, hash, category, order_type, start_time, end_time,
                           is_fillable, is_cancelled, is_expired, is_validated, total_original_consideration_items,
                           zone, zone_hash, counter, conduit_key, salt, price, exchange_address, chain_id, per_price, offer_type)
SELECT id::uuid, convert_to('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', 'UTF8'), convert_to('0x' || repeat('11', 65), 'UTF8'),
       convert_to('0x' || lpad(to_hex(n), 64, '0'), 'UTF8'), 'listing', 1,
       extract(epoch FROM now())::int - 172800, extract(epoch FROM now())::int + 86400,
       true, false, false, false, 3,
       convert_to('0x0000000000000000000000000000000000000000', 'UTF8'), convert_to('0x' || repeat('0', 64), 'UTF8'),
       '0', convert_to('0x' || repeat('0', 64), 'UTF8'), convert_to('0x' || repeat('0', 48) || salt, 'UTF8'), 0.01,
       convert_to('0xA313D4F11E69A320A68167E7AAFACEA8F3413593', 'UTF8'), 1868, 0.01, 'Normal'
  FROM (VALUES ('00000000-0000-4000-8000-000000000316', 316, '7e57a11ce0000316'),
               ('00000000-0000-4000-8000-000000000317', 317, '7e57a11ce0000317')) v(id, n, salt);
INSERT INTO seaport_order_asset (id, seaport_order_id, side, item_type, asset_id, token, identifier_or_criteria,
                                 start_amount, end_amount, recipient, available_amount, is_fillable)
SELECT id::uuid, ('00000000-0000-4000-8000-000000000' || o)::uuid, side, item_type,
       CASE WHEN side = 0 THEN '00000000-0000-4000-8000-0000000000f1'::uuid END,
       convert_to(token, 'UTF8'), convert_to(idc, 'UTF8'), convert_to(amount, 'UTF8'), convert_to(amount, 'UTF8'),
       convert_to(recipient, 'UTF8'), convert_to(amount, 'UTF8'), true
  FROM (VALUES
    -- per order: the fee to 0xaa.. first, then the fee to 0xBb.., then the maker, then the NFT
    ('00000000-0000-4000-8000-0000000007a1', '316', 1, 0, '0x0000000000000000000000000000000000000000', '0', '250000000000000', '0xaa00000000000000000000000000000000000000'),
    ('00000000-0000-4000-8000-0000000007a2', '316', 1, 0, '0x0000000000000000000000000000000000000000', '0', '250000000000000', '0xBb00000000000000000000000000000000000001'),
    ('00000000-0000-4000-8000-0000000007a3', '316', 1, 0, '0x0000000000000000000000000000000000000000', '0', '9500000000000000', '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'),
    ('00000000-0000-4000-8000-0000000007a4', '316', 0, 2, '0xFc8E7bDa94874F6BaA591dD70aF0Fda1fCa201AB', '1', '1', NULL),
    ('00000000-0000-4000-8000-0000000007b1', '317', 1, 0, '0x0000000000000000000000000000000000000000', '0', '250000000000000', '0xaa00000000000000000000000000000000000000'),
    ('00000000-0000-4000-8000-0000000007b2', '317', 1, 0, '0x0000000000000000000000000000000000000000', '0', '250000000000000', '0xBb00000000000000000000000000000000000001'),
    ('00000000-0000-4000-8000-0000000007b3', '317', 1, 0, '0x0000000000000000000000000000000000000000', '0', '9500000000000000', '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'),
    ('00000000-0000-4000-8000-0000000007b4', '317', 0, 2, '0xFc8E7bDa94874F6BaA591dD70aF0Fda1fCa201AB', '1', '1', NULL)
  ) v(id, o, side, item_type, token, idc, amount, recipient);

-- review 6, X21: an asset of the contract 202612080043 quarantines as a
-- duplicate (c2): still attached to it by id (view legacy_quarantine_children)
INSERT INTO asset (id, token_id, contract_id) VALUES
  ('00000000-0000-4000-8000-0000000000f5', '2', '00000000-0000-4000-8000-0000000000c2');

-- order 9: cancelled, but a sale filled it (202612070003 makes it filled)
INSERT INTO seaport_order_history (id, contract_address, token_id, amount, chain_id, category, start_time,
                                   price, currency_symbol, from_address, to_address, hash, tx_hash, order_status, exchange_address)
VALUES
  ('00000000-0000-4000-8000-000000000601', convert_to('0xFc8E7bDa94874F6BaA591dD70aF0Fda1fCa201AB', 'UTF8'), '1', '1', 1868,
   'sale', now() - interval '1 day', 0.01, 'ETH',
   convert_to('0xAbCdEf0123456789abcdef0123456789ABCDEF01', 'UTF8'), convert_to('0x5555555555555555555555555555555555555555', 'UTF8'),
   convert_to('0x' || lpad(to_hex(9), 64, '0'), 'UTF8'), convert_to('0x' || repeat('99', 32), 'UTF8'), 'Fulfilled',
   convert_to('0xa313d4f11e69a320a68167e7aafacea8f3413593', 'UTF8')),
  ('00000000-0000-4000-8000-000000000602', convert_to('0xfc8e7bda94874f6baa591dd70af0fda1fca201ab', 'UTF8'), '1', '1', 1868,
   'list', now() - interval '1 day', 0.01, 'ETH',
   convert_to('unknown', 'UTF8'), NULL, NULL, NULL, 'Init', NULL);

-- review 7 (own-C2 of review 6): stored best-order pointers to orders that
-- do not exist; 202612080095 clears them (pointer and its stored figures),
-- one migration_quarantine row each, and adds the foreign keys. The best
-- offer pointer of the same row names a stored order (301) and stays.
INSERT INTO asset_extra (id, asset_id, best_listing_order_id, best_listing_per_price, best_listing_symbol,
                         best_offer_order_id, best_offer_per_price, best_offer_symbol) VALUES
  ('00000000-0000-4000-8000-0000000009a1', '00000000-0000-4000-8000-0000000000f1',
   '00000000-0000-4000-8000-00000000dea1', 0.01, 'ETH',
   '00000000-0000-4000-8000-000000000301', 0.02, 'WETH');
UPDATE collections SET best_collection_offer_order_id = '00000000-0000-4000-8000-00000000dea2'
 WHERE id = '00000000-0000-4000-8000-0000000000e2';

-- review 9 S2 ---------------------------------------------------------------
-- legacy-b (a2) holds b2, which 202612080043 quarantines as a duplicate of
-- legacy-a's (a1) b1 (the same address by case; the legacy listings 301-315
-- are offered by that address, several still open after the boot), and b6
-- (also quarantined). Give a2 one ordinary
-- wallet too, so that a session of a2 exists after the upgrade: through it a2
-- must not disable a1's orders, and a pre-migration session naming b2 must be
-- refused (scripts/upgrade-test.sh, block "review 9 S2"). Canonical and
-- unique: no migration_quarantine row.
INSERT INTO user_wallets (id, account_id, transport, provider, chain_family, address, created_at) VALUES
  ('00000000-0000-4000-8000-0000000000b7', '00000000-0000-4000-8000-0000000000a2', 'Injected', 'METAMASK_INJECTED', 'ETH',
   '0x7777777777777777777777777777777777777777', now());
-- end review 9 S2 -----------------------------------------------------------

-- review 9 S3 ---------------------------------------------------------------
-- an ERC-721 token with TWO owner rows (the range sync / transfer poller
-- write race): 202612090010 keeps the most recently updated (fb3, owner
-- 0x2222..), deletes the older ghost (fb2) and reports it ('removed').
-- The ERC-721 token of contract c3 (no schema_name recorded) is not touched.
INSERT INTO contract (id, address, blockchain_id, chain_id, schema_name, created_at) VALUES
  ('00000000-0000-4000-8000-0000000000c5', convert_to('0x0000000000000000000000000000000000000722', 'UTF8'), :soneium, 1868, 'ERC721', now());
INSERT INTO asset (id, token_id, contract_id) VALUES
  ('00000000-0000-4000-8000-0000000000fb', '7', '00000000-0000-4000-8000-0000000000c5');
INSERT INTO asset_as_eth_account (id, asset_id, quantity, owner_address, contract_id, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-000000000fb2', '00000000-0000-4000-8000-0000000000fb', '1',
   '0x1111111111111111111111111111111111111111', '00000000-0000-4000-8000-0000000000c5', now() - interval '2 days', now() - interval '2 days'),
  ('00000000-0000-4000-8000-000000000fb3', '00000000-0000-4000-8000-0000000000fb', '1',
   '0x2222222222222222222222222222222222222222', '00000000-0000-4000-8000-0000000000c5', now() - interval '2 days', now() - interval '1 hour');
-- end review 9 S3 -----------------------------------------------------------

COMMIT;
