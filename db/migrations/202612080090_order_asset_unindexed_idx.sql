-- +goose Up
-- +goose StatementBegin

-- Review 7, Y2. The offerable definition (apps/server/src/core/dao/offerable-order.ts)
-- now requires that every item of an order carries its signed position
-- (item_index): an order stored before 202612070004 whose item order the
-- start-up repair (core/order-shape/signed-order-repair.ts) has not
-- recovered - not yet (it runs in the background at the first start after
-- an upgrade) or never (unrecoverable, left open by a crash or the share
-- limit) - can not be filled as stored and is not offered.
--
-- That condition is a correlated NOT EXISTS on seaport_order_asset in every
-- ranking / listing query. This partial index holds only the items without
-- item_index (none on a fresh install; the legacy rows of an upgraded
-- database, a few per order), so the check is one probe of a tiny index.
-- New items always get item_index (POST orders), so the index does not grow.
CREATE INDEX IF NOT EXISTS seaport_order_asset_unindexed_idx
  ON seaport_order_asset (seaport_order_id)
  WHERE item_index IS NULL;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP INDEX IF EXISTS seaport_order_asset_unindexed_idx;

-- +goose StatementEnd
