-- +goose Up
-- +goose StatementBegin

-- Events a poller could not apply. A failing event is retried with backoff
-- (status 'retrying'; the poller's progress stays in front of it). After
-- EVENT_POLLER_MAX_ATTEMPTS failures it is parked ('parked'): the poller logs
-- it once and moves on. An operator re-queues a parked event with
--
--   UPDATE poller_dead_letter
--      SET status = 'retrying', attempts = 0, next_attempt_at = now()
--    WHERE id = <id>;
--
-- and the poller applies it again on its next round ('resolved' once it
-- succeeds). See README.md, "Operator notes", and verification/invariants.md S7.
CREATE TABLE IF NOT EXISTS poller_dead_letter
(
  id              bigserial PRIMARY KEY,
  -- 'seaport' (Seaport event poller) or 'nft-transfer' (NFT transfer poller)
  poller          varchar(32)  NOT NULL,
  chain_id        integer      NOT NULL,
  -- seaport: <tx hash>:<log index>; nft-transfer: <contract>:<token id>:<from>:<to>
  event_key       text         NOT NULL,
  block_number    bigint       NOT NULL,
  tx_hash         varchar(66),
  log_index       integer,
  -- what the poller needs to apply the event again (the raw log / the sync target)
  payload         jsonb        NOT NULL,
  attempts        integer      NOT NULL DEFAULT 0,
  last_error      text,
  status          varchar(16)  NOT NULL DEFAULT 'retrying',
  next_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
  parked_at       timestamp with time zone,
  resolved_at     timestamp with time zone,
  created_at      timestamp with time zone NOT NULL DEFAULT now(),
  updated_at      timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT poller_dead_letter_status_check
    CHECK (status IN ('retrying', 'parked', 'resolved')),
  CONSTRAINT poller_dead_letter_key_unique UNIQUE (poller, chain_id, event_key)
);

CREATE INDEX IF NOT EXISTS poller_dead_letter_open_index
  ON poller_dead_letter (poller, chain_id, status, block_number)
  WHERE status <> 'resolved';

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP TABLE IF EXISTS poller_dead_letter;

-- +goose StatementEnd
