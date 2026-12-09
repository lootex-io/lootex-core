-- +goose Up
-- +goose StatementBegin

-- Review 5 (V10, V11, orchestrator default (b) -- NOT yet confirmed by the
-- product owner). Every change is recorded in migration_quarantine and
-- printed as a NOTICE.
SET LOCAL lootex.migration = 'on';

-- 1. V11: salts in a form the order-shape check refuses. 202612080020's CHECK
--    accepts a salt written as 0x + 1-64 hex digits, and 202612080042
--    "normalised" 0x + more than 64 digits by dropping leading zeros, which
--    can leave fewer than 64 -- but the shape check (core/order-shape, the T8
--    rule, run on every open order at start) accepts hex only as a full
--    32-byte word (0x + exactly 64 digits): such an order was hidden by the
--    sweep although it is valid. The same number written as 0x + 64 digits
--    (left-padded with zeros) is the same salt to Seaport (the order hash
--    covers the number), so it is rewritten in that form.     ('normalised')
WITH changed AS (
  UPDATE seaport_order o
     SET salt = convert_to('0x' || lpad(substr(lootex_bytea_text(o.salt), 3), 64, '0'), 'UTF8')
   WHERE NOT o.legacy_quarantined
     AND lootex_bytea_text(o.salt) ~ '^0x[0-9a-fA-F]{1,63}$'
  RETURNING o.id, o.salt
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080051', 'seaport_order', id::text, 'salt', 'normalised',
       '0x' || ltrim(substr(convert_from(salt, 'UTF8'), 3), '0'), convert_from(salt, 'UTF8'),
       'same number, written as a full 32-byte hex word (what the order-shape check accepts)'
  FROM changed;

-- 2. V10: a quarantined order stays hidden. The start-up sweep sets
--    shape_failing from the order-shape check alone; an order quarantined
--    only for a value the shape check does not look at (a junk
--    exchange_address) was un-hidden by it. While legacy_quarantined is set,
--    shape_failing is forced true (clearing the flag, after an operator fixed
--    the row, lets the next sweep decide again).
CREATE OR REPLACE FUNCTION lootex_quarantined_order_hidden() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.legacy_quarantined AND NOT NEW.shape_failing THEN
    NEW.shape_failing := true;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS seaport_order_quarantined_hidden ON seaport_order;
CREATE TRIGGER seaport_order_quarantined_hidden
  BEFORE INSERT OR UPDATE ON seaport_order
  FOR EACH ROW EXECUTE FUNCTION lootex_quarantined_order_hidden();
WITH changed AS (
  UPDATE seaport_order SET shape_failing = true
   WHERE legacy_quarantined AND NOT shape_failing
  RETURNING id, status
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080051', 'seaport_order', id::text, 'shape_failing', 'quarantined', 'false', 'true',
       'legacy_quarantined order was visible again (the sweep had cleared shape_failing); hidden, status ' || status || ' unchanged'
  FROM changed;

-- 3. Default (b): in a group of rows that are one address once lowercased,
--    the EARLIEST-CREATED row keeps the address. The first version of
--    202612080043 kept the row already in canonical form instead; a database
--    that ran that version (this machine's dev / e2e databases) is converged
--    here: when the earliest row of such a group is the flagged one, it takes
--    the canonical address and loses the flag, and the row that held the
--    address takes the earliest row's old spelling and the flag. A database
--    that ran the current 202612080043 has nothing to change here.
CREATE FUNCTION pg_temp.keep_earliest(tbl text, col text, is_bytea boolean, keys text[], cond text)
  RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v text := CASE WHEN is_bytea THEN format('lootex_bytea_text(t.%I)', col) ELSE format('t.%I', col) END;
  part text := 'lootex_canonical_address(' || v || ')';
  set_text text := CASE WHEN is_bytea THEN 'convert_to($2, ''UTF8'')' ELSE '$2' END;
  k text;
  r record;
BEGIN
  FOREACH k IN ARRAY keys LOOP
    part := part || format(', t.%I', k);
  END LOOP;
  -- per group: the earliest row (rows outside cond holding the canonical text
  -- first: they are never changed) and the row holding the canonical text
  EXECUTE format($q$
    CREATE TEMP TABLE swap ON COMMIT DROP AS
    SELECT e.id AS early_id, e.val::text AS early_value, h.id AS holder_id, h.val::text AS canonical
      FROM (SELECT DISTINCT ON (%2$s) t.id, %1$s AS val, ROW(%2$s) AS g, t.legacy_quarantined AS flagged, (%3$s) AS in_scope
              FROM %4$I t
             WHERE lootex_canonical_address(%1$s) IS NOT NULL AND ((%3$s) OR %1$s = lootex_canonical_address(%1$s))
             ORDER BY %2$s, (NOT (%3$s)) DESC, t.created_at NULLS LAST, t.id) e
      JOIN LATERAL (SELECT t.id, %1$s AS val FROM %4$I t
                     WHERE ROW(%2$s) = e.g AND %1$s = lootex_canonical_address(%1$s) AND NOT t.legacy_quarantined) h
        ON h.id <> e.id
     WHERE e.flagged AND e.in_scope
       AND EXISTS (SELECT 1 FROM migration_quarantine q
                    WHERE q.migration = '202612080043' AND q.table_name = %5$L AND q.row_id = e.id::text
                      AND q.action = 'quarantined') $q$,
    v, part, cond, tbl, tbl);
  FOR r IN SELECT * FROM swap LOOP
    EXECUTE format('UPDATE %1$I SET %2$I = %3$s, legacy_quarantined = true, updated_at = now() WHERE id = $1',
                   tbl, col, set_text) USING r.holder_id, 'lootex-dedupe-' || r.holder_id::text;
    EXECUTE format('UPDATE %1$I SET %2$I = %3$s, legacy_quarantined = false, updated_at = now() WHERE id = $1',
                   tbl, col, set_text) USING r.early_id, r.canonical;
    EXECUTE format('UPDATE %1$I SET %2$I = %3$s WHERE id = $1', tbl, col, set_text)
      USING r.holder_id, r.early_value;
    INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
    VALUES ('202612080051', tbl, r.early_id::text, col, 'normalised', r.early_value, r.canonical,
            'earliest-created row of its duplicate group: keeps the address and is no longer quarantined (it was quarantined by the first version of 202612080043)'),
           ('202612080051', tbl, r.holder_id::text, col, 'quarantined', r.canonical, r.early_value,
            'same address as the earlier row ' || r.early_id::text || ': flagged legacy_quarantined, takes that row''s old spelling of the same address');
  END LOOP;
  DROP TABLE swap;
END $$;

SELECT pg_temp.keep_earliest('contract', 'address', true, ARRAY['blockchain_id'], 'true');
SELECT pg_temp.keep_earliest('currency', 'address', true, ARRAY['blockchain_id'], 'true');
SELECT pg_temp.keep_earliest('collections', 'contract_address', false, ARRAY['chain_id'], 'true');
SELECT pg_temp.keep_earliest('user_wallets', 'address', false, ARRAY[]::text[], $c$t.chain_family = 'ETH'$c$);

SELECT lootex_report_quarantine('202612080051');

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

-- Normalised salts and the converged duplicate groups stay (same values).
DROP TRIGGER IF EXISTS seaport_order_quarantined_hidden ON seaport_order;
DROP FUNCTION IF EXISTS lootex_quarantined_order_hidden();

-- +goose StatementEnd
