-- +goose Up
-- +goose StatementBegin

-- Review 3, T17: an open order whose stored shape the shape check refuses
-- stays `active` while the start-up sweep runs in dry-run mode (when to
-- enforce is an open product question). The sweep marks such an order here,
-- re-checking every open order at each start (OrderShapeSweepService,
-- OrderStateService.markShapeFailing), and every ranking / "fillable" read
-- leaves marked rows out (core/order-state/shape-failing.ts). Not an order
-- state: status and its flags are untouched. New orders pass the shape check
-- before they are stored, so they start unmarked.
ALTER TABLE seaport_order
  ADD COLUMN IF NOT EXISTS shape_failing boolean NOT NULL DEFAULT false;

-- the few marked rows, for the sweep's re-check and operators
CREATE INDEX IF NOT EXISTS seaport_order_shape_failing_idx
  ON seaport_order (id) WHERE shape_failing;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP INDEX IF EXISTS seaport_order_shape_failing_idx;
ALTER TABLE seaport_order DROP COLUMN IF EXISTS shape_failing;

-- +goose StatementEnd
