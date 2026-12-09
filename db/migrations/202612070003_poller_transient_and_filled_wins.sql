-- +goose Up
-- +goose StatementBegin

-- 1. Poller failures of the RPC endpoint / network are not attempts (finding
--    R13). They are retried with backoff for as long as it takes and never
--    park an event; this column counts them for the backoff and for operators.
--    `attempts` keeps counting only the handler's own failures.
ALTER TABLE poller_dead_letter
  ADD COLUMN IF NOT EXISTS transient_failures integer NOT NULL DEFAULT 0;

-- 2. "Filled wins" (decision 6) for rows classified by
--    202612070001_order_status.sql, which tested is_cancelled before the
--    Fulfilled history and so recorded a filled-then-cancelled order as
--    cancelled (finding G17). That migration is applied; this one corrects
--    its result.
--
--    Only rows where a sale is known to have filled the WHOLE order are
--    corrected: the order has a Fulfilled history row, and one of its items
--    has amount 1 (Seaport can not fill a fraction of an order with an item of
--    amount 1, so any fill of it was a complete fill). A partly filled ERC-1155
--    order that was then cancelled really is cancelled and stays so; rows
--    whose amounts do not allow that conclusion are left as they are (a
--    database can not ask Seaport). Idempotent: a corrected row is no longer
--    'cancelled'.
--
--    cancelled -> filled is a change between two final states, which the
--    trigger seaport_order_status_guard refuses for every writer. It is
--    disabled for this one statement, inside this migration's transaction
--    (goose runs each migration in one), and enabled again before commit; no
--    other session ever sees it disabled.
ALTER TABLE seaport_order DISABLE TRIGGER seaport_order_status_guard;

UPDATE seaport_order o
   SET status       = 'filled',
       is_fillable  = false,
       is_cancelled = false,
       is_expired   = false,
       version      = o.version + 1,
       updated_at   = now()
 WHERE o.status = 'cancelled'
   AND EXISTS (
     SELECT 1 FROM seaport_order_history h
      WHERE h.hash = o.hash AND h.chain_id = o.chain_id
        AND h.order_status = 'Fulfilled')
   AND EXISTS (
     SELECT 1 FROM seaport_order_asset a
      WHERE a.seaport_order_id = o.id
        AND convert_from(a.start_amount, 'utf8') = '1'
        AND convert_from(a.end_amount, 'utf8') = '1');

ALTER TABLE seaport_order ENABLE TRIGGER seaport_order_status_guard;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

-- The status correction is not undone (it restores decision 6).
ALTER TABLE poller_dead_letter DROP COLUMN IF EXISTS transient_failures;

-- +goose StatementEnd
