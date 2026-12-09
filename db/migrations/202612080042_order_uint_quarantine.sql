-- +goose Up
-- +goose StatementBegin

-- Review 4, U8. 202612080020 added the salt CHECK NOT VALID (and, since this
-- review, the counter CHECK as well): an order stored before with a salt such
-- as "007" or 0x + 70 hex digits could then not be UPDATEd at all -- its
-- expiry failed the CHECK, and with it the whole expiry batch, at every run,
-- so no order expired any more. Here every stored counter / salt is made
-- canonical where the number is the same, quarantined where it is not, and the
-- two constraints are VALIDATED.
--
--   counter "-0", "+7", "007", " 1"   -> "0", "7", "7", "1"          ('normalised')
--   salt    "007", "-0"               -> "7", "0"                     ('normalised')
--   salt    " 0X00ab"                 -> "0x00ab"                     ('normalised')
--   salt    0x + more than 64 digits  -> leading zeros dropped when the
--                                        number fits in 256 bits      ('normalised')
--   anything else (negative, a fraction, not a number, >= 2^256, not text):
--   Seaport can not have signed such an order, so it can never be filled.
--   The row is kept as it was, flagged legacy_quarantined (which exempts it
--   from the two CHECKs, so its status can still change: expiry, cancel) and
--   marked shape_failing (no reader offers it; the order-shape sweep refuses
--   it again at every start, because its counter / salt fail the T8 rule).
--   Its status is NOT changed here: invalidating it is transition T13, which
--   the product owner has not enabled (ORDER_SHAPE_SWEEP=dry-run) -- see
--   verification/statechart-order.md.                            ('quarantined')
--
-- Each change is recorded in migration_quarantine and printed as a NOTICE.
-- The order hash covers the number, not its text: a normalised order is the
-- same order.
SET LOCAL lootex.migration = 'on';

ALTER TABLE seaport_order
  ADD COLUMN IF NOT EXISTS legacy_quarantined boolean NOT NULL DEFAULT false;

-- the NOT VALID checks of 202612080020 would refuse the UPDATEs below on the
-- very rows they repair / flag; re-created (validated) at the end
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_counter_canonical;
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_salt_uint256;

DROP TRIGGER IF EXISTS seaport_order_legacy_quarantine_guard ON seaport_order;
CREATE TRIGGER seaport_order_legacy_quarantine_guard
  BEFORE INSERT OR UPDATE OF legacy_quarantined ON seaport_order
  FOR EACH ROW EXECUTE FUNCTION lootex_legacy_quarantine_guard();

-- the canonical text of a uint256 written in decimal ("007", "-0", "+1", " 2"),
-- NULL when the text is no such number
CREATE FUNCTION pg_temp.canonical_decimal_uint256(value text) RETURNS text
  LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN btrim(value) ~ '^[+-]?[0-9]{1,200}$' THEN
           CASE WHEN CAST(btrim(value) AS numeric) >= 0
                 AND CAST(btrim(value) AS numeric) <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
                THEN CAST(CAST(btrim(value) AS numeric) AS text) END
         END $$;

-- does a counter / salt pass the constraints below? (CASE: Postgres does not
-- short-circuit AND / OR, a cast of a non-number must never be reached)
CREATE FUNCTION pg_temp.counter_ok(value text) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN value ~ '^(0|[1-9][0-9]{0,77})$'
              THEN CAST(value AS numeric) <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
              ELSE false END $$;

CREATE FUNCTION pg_temp.salt_ok(value text) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN value ~ '^0x[0-9a-fA-F]{1,64}$' THEN true
              WHEN value ~ '^(0|[1-9][0-9]{0,77})$'
              THEN CAST(value AS numeric) <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
              ELSE false END $$;

-- the canonical text of a salt: decimal as above, or 0x + 1-64 hex digits
CREATE FUNCTION pg_temp.canonical_salt(value text) RETURNS text
  LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN btrim(value) ~ '^0[xX][0-9a-fA-F]+$' THEN
      CASE WHEN length(substr(btrim(value), 3)) <= 64
           THEN '0x' || substr(btrim(value), 3)
           WHEN length(ltrim(substr(btrim(value), 3), '0')) <= 64
           THEN '0x' || coalesce(nullif(ltrim(substr(btrim(value), 3), '0'), ''), '0')
      END
    ELSE pg_temp.canonical_decimal_uint256(value)
  END $$;

CREATE TEMP TABLE uint_fix ON COMMIT DROP AS
SELECT id,
       counter                                              AS old_counter,
       pg_temp.canonical_decimal_uint256(counter)           AS new_counter,
       lootex_bytea_text(salt)                              AS old_salt,
       pg_temp.canonical_salt(lootex_bytea_text(salt))      AS new_salt
  FROM seaport_order
 WHERE NOT legacy_quarantined
   AND (NOT pg_temp.counter_ok(counter) OR NOT pg_temp.salt_ok(lootex_bytea_text(salt)));

-- counter: same number, canonical text
WITH changed AS (
  UPDATE seaport_order o
     SET counter = f.new_counter, updated_at = now()
    FROM uint_fix f
   WHERE f.id = o.id AND f.new_counter IS NOT NULL AND f.new_counter <> f.old_counter
  RETURNING o.id, f.old_counter, f.new_counter
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080042', 'seaport_order', id::text, 'counter', 'normalised', old_counter, new_counter,
       'same number, canonical unsigned decimal (T8)'
  FROM changed;

-- salt: same number, canonical text
WITH changed AS (
  UPDATE seaport_order o
     SET salt = convert_to(f.new_salt, 'UTF8'), updated_at = now()
    FROM uint_fix f
   WHERE f.id = o.id AND f.new_salt IS NOT NULL AND f.new_salt <> f.old_salt
  RETURNING o.id, f.old_salt, f.new_salt
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080042', 'seaport_order', id::text, 'salt', 'normalised', old_salt, new_salt,
       'same number, canonical uint256 text (T8)'
  FROM changed;

-- the rest: quarantined, unchanged
WITH changed AS (
  UPDATE seaport_order o
     SET legacy_quarantined = true, shape_failing = true, updated_at = now()
    FROM uint_fix f
   WHERE f.id = o.id AND (f.new_counter IS NULL OR f.new_salt IS NULL)
  RETURNING o.id, o.status, f.old_counter, f.new_counter, f.old_salt, f.new_salt
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080042', 'seaport_order', id::text, 'counter', 'quarantined', old_counter, NULL,
       'counter is not a uint256 Seaport could have signed: row flagged legacy_quarantined + shape_failing, status '
         || status || ' unchanged'
  FROM changed WHERE new_counter IS NULL
UNION ALL
SELECT '202612080042', 'seaport_order', id::text, 'salt', 'quarantined', old_salt, NULL,
       'salt is not a uint256 Seaport could have signed: row flagged legacy_quarantined + shape_failing, status '
         || status || ' unchanged'
  FROM changed WHERE new_salt IS NULL;

ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_counter_canonical;
ALTER TABLE seaport_order
  ADD CONSTRAINT seaport_order_counter_canonical CHECK (
    legacy_quarantined OR
    CASE WHEN counter ~ '^(0|[1-9][0-9]{0,77})$'
         THEN CAST(counter AS numeric)
              <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
         ELSE false END
  );

-- lootex_bytea_text, not convert_from: a salt that is not valid UTF-8 (a NUL
-- byte) made convert_from raise inside the CHECK of 202612080020
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_salt_uint256;
ALTER TABLE seaport_order
  ADD CONSTRAINT seaport_order_salt_uint256 CHECK (
    legacy_quarantined OR
    CASE WHEN lootex_bytea_text(salt) ~ '^0x[0-9a-fA-F]{1,64}$' THEN true
         WHEN lootex_bytea_text(salt) ~ '^(0|[1-9][0-9]{0,77})$'
         THEN CAST(lootex_bytea_text(salt) AS numeric)
              <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
         ELSE false END
  );

SELECT lootex_report_quarantine('202612080042');

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

-- Normalised values stay (same numbers). The constraints go back to the form
-- of 202612080020 (NOT VALID), then the flag goes.
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_salt_uint256;
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_counter_canonical;
DROP TRIGGER IF EXISTS seaport_order_legacy_quarantine_guard ON seaport_order;
ALTER TABLE seaport_order DROP COLUMN IF EXISTS legacy_quarantined;
-- review 5, V11: this Down used to stop here, leaving no constraint at all
-- although the comment above promised 202612080020's; re-created as there
-- (Down only: a database that ran this file's Up is not affected)
ALTER TABLE seaport_order
  ADD CONSTRAINT seaport_order_counter_canonical CHECK (
    CASE WHEN counter ~ '^(0|[1-9][0-9]{0,77})$'
         THEN CAST(counter AS numeric)
              <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
         ELSE false END
  ) NOT VALID;
ALTER TABLE seaport_order
  ADD CONSTRAINT seaport_order_salt_uint256 CHECK (
    CASE WHEN convert_from(salt, 'UTF8') ~ '^0x[0-9a-fA-F]{1,64}$' THEN true
         WHEN convert_from(salt, 'UTF8') ~ '^(0|[1-9][0-9]{0,77})$'
         THEN CAST(convert_from(salt, 'UTF8') AS numeric)
              <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
         ELSE false END
  ) NOT VALID;

-- +goose StatementEnd
