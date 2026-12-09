-- +goose Up
-- +goose StatementBegin

-- Review 3, T10: a collection's creator fee is a percentage with at most two
-- decimals (core/order-shape/fee-percent.ts: FEE_PERCENT_DECIMALS = 2, stored
-- as its canonical text by PUT collections/:slug). `creatorFee: 0.0000001`
-- was stored as 1e-7, which the order-shape check can not parse: every new
-- order on the collection was refused.
--
-- Rows written before: a fee with more than two decimals is NOT rounded here
-- (rounding changes what buyers pay and the owner set; that is the owner's
-- call). Such rows stop this migration with the list below, so that an
-- operator looks at them, asks the owner, and fixes them by hand:
--   SELECT id, slug, creator_fee FROM collections
--    WHERE creator_fee <> round(creator_fee, 2);
DO $$
DECLARE
  bad integer;
BEGIN
  SELECT count(*) INTO bad FROM collections WHERE creator_fee <> round(creator_fee, 2);
  IF bad > 0 THEN
    RAISE EXCEPTION
      'collections.creator_fee: % row(s) have more than two decimals; fix them by hand first (SELECT id, slug, creator_fee FROM collections WHERE creator_fee <> round(creator_fee, 2))',
      bad;
  END IF;
END $$;

ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_creator_fee_two_decimals;
ALTER TABLE collections
  ADD CONSTRAINT collections_creator_fee_two_decimals
  CHECK (creator_fee = round(creator_fee, 2));

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

ALTER TABLE collections DROP CONSTRAINT IF EXISTS collections_creator_fee_two_decimals;

-- +goose StatementEnd
