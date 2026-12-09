-- +goose Up
-- +goose StatementBegin

-- Review 4, B4 / U13: one stored form for every EVM address column --
-- '0x' + 40 LOWERCASE hex digits -- enforced by a CHECK per column, so every
-- reader can compare with `= lower(:address)` and never misses a row stored
-- in another case (the order book stored NFT contracts checksummed through
-- the DTO's getAddress while collections stored them lowercase: statistics
-- and the best collection offer silently found nothing). The inventory
-- (table, column, type, CHECK, writers) is verification/sql-inventory.md,
-- section "Address columns".
--
-- Existing rows, never aborting:
--   * another case / surrounding blanks       -> lowercased            ('normalised')
--     (the same value: updated_at is NOT changed)
--   * two rows that become equal under a unique key once lowercased
--     (contract, currency, collections, user_wallets): the earliest-created
--     row keeps the address and is lowercased; the others are flagged
--     legacy_quarantined, which exempts them from the CHECK, and are never
--     merged: a lookup by the canonical address finds only the kept row
--     (a loser that held the canonical text takes the kept row's old
--     spelling)                                                       ('quarantined')
--   * asset_as_eth_account (an ownership cache) duplicates: the most
--     recently updated row stays, the others are deleted              ('removed')
--   * a value that is not an address at all: in a nullable column of a
--     collection -> NULL ('cleared'); in a cache / statistics row -> row
--     deleted ('removed'); in an order, order item or activity row -> row
--     flagged legacy_quarantined (orders also shape_failing, an item's order
--     with it)                                                       ('quarantined')
-- Every change is recorded in migration_quarantine and printed as a NOTICE.
-- user_wallets rows of another chain family (SOL, FLOW, APTOS: case-sensitive
-- encodings) are not touched and not checked (but an ETH row whose lowercase
-- form IS such a row's text is a duplicate of it and quarantined).
-- The old default owner_address 'eth' becomes NULL without a report row.
--
-- Locking (review 5, V11): this file is ONE transaction; its ALTER TABLEs take
-- ACCESS EXCLUSIVE locks on the 9 tables until it commits, and it rewrites
-- every row whose address is not lowercase (with HEAD-era data: every order
-- item and activity row). Run it with the API and pollers stopped (the
-- compose `migrate` service runs before them). The CHECKs are added NOT VALID
-- here and validated by 202612080052 outside this transaction.
--
-- Edited in review 5 (after it had been applied on this machine's dev / e2e
-- databases): earliest-created instead of canonical-first in duplicate
-- groups, the ETH / other-family collision, no updated_at bump on
-- normalisation, no report rows for 'eth', CHECKs NOT VALID. The version that
-- ran there is scripts/upgrade-test/applied-before-edit/; 202612080051
-- converges such a database (scripts/upgrade-test.sh, leg "edited migrations").
SET LOCAL lootex.migration = 'on';

ALTER TABLE contract              ADD COLUMN IF NOT EXISTS legacy_quarantined boolean NOT NULL DEFAULT false;
ALTER TABLE currency              ADD COLUMN IF NOT EXISTS legacy_quarantined boolean NOT NULL DEFAULT false;
ALTER TABLE collections           ADD COLUMN IF NOT EXISTS legacy_quarantined boolean NOT NULL DEFAULT false;
ALTER TABLE user_wallets          ADD COLUMN IF NOT EXISTS legacy_quarantined boolean NOT NULL DEFAULT false;
ALTER TABLE seaport_order_asset   ADD COLUMN IF NOT EXISTS legacy_quarantined boolean NOT NULL DEFAULT false;
ALTER TABLE seaport_order_history ADD COLUMN IF NOT EXISTS legacy_quarantined boolean NOT NULL DEFAULT false;
-- seaport_order.legacy_quarantined: 202612080042

DROP TRIGGER IF EXISTS contract_legacy_quarantine_guard ON contract;
CREATE TRIGGER contract_legacy_quarantine_guard BEFORE INSERT OR UPDATE OF legacy_quarantined ON contract
  FOR EACH ROW EXECUTE FUNCTION lootex_legacy_quarantine_guard();
DROP TRIGGER IF EXISTS currency_legacy_quarantine_guard ON currency;
CREATE TRIGGER currency_legacy_quarantine_guard BEFORE INSERT OR UPDATE OF legacy_quarantined ON currency
  FOR EACH ROW EXECUTE FUNCTION lootex_legacy_quarantine_guard();
DROP TRIGGER IF EXISTS collections_legacy_quarantine_guard ON collections;
CREATE TRIGGER collections_legacy_quarantine_guard BEFORE INSERT OR UPDATE OF legacy_quarantined ON collections
  FOR EACH ROW EXECUTE FUNCTION lootex_legacy_quarantine_guard();
DROP TRIGGER IF EXISTS user_wallets_legacy_quarantine_guard ON user_wallets;
CREATE TRIGGER user_wallets_legacy_quarantine_guard BEFORE INSERT OR UPDATE OF legacy_quarantined ON user_wallets
  FOR EACH ROW EXECUTE FUNCTION lootex_legacy_quarantine_guard();
DROP TRIGGER IF EXISTS seaport_order_asset_legacy_quarantine_guard ON seaport_order_asset;
CREATE TRIGGER seaport_order_asset_legacy_quarantine_guard BEFORE INSERT OR UPDATE OF legacy_quarantined ON seaport_order_asset
  FOR EACH ROW EXECUTE FUNCTION lootex_legacy_quarantine_guard();
DROP TRIGGER IF EXISTS seaport_order_history_legacy_quarantine_guard ON seaport_order_history;
CREATE TRIGGER seaport_order_history_legacy_quarantine_guard BEFORE INSERT OR UPDATE OF legacy_quarantined ON seaport_order_history
  FOR EACH ROW EXECUTE FUNCTION lootex_legacy_quarantine_guard();

-- the address text of column `col` of the row alias `alias` (NULL: unqualified)
CREATE FUNCTION pg_temp.addr(alias text, col text, is_bytea boolean) RETURNS text
  LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN alias IS NULL THEN
                CASE WHEN is_bytea THEN format('lootex_bytea_text(%I)', col) ELSE format('%I', col) END
              WHEN is_bytea THEN format('lootex_bytea_text(%I.%I)', alias, col)
              ELSE format('%I.%I', alias, col) END $$;

-- 1. duplicates under a unique key once lowercased.
--    keys: the other columns of the unique key; how: 'quarantined' | 'removed';
--    keep_order: which row of a group stays (first); cond: the rows this
--    column applies to. A row outside cond (user_wallets of another chain
--    family) is never changed, but when its text already IS the canonical
--    address it holds the key: it ranks first and every row inside cond with
--    that address is a loser (review 5, V11: lowercasing such a row aborted
--    the migration on the unique key).
--    'quarantined' (review 5, orchestrator default (b), NOT yet confirmed by
--    the product owner): the EARLIEST-CREATED row of a group keeps the
--    address and is lowercased; the others are flagged legacy_quarantined and
--    never merged. A loser can not keep the canonical text (the kept row
--    needs it): if it held it, it takes the kept row's old spelling of the
--    same address instead (old and new text in migration_quarantine).
CREATE FUNCTION pg_temp.dedupe(tbl text, col text, is_bytea boolean, keys text[], how text,
                               keep_order text, cond text) RETURNS void
  LANGUAGE plpgsql AS $$
DECLARE
  v text := pg_temp.addr('t', col, is_bytea);
  canon text := 'lootex_canonical_address(' || pg_temp.addr('t', col, is_bytea) || ')';
  part text := 'lootex_canonical_address(' || pg_temp.addr('t', col, is_bytea) || ')';
  set_text text := CASE WHEN is_bytea THEN 'convert_to($2, ''UTF8'')' ELSE '$2' END;
  k text;
  r record;
BEGIN
  FOREACH k IN ARRAY keys LOOP
    part := part || format(', t.%I', k);
  END LOOP;
  EXECUTE format($q$
    CREATE TEMP TABLE dup_rank ON COMMIT DROP AS
    SELECT t.id, (%5$s) AS in_scope, (%1$s)::text AS old_value, %6$s AS canonical, to_jsonb(t) AS row_json,
           row_number() OVER w AS rn, first_value(t.id) OVER w AS keeper_id,
           first_value((%1$s)::text) OVER w AS keeper_value
      FROM %4$I t
     WHERE %6$s IS NOT NULL AND ((%5$s) OR %1$s = %6$s)
    WINDOW w AS (PARTITION BY %2$s ORDER BY (NOT (%5$s)) DESC, %3$s
                 ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) $q$,
    v, part, keep_order, tbl, cond, canon);
  CREATE TEMP TABLE dup_losers ON COMMIT DROP AS
  SELECT id, old_value, canonical, row_json, keeper_id, keeper_value
    FROM dup_rank WHERE rn > 1 AND in_scope;
  IF how = 'quarantined' THEN
    EXECUTE format($q$
      UPDATE %1$I t SET legacy_quarantined = true, updated_at = now()
        FROM dup_losers d WHERE d.id = t.id $q$, tbl);
    -- a loser holding the canonical text hands it to the kept row: park the
    -- loser on a placeholder, lowercase the kept row, give the loser the kept
    -- row's old spelling (at most one loser per group can hold it)
    FOR r IN SELECT * FROM dup_losers WHERE old_value = canonical LOOP
      EXECUTE format('UPDATE %1$I SET %2$I = %3$s WHERE id = $1', tbl, col, set_text)
        USING r.id, 'lootex-dedupe-' || r.id::text;
      EXECUTE format('UPDATE %1$I SET %2$I = %3$s WHERE id = $1', tbl, col, set_text)
        USING r.keeper_id, r.canonical;
      INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
      VALUES ('202612080043', tbl, r.keeper_id::text, col, 'normalised', r.keeper_value, r.canonical,
              'same address, canonical lowercase form (B4); earliest-created row of its duplicate group');
      EXECUTE format('UPDATE %1$I SET %2$I = %3$s WHERE id = $1', tbl, col, set_text)
        USING r.id, r.keeper_value;
    END LOOP;
    INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
    SELECT '202612080043', tbl, id::text, col, 'quarantined', old_value,
           CASE WHEN old_value = canonical THEN keeper_value END,
           'same address as another row once lowercased (unique key ' || array_to_string(array_prepend(col, keys), ', ')
           || '): the earliest-created row ' || keeper_id::text || ' keeps the address; this row is flagged legacy_quarantined'
           || CASE WHEN old_value = canonical THEN ' and takes that row''s old spelling of the same address'
                   ELSE ' and keeps its text' END
      FROM dup_losers;
  ELSE
    EXECUTE format('DELETE FROM %1$I t USING dup_losers d WHERE d.id = t.id', tbl);
    INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
    SELECT '202612080043', tbl, id::text, col, 'removed', row_json::text, NULL,
           'same address as another row once lowercased (unique key ' || array_to_string(array_prepend(col, keys), ', ')
           || '): cache row deleted, the most recent one kept'
      FROM dup_losers;
  END IF;
  DROP TABLE dup_losers;
  DROP TABLE dup_rank;
END $$;

-- 2. lowercase what is an address in another spelling; deal with what is not
--    one (junk: 'quarantined' | 'cleared' | 'removed'); add the CHECK.
--    cond: the rows this column applies to (else always true)
CREATE FUNCTION pg_temp.canonicalise(tbl text, col text, is_bytea boolean, junk text, cond text)
  RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_t text := pg_temp.addr('t', col, is_bytea);
  v_o text := pg_temp.addr('o', col, is_bytea);
  v_plain text := pg_temp.addr(NULL, col, is_bytea);
  new_value text := CASE WHEN is_bytea THEN format('convert_to(lootex_canonical_address(%s), ''UTF8'')', v_o)
                         ELSE format('lootex_canonical_address(%s)', v_o) END;
  has_flag boolean;
  skip_flagged text := 'true';
  constraint_name text := tbl || '_' || col || '_canonical';
  check_expr text;
BEGIN
  SELECT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = current_schema() AND table_name = tbl
                    AND column_name = 'legacy_quarantined') INTO has_flag;
  IF has_flag THEN
    -- rows flagged by step 1 keep their text (the canonical one is taken)
    skip_flagged := format($q$NOT EXISTS (SELECT 1 FROM migration_quarantine q
      WHERE q.migration = '202612080043' AND q.table_name = %L AND q.row_id = o.id::text
        AND q.action = 'quarantined')$q$, tbl);
  END IF;

  EXECUTE format($q$
    WITH changed AS (
      UPDATE %1$I t SET %2$I = %3$s
        FROM %1$I o
       WHERE o.id = t.id AND (%4$s) AND (%5$s)
         AND lootex_canonical_address(%6$s) IS NOT NULL
         AND %6$s <> lootex_canonical_address(%6$s)
      RETURNING t.id, %6$s AS old_value, %7$s AS new_value)
    INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
    SELECT '202612080043', %8$L, id::text, %9$L, 'normalised', old_value, new_value,
           'same address, canonical lowercase form (B4)'
      FROM changed $q$,
    tbl, col, new_value, replace(cond, 't.', 'o.'), skip_flagged, v_o, v_t, tbl, col);

  -- junk: not NULL and not an address in any spelling
  EXECUTE format($q$
    CREATE TEMP TABLE junk_rows ON COMMIT DROP AS
    SELECT t.id, %1$s AS old_value, to_jsonb(t) AS row_json FROM %2$I t
     WHERE (%3$s) AND t.%4$I IS NOT NULL AND lootex_canonical_address(%1$s) IS NULL $q$,
    v_t, tbl, cond, col);
  IF junk = 'quarantined' THEN
    EXECUTE format('UPDATE %1$I t SET legacy_quarantined = true, updated_at = now() FROM junk_rows j WHERE j.id = t.id', tbl);
    IF tbl = 'seaport_order' THEN
      UPDATE seaport_order t SET shape_failing = true FROM junk_rows j WHERE j.id = t.id;
    END IF;
  ELSIF junk = 'cleared' THEN
    EXECUTE format('UPDATE %1$I t SET %2$I = NULL, updated_at = now() FROM junk_rows j WHERE j.id = t.id', tbl, col);
  ELSE
    EXECUTE format('DELETE FROM %1$I t USING junk_rows j WHERE j.id = t.id', tbl);
  END IF;
  INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
  SELECT '202612080043', tbl, id::text, col, junk,
         CASE WHEN junk = 'removed' THEN row_json::text ELSE old_value END, NULL,
         CASE junk WHEN 'quarantined' THEN 'not an address: row kept as it was, flagged legacy_quarantined'
                       || CASE WHEN tbl = 'seaport_order' THEN ' and shape_failing' ELSE '' END
                   WHEN 'cleared' THEN 'not an address: set to NULL'
                   ELSE 'not an address: derived row deleted' END
    FROM junk_rows;
  DROP TABLE junk_rows;

  check_expr := format('%I IS NULL OR lootex_is_canonical_address(%s)', col, v_plain);
  IF cond <> 'true' THEN
    check_expr := format('NOT (%s) OR %s', replace(cond, 't.', ''), check_expr);
  END IF;
  IF has_flag THEN
    check_expr := 'legacy_quarantined OR ' || check_expr;
  END IF;
  EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', tbl, constraint_name);
  -- NOT VALID: added without a scan under this transaction's lock; the
  -- existing rows are validated by 202612080052 (one short transaction per
  -- constraint, SHARE UPDATE EXCLUSIVE: reads and writes continue)
  EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%s) NOT VALID', tbl, constraint_name, check_expr);
END $$;

-- duplicates first (the kept row is lowercased by step 2)
SELECT pg_temp.dedupe('contract', 'address', true, ARRAY['blockchain_id'], 'quarantined',
  $o$t.created_at NULLS LAST, t.id$o$, 'true');
SELECT pg_temp.dedupe('currency', 'address', true, ARRAY['blockchain_id'], 'quarantined',
  $o$t.created_at NULLS LAST, t.id$o$, 'true');
SELECT pg_temp.dedupe('collections', 'contract_address', false, ARRAY['chain_id'], 'quarantined',
  $o$t.created_at NULLS LAST, t.id$o$, 'true');
SELECT pg_temp.dedupe('user_wallets', 'address', false, ARRAY[]::text[], 'quarantined',
  $o$t.created_at NULLS LAST, t.id$o$, $c$t.chain_family = 'ETH'$c$);
SELECT pg_temp.dedupe('asset_as_eth_account', 'owner_address', false, ARRAY['asset_id'], 'removed',
  $o$t.updated_at DESC NULLS LAST, t.created_at DESC NULLS LAST, t.id$o$, 'true');

-- collections.owner_address had the default 'eth' (not an address): such a
-- value says "no owner recorded", so it becomes NULL without one report row per
-- collection (review 5, V11: a default is not data a user wrote); one NOTICE
-- with the count
ALTER TABLE collections ALTER COLUMN owner_address DROP DEFAULT;
DO $$
DECLARE
  n integer;
BEGIN
  UPDATE collections SET owner_address = NULL WHERE owner_address = 'eth';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE NOTICE 'collections.owner_address: % row(s) held the old default ''eth'' (no owner recorded): set to NULL, not listed in migration_quarantine', n;
  END IF;
END $$;

SELECT pg_temp.canonicalise('contract', 'address', true, 'quarantined', 'true');
SELECT pg_temp.canonicalise('currency', 'address', true, 'quarantined', 'true');
SELECT pg_temp.canonicalise('collections', 'contract_address', false, 'quarantined', 'true');
SELECT pg_temp.canonicalise('collections', 'owner_address', false, 'cleared', 'true');
SELECT pg_temp.canonicalise('collections', 'official_address', false, 'cleared', 'true');
SELECT pg_temp.canonicalise('collections', 'creator_fee_address', false, 'cleared', 'true');
SELECT pg_temp.canonicalise('user_wallets', 'address', false, 'quarantined', $c$t.chain_family = 'ETH'$c$);
SELECT pg_temp.canonicalise('asset_as_eth_account', 'owner_address', false, 'removed', 'true');
SELECT pg_temp.canonicalise('collection_trading_data', 'contract_address', false, 'removed', 'true');
SELECT pg_temp.canonicalise('seaport_order', 'offerer', true, 'quarantined', 'true');
SELECT pg_temp.canonicalise('seaport_order', 'zone', true, 'quarantined', 'true');
SELECT pg_temp.canonicalise('seaport_order', 'exchange_address', true, 'quarantined', 'true');
SELECT pg_temp.canonicalise('seaport_order_asset', 'token', true, 'quarantined', 'true');
SELECT pg_temp.canonicalise('seaport_order_asset', 'recipient', true, 'quarantined', 'true');
SELECT pg_temp.canonicalise('seaport_order_history', 'contract_address', true, 'quarantined', 'true');
SELECT pg_temp.canonicalise('seaport_order_history', 'from_address', true, 'quarantined', 'true');
SELECT pg_temp.canonicalise('seaport_order_history', 'to_address', true, 'quarantined', 'true');
SELECT pg_temp.canonicalise('seaport_order_history', 'exchange_address', true, 'quarantined', 'true');

-- an order with a quarantined item is quarantined and hidden with it
WITH changed AS (
  UPDATE seaport_order o
     SET legacy_quarantined = true, shape_failing = true, updated_at = now()
   WHERE NOT o.legacy_quarantined
     AND EXISTS (SELECT 1 FROM seaport_order_asset a
                  WHERE a.seaport_order_id = o.id AND a.legacy_quarantined)
  RETURNING o.id, o.status
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080043', 'seaport_order', id::text, 'seaport_order_asset', 'quarantined', NULL, NULL,
       'an item of this order is quarantined (not an address): order flagged legacy_quarantined + shape_failing, status '
         || status || ' unchanged'
  FROM changed;

SELECT lootex_report_quarantine('202612080043');

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

-- Lowercased values stay lowercase (same addresses); the checks, flags and
-- triggers go (seaport_order.legacy_quarantined belongs to 202612080042).
--
-- Review 6, X21: the report rows of the quarantines this Down undoes go too.
-- A 'quarantined' row of 202612080043 (and of 202612080051, which re-flags
-- duplicate groups in the same columns) describes a flag that no longer
-- exists after this Down; left behind it misleads an operator and makes a
-- later Up skip the row (canonicalise() leaves rows with such a record
-- alone, and the Up records the quarantine a second time). Orders this file
-- flagged in 202612080042's column are unflagged (unless 202612080042
-- flagged them itself); shape_failing stays (the next start-up sweep decides
-- it again). 'normalised', 'cleared' and 'removed' rows stay: those changes
-- are not undone.
ALTER TABLE contract DROP CONSTRAINT IF EXISTS contract_address_canonical;
ALTER TABLE currency DROP CONSTRAINT IF EXISTS currency_address_canonical;
ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_contract_address_canonical;
ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_owner_address_canonical;
ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_official_address_canonical;
ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_creator_fee_address_canonical;
ALTER TABLE user_wallets DROP CONSTRAINT IF EXISTS user_wallets_address_canonical;
ALTER TABLE asset_as_eth_account DROP CONSTRAINT IF EXISTS asset_as_eth_account_owner_address_canonical;
ALTER TABLE collection_trading_data DROP CONSTRAINT IF EXISTS collection_trading_data_contract_address_canonical;
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_offerer_canonical;
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_zone_canonical;
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_exchange_address_canonical;
ALTER TABLE seaport_order_asset DROP CONSTRAINT IF EXISTS seaport_order_asset_token_canonical;
ALTER TABLE seaport_order_asset DROP CONSTRAINT IF EXISTS seaport_order_asset_recipient_canonical;
ALTER TABLE seaport_order_history DROP CONSTRAINT IF EXISTS seaport_order_history_contract_address_canonical;
ALTER TABLE seaport_order_history DROP CONSTRAINT IF EXISTS seaport_order_history_from_address_canonical;
ALTER TABLE seaport_order_history DROP CONSTRAINT IF EXISTS seaport_order_history_to_address_canonical;
ALTER TABLE seaport_order_history DROP CONSTRAINT IF EXISTS seaport_order_history_exchange_address_canonical;
-- (after the CHECKs are gone: an unflagged order may hold a junk address)
UPDATE seaport_order o SET legacy_quarantined = false
 WHERE o.legacy_quarantined
   AND EXISTS (SELECT 1 FROM migration_quarantine q
                WHERE q.migration = '202612080043' AND q.table_name = 'seaport_order'
                  AND q.row_id = o.id::text AND q.action = 'quarantined')
   AND NOT EXISTS (SELECT 1 FROM migration_quarantine q
                    WHERE q.migration = '202612080042' AND q.table_name = 'seaport_order'
                      AND q.row_id = o.id::text AND q.action = 'quarantined');
DELETE FROM migration_quarantine
 WHERE action = 'quarantined'
   AND (migration = '202612080043'
        OR (migration = '202612080051' AND column_name <> 'shape_failing'));

DROP TRIGGER IF EXISTS contract_legacy_quarantine_guard ON contract;
DROP TRIGGER IF EXISTS currency_legacy_quarantine_guard ON currency;
DROP TRIGGER IF EXISTS collections_legacy_quarantine_guard ON collections;
DROP TRIGGER IF EXISTS user_wallets_legacy_quarantine_guard ON user_wallets;
DROP TRIGGER IF EXISTS seaport_order_asset_legacy_quarantine_guard ON seaport_order_asset;
DROP TRIGGER IF EXISTS seaport_order_history_legacy_quarantine_guard ON seaport_order_history;
ALTER TABLE contract DROP COLUMN IF EXISTS legacy_quarantined;
ALTER TABLE currency DROP COLUMN IF EXISTS legacy_quarantined;
ALTER TABLE collections DROP COLUMN IF EXISTS legacy_quarantined;
ALTER TABLE user_wallets DROP COLUMN IF EXISTS legacy_quarantined;
ALTER TABLE seaport_order_asset DROP COLUMN IF EXISTS legacy_quarantined;
ALTER TABLE seaport_order_history DROP COLUMN IF EXISTS legacy_quarantined;
ALTER TABLE collections ALTER COLUMN owner_address SET DEFAULT 'eth';

-- +goose StatementEnd
