-- +goose Up
-- +goose StatementBegin

-- Review 4 (U7, U8, U13/B4, U17): a migration never aborts on data a user
-- could have written. A row that a new constraint would refuse is either
-- normalised to the canonical form that means the same thing, or quarantined
-- (made harmless and kept out of the constraint by a flag) -- and in both
-- cases recorded here, one row per changed value, with a RAISE NOTICE in the
-- migration's output. Operators read this table after an upgrade:
--
--   SELECT migration, table_name, row_id, column_name, action, old_value,
--          new_value, reason
--     FROM migration_quarantine ORDER BY id;
--
-- action: 'normalised' (same meaning, canonical spelling), 'rounded' (value
-- changed, decided default), 'disabled' (a feature of the row switched off),
-- 'quarantined' (row kept as it was but flagged and hidden), 'cleared' (a
-- value that is not what the column holds, set to NULL), 'removed' (a
-- derived / cache row deleted; old_value holds the whole row as JSON).
-- Nothing reads this table at run time.
CREATE TABLE IF NOT EXISTS migration_quarantine
(
  id          bigserial PRIMARY KEY,
  migration   varchar(64)  NOT NULL,
  table_name  varchar(64)  NOT NULL,
  row_id      text         NOT NULL,
  column_name varchar(64)  NOT NULL,
  action      varchar(16)  NOT NULL,
  old_value   text,
  new_value   text,
  reason      text         NOT NULL,
  created_at  timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT migration_quarantine_action_check
    CHECK (action IN ('normalised', 'rounded', 'disabled', 'quarantined', 'cleared', 'removed'))
);

-- The text of a bytea column that stores text (addresses, salt, amounts),
-- without ever raising: encode(.., 'escape') writes printable ASCII as it is
-- and every other byte as an escape, so a value that is not plain ASCII never
-- matches the ASCII-only patterns the checks use (convert_from raises on a NUL
-- byte or an invalid UTF-8 sequence, which would turn an UPDATE of an
-- unrelated column into an error). IMMUTABLE: usable in CHECKs and indexes.
CREATE OR REPLACE FUNCTION lootex_bytea_text(value bytea) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT encode(value, 'escape') $$;

-- Canonical address text: '0x' + 40 lowercase hex digits.
CREATE OR REPLACE FUNCTION lootex_is_canonical_address(value text) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT value ~ '^0x[0-9a-f]{40}$' $$;

-- The canonical spelling of an address written in another case or with
-- surrounding blanks; NULL when the text is not an address at all.
CREATE OR REPLACE FUNCTION lootex_canonical_address(value text) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT CASE WHEN btrim(value) ~ '^0[xX][0-9a-fA-F]{40}$'
                    THEN '0x' || lower(substr(btrim(value), 3)) END $$;

-- `legacy_quarantined` columns (added by the migrations that follow): a row
-- whose value could not be made canonical stays as it was, is excluded from
-- the canonical-form CHECK by this flag, and is hidden by the readers that
-- matter (seaport_order: shape_failing as well). Only a migration may set the
-- flag (it runs `SET LOCAL lootex.migration = 'on'`); an application write
-- that tries is refused, so the flag can never be used to store a new
-- non-canonical row. Clearing it (after an operator fixed the row) is allowed
-- and puts the row back under the CHECK.
CREATE OR REPLACE FUNCTION lootex_legacy_quarantine_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.legacy_quarantined
     AND (TG_OP = 'INSERT' OR NOT OLD.legacy_quarantined)
     AND coalesce(current_setting('lootex.migration', true), '') <> 'on' THEN
    RAISE EXCEPTION '%.legacy_quarantined may only be set by a migration', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- One NOTICE per row a migration recorded (goose prints them), and a count.
CREATE OR REPLACE FUNCTION lootex_report_quarantine(p_migration text) RETURNS integer
  LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n integer := 0;
BEGIN
  FOR r IN SELECT * FROM migration_quarantine WHERE migration = p_migration ORDER BY id LOOP
    n := n + 1;
    RAISE NOTICE 'migration_quarantine: % %.% row % % (% -> %): %',
      r.migration, r.table_name, r.column_name, r.row_id, r.action,
      left(coalesce(r.old_value, 'NULL'), 200), left(coalesce(r.new_value, 'NULL'), 200), r.reason;
  END LOOP;
  IF n > 0 THEN
    RAISE NOTICE 'migration_quarantine: % recorded % row(s); SELECT * FROM migration_quarantine WHERE migration = %',
      p_migration, n, quote_literal(p_migration);
  END IF;
  RETURN n;
END;
$$;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP FUNCTION IF EXISTS lootex_report_quarantine(text);
DROP FUNCTION IF EXISTS lootex_legacy_quarantine_guard();
DROP FUNCTION IF EXISTS lootex_canonical_address(text);
DROP FUNCTION IF EXISTS lootex_is_canonical_address(text);
DROP FUNCTION IF EXISTS lootex_bytea_text(bytea);
DROP TABLE IF EXISTS migration_quarantine;

-- +goose StatementEnd
