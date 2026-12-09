-- +goose Up
-- +goose StatementBegin

-- One row per hour already aggregated into collection_trading_data
CREATE TABLE IF NOT EXISTS trading_record_log
(
  id         uuid                                   NOT NULL PRIMARY KEY,
  time       timestamp with time zone               NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- Review 4 (U7 audit): a deployment may have created this table by hand
-- before this migration existed (the HEAD-era code used it without a
-- migration); duplicate `time` rows there would stop the unique index below
-- and with it the upgrade. A duplicate says the same thing as the row it
-- duplicates ("this hour is aggregated"), so all but one are removed and
-- counted. Added after this migration was applied on the dev / e2e
-- databases, where the table was created empty here: a no-op there.
DO $$
DECLARE
  removed integer;
BEGIN
  DELETE FROM trading_record_log t
   USING trading_record_log k
   WHERE t.time = k.time
     AND (t.created_at, t.id::text) > (k.created_at, k.id::text);
  GET DIAGNOSTICS removed = ROW_COUNT;
  IF removed > 0 THEN
    RAISE NOTICE 'trading_record_log: removed % duplicate time row(s) before the unique index', removed;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS trading_record_log_time_uindex
  ON trading_record_log (time);

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP TABLE IF EXISTS trading_record_log;

-- +goose StatementEnd
