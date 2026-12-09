-- +goose Up
-- +goose StatementBegin

-- Review 9 S3 (class C): an ERC-721 token has ONE owner, so it has at most
-- one row in asset_as_eth_account. As found the only unique key was
-- (asset_id, owner_address): the whitelist range sync (find, then insert)
-- racing with the transfer poller (find, then insert) could leave two owner
-- rows for good, and a later transfer back to the ghost owner failed with a
-- unique violation and was parked. Model: specs/AssetOwnership.tla
-- ("ownerOneRow", "ownerNewerRead"); invariant O5 / S58.
--
--   erc721           the row is the owner row of an ERC-721 token; set by a
--                    trigger from asset -> contract.schema_name (never by the
--                    application), so the partial unique index below knows
--                    the standard at row level
--   owner_read_block the block the stored owner was read from chain at
--                    (NULL: unknown - rows written before this migration, or
--                    by a writer that does not know it). A writer replaces
--                    the owner only with a read at least as new
--                    (core/dao/asset-dao.ts replaceErc721Owner).
ALTER TABLE asset_as_eth_account ADD COLUMN IF NOT EXISTS erc721 boolean NOT NULL DEFAULT false;
ALTER TABLE asset_as_eth_account ADD COLUMN IF NOT EXISTS owner_read_block bigint;

CREATE OR REPLACE FUNCTION lootex_owner_row_standard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.erc721 := EXISTS (
    SELECT 1 FROM asset a JOIN contract c ON c.id = a.contract_id
     WHERE a.id = NEW.asset_id AND upper(c.schema_name) = 'ERC721');
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS asset_as_eth_account_standard ON asset_as_eth_account;
CREATE TRIGGER asset_as_eth_account_standard
  BEFORE INSERT OR UPDATE OF asset_id, erc721 ON asset_as_eth_account
  FOR EACH ROW EXECUTE FUNCTION lootex_owner_row_standard();

-- a contract whose standard is recorded (or changed) later: its owner rows follow
CREATE OR REPLACE FUNCTION lootex_contract_standard_rows() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.schema_name IS DISTINCT FROM OLD.schema_name THEN
    UPDATE asset_as_eth_account t SET erc721 = upper(NEW.schema_name) = 'ERC721'
      FROM asset a
     WHERE a.contract_id = NEW.id AND t.asset_id = a.id
       AND t.erc721 IS DISTINCT FROM (upper(NEW.schema_name) = 'ERC721');
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS contract_standard_owner_rows ON contract;
CREATE TRIGGER contract_standard_owner_rows
  AFTER UPDATE OF schema_name ON contract
  FOR EACH ROW EXECUTE FUNCTION lootex_contract_standard_rows();

-- the rows there are now
UPDATE asset_as_eth_account t SET erc721 = true
  FROM asset a JOIN contract c ON c.id = a.contract_id
 WHERE a.id = t.asset_id AND upper(c.schema_name) = 'ERC721' AND NOT t.erc721;

-- Repair: an ERC-721 asset with more than one owner row keeps the most
-- recently updated one (updated_at, then created_at, then id: deterministic);
-- the others are deleted and reported ('removed', the whole row as JSON).
-- The kept row's owner_read_block is NULL, so the next chain read of the
-- token (a transfer, the range sync, POST assets/.../sync) replaces it.
CREATE TEMP TABLE erc721_ghost_rows ON COMMIT DROP AS
SELECT t.id, t.asset_id, k.id AS keeper_id, row_to_json(t)::text AS old_row
  FROM asset_as_eth_account t
  JOIN LATERAL (
    SELECT k.id FROM asset_as_eth_account k
     WHERE k.asset_id = t.asset_id AND k.erc721
     ORDER BY k.updated_at DESC NULLS LAST, k.created_at DESC NULLS LAST, k.id
     LIMIT 1) k ON true
 WHERE t.erc721 AND t.id <> k.id;

INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
SELECT '202612090010', 'asset_as_eth_account', g.id::text, 'asset_id', 'removed', g.old_row, NULL,
       'ERC-721 asset ' || g.asset_id::text || ' had more than one owner row (a write race, review 9 S3); the most recently updated row '
       || g.keeper_id::text || ' stays and is replaced by the next chain read of the token'
  FROM erc721_ghost_rows g ORDER BY g.asset_id, g.id;

DELETE FROM asset_as_eth_account t USING erc721_ghost_rows g WHERE t.id = g.id;

CREATE UNIQUE INDEX IF NOT EXISTS asset_as_eth_account_erc721_one_owner
  ON asset_as_eth_account (asset_id) WHERE erc721;

SELECT lootex_report_quarantine('202612090010');

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP INDEX IF EXISTS asset_as_eth_account_erc721_one_owner;
DROP TRIGGER IF EXISTS contract_standard_owner_rows ON contract;
DROP FUNCTION IF EXISTS lootex_contract_standard_rows();
DROP TRIGGER IF EXISTS asset_as_eth_account_standard ON asset_as_eth_account;
DROP FUNCTION IF EXISTS lootex_owner_row_standard();
ALTER TABLE asset_as_eth_account DROP COLUMN IF EXISTS owner_read_block;
ALTER TABLE asset_as_eth_account DROP COLUMN IF EXISTS erc721;
DELETE FROM migration_quarantine WHERE migration = '202612090010';

-- +goose StatementEnd
