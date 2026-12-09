-- +goose Up
-- +goose StatementBegin

-- Review 8, Z5 (class rule A4: start-up steps are restartable jobs). The API
-- runs a few steps at every start (core/startup-jobs: the signed item order
-- repair, the signed order hash check, the shape sweep, the collection offer
-- targets, the quarantined orders, the counter check, the refused creator fee
-- recipients). As found a step that found its job lock held (a replica that
-- had crashed mid-step leaves the lock for its 60 s TTL), or could not take
-- it because Redis failed, was skipped until the NEXT process start, and a
-- deferred order (search time box) was looked at again only then. Now each
-- step retries on a timer until a run of it that started after this
-- process's start has completed; its progress is kept here.
--
-- One row per step (written only by the server, StartupJobRunner):
--   state           pending | running | done | failed (the last run's end)
--   attempts        runs started, all processes, since the row exists
--   progress        the last run's counts (JSON)
--   run_started_at  when the last run started (database clock): a process
--                   that started at T counts the step done when a run that
--                   started at or after T is `done`
--   finished_at     when the last run ended
--   runner          host / pid of the last run
-- Operators: SELECT * FROM startup_job ORDER BY name;  (or GET
-- api/v3/operator/startup-jobs with the operator token)
CREATE TABLE IF NOT EXISTS startup_job
(
  name           text        NOT NULL PRIMARY KEY,
  state          text        NOT NULL DEFAULT 'pending',
  attempts       integer     NOT NULL DEFAULT 0,
  progress       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  last_error     text,
  run_started_at timestamp with time zone,
  finished_at    timestamp with time zone,
  runner         text,
  updated_at     timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT startup_job_state_check CHECK (state IN ('pending', 'running', 'done', 'failed'))
);

-- Orders whose signed item order search hit its time box ("deferred": no
-- order_signed_item_repair row, no item_index, not offered meanwhile). The
-- repair job retries them; after STARTUP_DEFERRAL_ALERT_ATTEMPTS attempts it
-- logs an error with the marker STARTUP_JOB_ALERT and sets alerted_at (the
-- job then stops retrying the order in that process; each later start tries
-- it once more). The row is deleted when the order is decided.
CREATE TABLE IF NOT EXISTS order_signed_item_deferral
(
  order_id          uuid        NOT NULL PRIMARY KEY REFERENCES seaport_order (id) ON DELETE CASCADE,
  attempts          integer     NOT NULL DEFAULT 1,
  first_deferred_at timestamp with time zone NOT NULL DEFAULT now(),
  last_deferred_at  timestamp with time zone NOT NULL DEFAULT now(),
  last_reason       text,
  alerted_at        timestamp with time zone
);

-- Review 8, Z9: a repaired order's derived best-order pointers
-- (asset_extra.best_*, collections.best_collection_offer_order_id) are
-- recomputed after its item_index is written (the 30 s cron cleared them
-- while the order was not offerable, and nothing else recomputes an order
-- whose start time is long past). Set once that recompute has run, so a
-- crash between the two is finished by the next run (restart-safe).
ALTER TABLE order_signed_item_repair
  ADD COLUMN IF NOT EXISTS derived_refreshed boolean NOT NULL DEFAULT false;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

ALTER TABLE order_signed_item_repair DROP COLUMN IF EXISTS derived_refreshed;
DROP TABLE IF EXISTS order_signed_item_deferral;
DROP TABLE IF EXISTS startup_job;

-- +goose StatementEnd
