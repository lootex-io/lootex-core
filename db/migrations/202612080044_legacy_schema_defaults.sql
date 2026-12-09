-- +goose Up
-- +goose StatementBegin

-- Review 4, decided defaults (orchestrator, NOT yet confirmed by the product
-- owner) for the legacy schema:
--
-- (f) a new collection is NOT verified unless someone verifies it. is_verified
--     already defaulted to false; verified_collection (the "verified by the
--     metadata provider" flag) defaulted to TRUE. Only the default changes:
--     existing rows keep their value (changing them is an operator decision).
ALTER TABLE collections ALTER COLUMN verified_collection SET DEFAULT false;
ALTER TABLE collections ALTER COLUMN is_verified SET DEFAULT false;

-- (d) a fill whose seller could not be read from an NFT transfer event of the
--     receipt is recorded with the transaction sender as seller; such a sale
--     row says so. Only the column: the writer is OrderService
--     (buildFulfilledOrderHistory); rows from before are false (unknown).
ALTER TABLE seaport_order_history
  ADD COLUMN IF NOT EXISTS seller_inferred boolean NOT NULL DEFAULT false;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

ALTER TABLE seaport_order_history DROP COLUMN IF EXISTS seller_inferred;
ALTER TABLE collections ALTER COLUMN verified_collection SET DEFAULT true;

-- +goose StatementEnd
