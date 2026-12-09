-- +goose Up
-- +goose StatementBegin

-- Review 6 (requested by WA, added by WC). Columns of seaport_order:
--   counter_read_block, counter_read_block_time (X17): the block (number,
--     timestamp in unix seconds) at which the order's counter was read and
--     found equal when it was stored (statechart T1). The counter-ahead
--     settle rule (core/order-state/order-state.ts counterReadIsSettled)
--     compares block timestamps with this, never created_at (the API host's
--     clock). NULL: a row stored before these columns existed.
--   chain_read_block (X2): the block of the chain read the order's current
--     state was derived from (POST orders: its creation-time reads; every
--     revalidate write raises it); a re-derivation reads at a node that has
--     reached it (core/order-state/read-at.ts). NULL: none yet.
-- Nullable columns without a default: no table rewrite, a short ACCESS
-- EXCLUSIVE lock only.
ALTER TABLE seaport_order
  ADD COLUMN IF NOT EXISTS counter_read_block bigint NULL,
  ADD COLUMN IF NOT EXISTS counter_read_block_time bigint NULL,
  ADD COLUMN IF NOT EXISTS chain_read_block bigint NULL;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

ALTER TABLE seaport_order
  DROP COLUMN IF EXISTS chain_read_block,
  DROP COLUMN IF EXISTS counter_read_block_time,
  DROP COLUMN IF EXISTS counter_read_block;

-- +goose StatementEnd
