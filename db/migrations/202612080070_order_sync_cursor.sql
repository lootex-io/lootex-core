-- +goose Up
-- +goose StatementBegin

-- Review 5, V19. The 30 s order-sync task recomputes the stored best values
-- (asset best listing / offer, best collection offer) of orders whose start
-- time has come (nothing announces that moment; W7 H5 of review 4). Its
-- position was kept in process memory, and a new process looked back one
-- hour only: an order whose start time fell in a longer downtime was never
-- ranked. The position is stored here, per task, as the last
-- (start_time, order id) handled; a run continues strictly after it, so no
-- order is skipped by a restart, a replica change or a batch boundary.
-- Code: apps/server/src/tasks/order-sync/order.sync.service.ts
-- (recomputeStartedOrders).
CREATE TABLE IF NOT EXISTS order_sync_cursor
(
  -- 'started-orders'
  name       text        PRIMARY KEY,
  -- seaport_order.start_time of the last order handled (unix seconds)
  start_time bigint      NOT NULL,
  -- seaport_order.id of the last order handled (ties of start_time)
  order_id   uuid        NOT NULL,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

-- What happened to started orders before this migration (including during
-- the upgrade's own downtime) is not known: the first runs go through every
-- offerable order once, STARTED_ORDERS_BATCH (500) orders per 30 s run
-- (idempotent recomputes, through the rate-limited Order queue).
INSERT INTO order_sync_cursor (name, start_time, order_id)
VALUES ('started-orders', 0, '00000000-0000-0000-0000-000000000000')
ON CONFLICT (name) DO NOTHING;

-- the task reads offerable orders in (start_time, id) order after the cursor
CREATE INDEX IF NOT EXISTS seaport_order_start_time_id_index
  ON seaport_order (start_time, id);

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP INDEX IF EXISTS seaport_order_start_time_id_index;
DROP TABLE IF EXISTS order_sync_cursor;

-- +goose StatementEnd
