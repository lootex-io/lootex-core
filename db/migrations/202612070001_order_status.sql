-- +goose Up
-- +goose StatementBegin

-- One lifecycle column for an order instead of three independent flags.
-- is_fillable / is_cancelled / is_expired stay (every read path uses them) but
-- are derived from it; the CHECK below makes a disagreement impossible.
--
--   open     active, unfunded                  (may move between each other)
--   closed   expired, disabled, invalidated    (never open again)
--   final    filled, cancelled                 (never changed again)
--
-- See verification/statechart-order.md.
ALTER TABLE seaport_order
  ADD COLUMN IF NOT EXISTS status  varchar(16),
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 0;

-- Rows written before this migration: "not fillable" did not say why. Orders
-- whose history says Fulfilled are filled; the rest of that group is recorded
-- as invalidated (it cannot be told apart from maker-disabled any more).
UPDATE seaport_order o
SET status = CASE
  WHEN o.is_cancelled THEN 'cancelled'
  WHEN EXISTS (
    SELECT 1 FROM seaport_order_history h
    WHERE h.hash = o.hash AND h.chain_id = o.chain_id AND h.order_status = 'Fulfilled'
  ) THEN 'filled'
  WHEN o.is_expired THEN 'expired'
  WHEN o.is_fillable THEN 'active'
  ELSE 'invalidated'
END
WHERE o.status IS NULL;

UPDATE seaport_order
SET is_fillable  = (status = 'active'),
    is_cancelled = (status = 'cancelled'),
    is_expired   = (status = 'expired')
WHERE is_fillable  <> (status = 'active')
   OR is_cancelled <> (status = 'cancelled')
   OR is_expired   <> (status = 'expired');

ALTER TABLE seaport_order
  ALTER COLUMN status SET DEFAULT 'active',
  ALTER COLUMN status SET NOT NULL;

ALTER TABLE seaport_order
  ADD CONSTRAINT seaport_order_status_check
    CHECK (status IN ('active', 'unfunded', 'expired', 'disabled', 'invalidated', 'filled', 'cancelled')),
  ADD CONSTRAINT seaport_order_status_flags_check
    CHECK (is_fillable  = (status = 'active')
       AND is_cancelled = (status = 'cancelled')
       AND is_expired   = (status = 'expired'));

CREATE INDEX IF NOT EXISTS seaport_order_status_idx ON seaport_order (status);

CREATE OR REPLACE FUNCTION seaport_order_status_guard() RETURNS trigger AS $$
DECLARE
  old_rank integer;
  new_rank integer;
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  old_rank := CASE WHEN OLD.status IN ('active', 'unfunded') THEN 0
                   WHEN OLD.status IN ('filled', 'cancelled') THEN 2
                   ELSE 1 END;
  new_rank := CASE WHEN NEW.status IN ('active', 'unfunded') THEN 0
                   WHEN NEW.status IN ('filled', 'cancelled') THEN 2
                   ELSE 1 END;
  IF new_rank < old_rank OR (new_rank = old_rank AND old_rank > 0) THEN
    RAISE EXCEPTION 'seaport_order %: illegal status change % -> %', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS seaport_order_status_guard ON seaport_order;
CREATE TRIGGER seaport_order_status_guard
  BEFORE UPDATE OF status ON seaport_order
  FOR EACH ROW EXECUTE FUNCTION seaport_order_status_guard();

-- A fill or cancel is recorded once per chain log, whoever reports it and
-- however often.
ALTER TABLE seaport_order_history
  ADD COLUMN IF NOT EXISTS log_index integer;

CREATE UNIQUE INDEX IF NOT EXISTS seaport_order_history_event_uindex
  ON seaport_order_history (chain_id, tx_hash, log_index, hash, token_id)
  WHERE log_index IS NOT NULL;

-- The old key (one row per transaction, order and token) hid the second of two
-- fills of one order in one transaction. It stays for rows without a log index.
DROP INDEX IF EXISTS seaport_order_history_unique_history_uindex;
CREATE UNIQUE INDEX IF NOT EXISTS seaport_order_history_unique_history_uindex
  ON seaport_order_history (tx_hash, hash, chain_id, category, token_id)
  WHERE log_index IS NULL;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP INDEX IF EXISTS seaport_order_history_event_uindex;
DROP INDEX IF EXISTS seaport_order_history_unique_history_uindex;
ALTER TABLE seaport_order_history DROP COLUMN IF EXISTS log_index;
CREATE UNIQUE INDEX IF NOT EXISTS seaport_order_history_unique_history_uindex
  ON seaport_order_history (tx_hash, hash, chain_id, category, token_id);
DROP TRIGGER IF EXISTS seaport_order_status_guard ON seaport_order;
DROP FUNCTION IF EXISTS seaport_order_status_guard();
DROP INDEX IF EXISTS seaport_order_status_idx;
ALTER TABLE seaport_order
  DROP CONSTRAINT IF EXISTS seaport_order_status_flags_check,
  DROP CONSTRAINT IF EXISTS seaport_order_status_check,
  DROP COLUMN IF EXISTS version,
  DROP COLUMN IF EXISTS status;

-- +goose StatementEnd
