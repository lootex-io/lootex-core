-- +goose Up
-- +goose StatementBegin

-- Review 7 (open item own-C2 of review 6): the stored best-order pointers
--   asset_extra.best_listing_order_id, asset_extra.best_offer_order_id,
--   collections.best_collection_offer_order_id
-- had no foreign key. A pointer to a seaport_order row that no longer exists
-- made the asset look listed with no order behind it (the "Buy Now" of a
-- browser flow failed). The server never deletes a seaport_order row; test
-- helpers do, and a best-order recompute of the running stack (the
-- started-orders cron, a poller) that ran between their "clear the
-- pointers" and "delete the orders" statements wrote a pointer to a row
-- deleted a moment later. Now the database keeps them consistent itself:
--
--   1. an existing pointer to no row is cleared (pointer and the best-order
--      figures stored with it: symbol '', price and platform NULL, as the
--      recompute writes for "no best order"), one migration_quarantine row
--      per cleared pointer (action 'cleared', old_value = the id). The next
--      recompute of the asset / collection fills them again from the orders.
--   2. a foreign key per pointer, ON DELETE SET NULL: no pointer to a
--      missing row can be written (a recompute that read an order a
--      concurrent DELETE removes fails the key check and is retried), and a
--      deleted order's pointers are cleared in the same statement.
--   3. a BEFORE DELETE trigger on seaport_order clears the figures stored
--      with a pointer to the row being deleted (the key action clears only
--      the id column).
--
-- Locks: ADD FOREIGN KEY takes SHARE ROW EXCLUSIVE on both tables and
-- validates by one scan; migrations run before the server processes start.

DO $$
DECLARE
  n integer;
BEGIN
  WITH dangling AS (
    SELECT ae.id, ae.best_listing_order_id AS old
      FROM asset_extra ae
     WHERE ae.best_listing_order_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM seaport_order so WHERE so.id = ae.best_listing_order_id)
  ), cleared AS (
    UPDATE asset_extra ae
       SET best_listing_order_id = NULL, best_listing_symbol = '',
           best_listing_per_price = NULL, best_listing_platform_type = NULL
      FROM dangling d
     WHERE ae.id = d.id
    RETURNING ae.id, d.old
  )
  INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
  SELECT '202612080095', 'asset_extra', id::text, 'best_listing_order_id', 'cleared', old::text, NULL,
         'points to no seaport_order row (a deleted order); best listing cleared, recomputed from the orders by the next refresh'
    FROM cleared;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE NOTICE 'asset_extra.best_listing_order_id: % pointer(s) to no seaport_order row cleared (listed in migration_quarantine)', n;
  END IF;

  WITH dangling AS (
    SELECT ae.id, ae.best_offer_order_id AS old
      FROM asset_extra ae
     WHERE ae.best_offer_order_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM seaport_order so WHERE so.id = ae.best_offer_order_id)
  ), cleared AS (
    UPDATE asset_extra ae
       SET best_offer_order_id = NULL, best_offer_symbol = '',
           best_offer_per_price = NULL, best_offer_platform_type = NULL
      FROM dangling d
     WHERE ae.id = d.id
    RETURNING ae.id, d.old
  )
  INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
  SELECT '202612080095', 'asset_extra', id::text, 'best_offer_order_id', 'cleared', old::text, NULL,
         'points to no seaport_order row (a deleted order); best offer cleared, recomputed from the orders by the next refresh'
    FROM cleared;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE NOTICE 'asset_extra.best_offer_order_id: % pointer(s) to no seaport_order row cleared (listed in migration_quarantine)', n;
  END IF;

  WITH dangling AS (
    SELECT c.id, c.best_collection_offer_order_id AS old
      FROM collections c
     WHERE c.best_collection_offer_order_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM seaport_order so WHERE so.id = c.best_collection_offer_order_id)
  ), cleared AS (
    UPDATE collections c
       SET best_collection_offer_order_id = NULL
      FROM dangling d
     WHERE c.id = d.id
    RETURNING c.id, d.old
  )
  INSERT INTO migration_quarantine (migration, table_name, row_id, column_name, action, old_value, new_value, reason)
  SELECT '202612080095', 'collections', id::text, 'best_collection_offer_order_id', 'cleared', old::text, NULL,
         'points to no seaport_order row (a deleted order); recomputed from the orders by the next refresh'
    FROM cleared;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE NOTICE 'collections.best_collection_offer_order_id: % pointer(s) to no seaport_order row cleared (listed in migration_quarantine)', n;
  END IF;
END $$;

ALTER TABLE asset_extra
  ADD CONSTRAINT asset_extra_best_listing_order_fk
    FOREIGN KEY (best_listing_order_id) REFERENCES seaport_order (id) ON DELETE SET NULL,
  ADD CONSTRAINT asset_extra_best_offer_order_fk
    FOREIGN KEY (best_offer_order_id) REFERENCES seaport_order (id) ON DELETE SET NULL;
ALTER TABLE collections
  ADD CONSTRAINT collections_best_collection_offer_order_fk
    FOREIGN KEY (best_collection_offer_order_id) REFERENCES seaport_order (id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION seaport_order_clear_best_figures() RETURNS trigger AS $$
BEGIN
  UPDATE asset_extra
     SET best_listing_order_id = NULL, best_listing_symbol = '',
         best_listing_per_price = NULL, best_listing_platform_type = NULL
   WHERE best_listing_order_id = OLD.id;
  UPDATE asset_extra
     SET best_offer_order_id = NULL, best_offer_symbol = '',
         best_offer_per_price = NULL, best_offer_platform_type = NULL
   WHERE best_offer_order_id = OLD.id;
  UPDATE collections SET best_collection_offer_order_id = NULL
   WHERE best_collection_offer_order_id = OLD.id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS seaport_order_clear_best_figures ON seaport_order;
CREATE TRIGGER seaport_order_clear_best_figures
  BEFORE DELETE ON seaport_order
  FOR EACH ROW EXECUTE FUNCTION seaport_order_clear_best_figures();

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP TRIGGER IF EXISTS seaport_order_clear_best_figures ON seaport_order;
DROP FUNCTION IF EXISTS seaport_order_clear_best_figures();
ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_best_collection_offer_order_fk;
ALTER TABLE asset_extra
  DROP CONSTRAINT IF EXISTS asset_extra_best_offer_order_fk,
  DROP CONSTRAINT IF EXISTS asset_extra_best_listing_order_fk;
-- the cleared pointers are not restored (they named rows that do not exist);
-- their records stay in migration_quarantine

-- +goose StatementEnd
