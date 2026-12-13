-- +goose Up
-- The public holdings table contains positive balances only. Preserve the read
-- block even after a zero balance removes a row. The primary key serializes
-- writes for one holder without blocking other holders of the same asset.
CREATE TABLE erc1155_balance_observation (
  asset_id uuid NOT NULL REFERENCES asset(id) ON DELETE CASCADE,
  owner_address text NOT NULL CHECK (owner_address = lower(owner_address)),
  read_block bigint CHECK (read_block > 0),
  PRIMARY KEY (asset_id, owner_address)
);

-- +goose Down
DROP TABLE erc1155_balance_observation;
