-- +goose Up
-- +goose StatementBegin

-- Review 6, X7 (class: signed order parameters are immutable). Invariant
-- (verification/invariants.md "Signed order hash"): for every order row not
-- in a closed state, the order parameters reconstructed from storage hash
-- (EIP-712, Seaport 1.6 OrderComponents) to the stored order hash.
--
-- Rows stored before 202612070004 have no item_index; the server used to
-- GUESS their item order (the client's sort, recipients compared as the
-- case-sensitive strings the maker signed). 202612080043 lowercased the
-- recipients, so for two consideration items of equal amount the guess could
-- flip, the reconstructed hash no longer matched and the order was
-- unfillable. A migration can not compute keccak-256, so the signed order is
-- recovered at start-up by the server (core/order-shape/signed-order-repair.ts,
-- before the shape sweep): for each order with an item without item_index it
-- tries the orders of its items until the stored parameters hash to the
-- stored order hash and writes that order as item_index; an order for which no
-- order of its items matches (or whose values can not be hashed) is reported
-- and, when open, invalidated through core/order-state.
--
-- This table is that repair's log, one row per order it looked at, and the
-- marker "stored before the shape check" for the order-shape sweep (which
-- used to read that from a NULL item_index). Operators read it after the
-- first start of this version:
--
--   SELECT outcome, count(*) FROM order_signed_item_repair GROUP BY 1;
--   SELECT r.*, o.status FROM order_signed_item_repair r
--     JOIN seaport_order o ON o.id = r.order_id WHERE r.outcome <> 'matched';
--
-- outcome: 'matched' (item_index written; `reordered`: the signed order is not
-- the order the rows were read in), 'no-match' (no item order hashes to the
-- stored hash), 'unhashable' (a value is not an address / uint256 / bytes32,
-- or too many items to try). Written only by the server; no row is ever
-- updated. Small: one row per order stored before 202612070004.
CREATE TABLE IF NOT EXISTS order_signed_item_repair
(
  order_id    uuid        NOT NULL PRIMARY KEY REFERENCES seaport_order (id) ON DELETE CASCADE,
  outcome     varchar(16) NOT NULL,
  reordered   boolean     NOT NULL DEFAULT false,
  tried       integer     NOT NULL DEFAULT 0,
  status      text        NOT NULL,
  detail      text,
  repaired_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT order_signed_item_repair_outcome_check
    CHECK (outcome IN ('matched', 'no-match', 'unhashable'))
);

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

-- item_index values the repair wrote stay (they are the signed order); a
-- server of a version before this one guesses again for rows without it.
DROP TABLE IF EXISTS order_signed_item_repair;

-- +goose StatementEnd
