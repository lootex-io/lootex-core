-- +goose Up
-- +goose StatementBegin

-- The position of an item in the order the maker signed (per side). Seaport's
-- order hash covers the items in that order; reading them back in any other
-- order breaks the signature (review finding G13: two fee items of equal
-- amount came back in whatever order Postgres returned them). New orders write
-- it (OrderService.createOrder); rows from before stay NULL and are read in the
-- old (itemType, amount) order, which is the order the client has always
-- signed in when no two items of one type share an amount.
ALTER TABLE seaport_order_asset ADD COLUMN IF NOT EXISTS item_index integer;

ALTER TABLE seaport_order_asset DROP CONSTRAINT IF EXISTS seaport_order_asset_item_index_check;
ALTER TABLE seaport_order_asset
  ADD CONSTRAINT seaport_order_asset_item_index_check CHECK (item_index IS NULL OR item_index >= 0);

CREATE UNIQUE INDEX IF NOT EXISTS seaport_order_asset_order_side_item_index_idx
  ON seaport_order_asset (seaport_order_id, side, item_index)
  WHERE item_index IS NOT NULL;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP INDEX IF EXISTS seaport_order_asset_order_side_item_index_idx;
ALTER TABLE seaport_order_asset DROP CONSTRAINT IF EXISTS seaport_order_asset_item_index_check;
ALTER TABLE seaport_order_asset DROP COLUMN IF EXISTS item_index;

-- +goose StatementEnd
