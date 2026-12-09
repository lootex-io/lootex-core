-- +goose Up
-- +goose StatementBegin

-- Review 4, U7 + U17 (+ U2 for stored rows). Decided default (orchestrator,
-- NOT yet confirmed by the product owner): an upgrade never aborts on a
-- creator fee an owner stored. Rows that the constraints below would refuse:
--
--   0 <= fee <= 10 with more than two decimals  -> rounded half-down to two
--                                                   decimals ('rounded')
--   fee < 0 or fee > 10                         -> creator fee disabled:
--                                                   creator_fee = 0,
--                                                   is_creator_fee = false
--                                                   ('disabled')
--   recipient is the zero address or not an      -> creator fee disabled:
--   address                                         is_creator_fee = false,
--                                                   creator_fee_address = NULL
--                                                   ('disabled'); an empty
--                                                   string becomes NULL
--                                                   ('normalised')
--
-- Every change is recorded in migration_quarantine (old and new value, reason)
-- and printed as a NOTICE. Then the constraints are validated: a stored
-- creator fee is a percentage 0-10 with at most two decimals and a recipient
-- is never the zero address (fail closed; the API refuses such values first).
SET LOCAL lootex.migration = 'on';

-- 1. more than two decimals, within 0-10: round half-down (2.555 -> 2.55)
WITH changed AS (
  UPDATE collections c
     -- trim_scale(round(.., 2)): the stored text is "2.55" / "0", not
     -- "2.5500000000000000" / "0.00"
     SET creator_fee = trim_scale(round(ceil(o.creator_fee * 100 - 0.5) / 100, 2)),
         updated_at  = now()
    FROM collections o
   WHERE o.id = c.id
     AND o.creator_fee >= 0 AND o.creator_fee <= 10
     AND o.creator_fee <> round(o.creator_fee, 2)
  RETURNING c.id, o.creator_fee AS old_fee, c.creator_fee AS new_fee
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080041', 'collections', id::text, 'creator_fee', 'rounded', old_fee::text, new_fee::text,
       'creator fee with more than two decimals, rounded half-down (decided default, U7)'
  FROM changed;

-- 1b. same number, other spelling ("2.50000", from the float column of old):
--     the shortest text, the way PUT collections/:slug stores it
WITH changed AS (
  UPDATE collections c
     SET creator_fee = trim_scale(o.creator_fee),
         updated_at  = now()
    FROM collections o
   WHERE o.id = c.id
     AND o.creator_fee::text <> trim_scale(o.creator_fee)::text
     AND o.creator_fee >= 0 AND o.creator_fee <= 10
  RETURNING c.id, o.creator_fee AS old_fee, c.creator_fee AS new_fee
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080041', 'collections', id::text, 'creator_fee', 'normalised', old_fee::text, new_fee::text,
       'same creator fee, shortest decimal text'
  FROM changed;

-- 2. out of 0-10: disable the collection's creator fee
WITH changed AS (
  UPDATE collections c
     SET creator_fee    = 0,
         is_creator_fee = false,
         updated_at     = now()
    FROM collections o
   WHERE o.id = c.id
     AND (o.creator_fee < 0 OR o.creator_fee > 10)
  RETURNING c.id, o.creator_fee AS old_fee, o.is_creator_fee AS old_enabled
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080041', 'collections', id::text, 'creator_fee', 'disabled',
       old_fee::text || ' (is_creator_fee ' || old_enabled::text || ')', '0 (is_creator_fee false)',
       'creator fee outside 0-10 %: creator fee of this collection disabled (decided default, U7/U17)'
  FROM changed;

-- 3. recipient: '' means none
WITH changed AS (
  UPDATE collections c
     SET creator_fee_address = NULL,
         updated_at          = now()
    FROM collections o
   WHERE o.id = c.id AND btrim(o.creator_fee_address) = ''
  RETURNING c.id, o.creator_fee_address AS old_value
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080041', 'collections', id::text, 'creator_fee_address', 'normalised', old_value, NULL,
       'empty creator fee recipient stored as NULL'
  FROM changed;

-- 4. recipient is the zero address or no address at all: disable the fee
WITH changed AS (
  UPDATE collections c
     SET creator_fee_address = NULL,
         is_creator_fee      = false,
         updated_at          = now()
    FROM collections o
   WHERE o.id = c.id
     AND o.creator_fee_address IS NOT NULL
     AND (lootex_canonical_address(o.creator_fee_address) IS NULL
          OR lootex_canonical_address(o.creator_fee_address) = '0x0000000000000000000000000000000000000000')
  RETURNING c.id, o.creator_fee_address AS old_value, o.is_creator_fee AS old_enabled
)
INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612080041', 'collections', id::text, 'creator_fee_address', 'disabled',
       old_value || ' (is_creator_fee ' || old_enabled::text || ')', 'NULL (is_creator_fee false)',
       'creator fee recipient is the zero address or not an address: creator fee of this collection disabled (U2)'
  FROM changed;

-- 5. the constraints, validated
ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_creator_fee_two_decimals;
ALTER TABLE collections
  ADD CONSTRAINT collections_creator_fee_two_decimals
  CHECK (creator_fee = round(creator_fee, 2));

ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_creator_fee_range;
ALTER TABLE collections
  ADD CONSTRAINT collections_creator_fee_range
  CHECK (creator_fee >= 0 AND creator_fee <= 10);

ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_creator_fee_address_not_zero;
ALTER TABLE collections
  ADD CONSTRAINT collections_creator_fee_address_not_zero
  CHECK (creator_fee_address IS NULL
         OR creator_fee_address <> '0x0000000000000000000000000000000000000000');

SELECT lootex_report_quarantine('202612080041');

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

-- The recorded changes are not undone (migration_quarantine keeps the old values).
ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_creator_fee_address_not_zero;
ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_creator_fee_range;

-- +goose StatementEnd
