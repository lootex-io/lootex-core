-- +goose Up
-- +goose StatementBegin

-- Review 3, T10: a collection's creator fee is a percentage with at most two
-- decimals (core/order-shape/fee-percent.ts: FEE_PERCENT_DECIMALS = 2, stored
-- as its canonical text by PUT collections/:slug). `creatorFee: 0.0000001`
-- was stored as 1e-7, which the order-shape check can not parse: every new
-- order on the collection was refused.
--
-- Rows written before (review 4, U7): this migration used to stop with an
-- exception when a row had more than two decimals, so any collection owner
-- could block every upgrade. It now never aborts: the constraint is added NOT
-- VALID (new and changed rows are checked; existing rows are not), and
-- 202612080041_collection_creator_fee_quarantine.sql normalises the existing
-- rows (round half-down within 0-10, otherwise disable the fee; each change is
-- recorded in migration_quarantine) and then VALIDATEs it.
--
-- Edited after it was applied on the dev / e2e databases: there it had
-- already succeeded (no such row), the constraint exists and is validated,
-- and 202612080041 re-creates it under the same name, so the final schema is
-- the same whichever version of this file ran.
ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_creator_fee_two_decimals;
ALTER TABLE collections
  ADD CONSTRAINT collections_creator_fee_two_decimals
  CHECK (creator_fee = round(creator_fee, 2)) NOT VALID;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_creator_fee_two_decimals;

-- +goose StatementEnd
