-- +goose Up
-- +goose StatementBegin

-- Range finality of the event pollers (finding T12). A poller applies the
-- events of a block range as soon as it has read it once
-- (poller_progress.last_polled_block / poller_progress_project.last_polled_block
-- is the READ checkpoint) and records here what that read answered. Once the
-- range is EVENT_POLLER_CONFIRMATIONS blocks deeper it is read again: the
-- same logs -> the row is deleted (the range is final); different logs -> the
-- read checkpoint goes back to from_block - 1 and the range is read and
-- applied again. The FINAL checkpoint is therefore
--
--   coalesce(min(from_block) - 1, last_polled_block)
--     over the rows of a poller/scope with from_block <= last_polled_block
--
-- No row for existing history: what was polled before this migration counts
-- as final. See apps/server/src/common/utils/poller-logs.ts, specs/PollerProgress.tla.
CREATE TABLE IF NOT EXISTS poller_range_read
(
  -- 'seaport' or 'nft-transfer'
  poller     varchar(32) NOT NULL,
  -- chain id (seaport) or project name (nft-transfer)
  scope      text        NOT NULL,
  from_block bigint      NOT NULL,
  to_block   bigint      NOT NULL,
  -- sha256 of the sorted (block, block hash, tx hash, log index, address) of the logs read
  digest     char(64)    NOT NULL,
  log_count  integer     NOT NULL,
  read_at    timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (poller, scope, from_block),
  CONSTRAINT poller_range_read_bounds_check CHECK (from_block <= to_block AND log_count >= 0)
);

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP TABLE IF EXISTS poller_range_read;

-- +goose StatementEnd
