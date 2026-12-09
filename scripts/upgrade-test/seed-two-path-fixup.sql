-- Applied after seed-legacy.sql for the "edited migrations" leg of
-- scripts/upgrade-test.sh (review 5, V7): the texts of 202512180084,
-- 202612080010, 202612080020 and 202612080043 that ran on this machine's
-- dev / e2e databases (scripts/upgrade-test/applied-before-edit/) ABORT on
-- some legacy rows -- that is why they were edited. A database that ran them
-- therefore never held such rows; they are made acceptable here so that both
-- paths start from the same data. Everything else of the legacy seed stays.
\set ON_ERROR_STOP on
BEGIN;
-- old 202512180084: duplicate hour in a hand-made trading_record_log
DELETE FROM trading_record_log WHERE id = '00000000-0000-4000-8000-000000000202';
-- old 202612080010: a creator fee with more than two decimals
UPDATE collections SET creator_fee = round(creator_fee, 2) WHERE creator_fee <> round(creator_fee, 2);
-- old 202612080020: a counter that is not the canonical decimal ("-0", "-1", "1.5")
UPDATE seaport_order SET counter = '0' WHERE counter !~ '^(0|[1-9][0-9]{0,77})$';
-- old 202612080043: an ETH wallet whose lowercase form is another family's row
DELETE FROM user_wallets WHERE id = '00000000-0000-4000-8000-0000000000b6';
COMMIT;
