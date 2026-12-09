-- +goose Up
-- +goose StatementBegin

-- Review 6, X21: rows that still point at a quarantined row. When two
-- contract / currency / collection rows are the same address once lowercased,
-- 202612080043 (and 202612080051 for databases that ran its first version)
-- keeps the earliest-created row and flags the others legacy_quarantined --
-- the ADDRESS moves to the kept row, but nothing re-points the rows that
-- refer to a flagged row by id (an asset of the flagged contract, the
-- order items paid in the flagged currency, the traits of the flagged
-- collection). Those child rows keep working through the id (the flagged row
-- is still there, unchanged but for the flag); what they lose is being found
-- by the address: a lookup by address finds the kept row and not them.
-- Merging them is not done automatically (two assets with one token id under
-- one contract would collide; which row is right is an operator's decision).
--
-- This view is the operator's report: one row per (flagged parent, child
-- table) with the number of child rows still attached. Read it after an
-- upgrade:
--
--   SELECT * FROM legacy_quarantine_children ORDER BY parent_table, parent_id, child;
--
-- Empty: nothing to do. Otherwise, per parent: decide whether its children
-- belong to the kept row (the row of the same address with
-- legacy_quarantined = false), re-point them by hand, then clear the flag or
-- delete the flagged row. Nothing reads this view at run time.
CREATE OR REPLACE VIEW legacy_quarantine_children AS
SELECT 'contract'::text AS parent_table, p.id AS parent_id, lootex_bytea_text(p.address) AS parent_address,
       'asset.contract_id'::text AS child, count(*) AS child_rows
  FROM contract p JOIN asset c ON c.contract_id = p.id
 WHERE p.legacy_quarantined GROUP BY p.id, p.address
UNION ALL
SELECT 'contract', p.id, lootex_bytea_text(p.address), 'asset_extra.contract_id', count(*)
  FROM contract p JOIN asset_extra c ON c.contract_id = p.id
 WHERE p.legacy_quarantined GROUP BY p.id, p.address
UNION ALL
SELECT 'contract', p.id, lootex_bytea_text(p.address), 'asset_as_eth_account.contract_id', count(*)
  FROM contract p JOIN asset_as_eth_account c ON c.contract_id = p.id
 WHERE p.legacy_quarantined GROUP BY p.id, p.address
UNION ALL
SELECT 'currency', p.id, lootex_bytea_text(p.address), 'seaport_order_asset.currency_id', count(*)
  FROM currency p JOIN seaport_order_asset c ON c.currency_id = p.id
 WHERE p.legacy_quarantined GROUP BY p.id, p.address
UNION ALL
SELECT 'collections', p.id, p.contract_address, 'asset_extra.collection_id', count(*)
  FROM collections p JOIN asset_extra c ON c.collection_id = p.id
 WHERE p.legacy_quarantined GROUP BY p.id, p.contract_address
UNION ALL
SELECT 'collections', p.id, p.contract_address, 'asset_traits.collection_id', count(*)
  FROM collections p JOIN asset_traits c ON c.collection_id = p.id
 WHERE p.legacy_quarantined GROUP BY p.id, p.contract_address;

COMMENT ON VIEW legacy_quarantine_children IS
  'Review 6 X21: rows still attached (by id) to a row 202612080043/0051 flagged legacy_quarantined as a duplicate address; operator report, see the migration header';

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP VIEW IF EXISTS legacy_quarantine_children;

-- +goose StatementEnd
