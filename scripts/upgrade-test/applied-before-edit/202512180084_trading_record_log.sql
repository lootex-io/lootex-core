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

CREATE UNIQUE INDEX IF NOT EXISTS trading_record_log_time_uindex
  ON trading_record_log (time);

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP TABLE IF EXISTS trading_record_log;

-- +goose StatementEnd
