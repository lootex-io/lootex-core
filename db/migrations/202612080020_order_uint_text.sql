-- +goose Up
-- +goose StatementBegin

-- Review 3, T8: the text of a stored order's counter and salt.
--
-- `counter` is compared as a number when Seaport's CounterIncremented cancels
-- every older order of an offerer (OrderStateService.cancelAllOf). It was
-- validated with @IsNumberString, which accepts "-0" / "+0"; such a row means
-- counter 0 to Seaport but escaped the cancel's text filter. A stored counter
-- is now exactly the canonical unsigned decimal, at most 2^256-1
-- (core/order-state/canonical-uint.ts, CreateOrderDTO).
--
-- 1. Rows written before: a counter that is an integer >= 0 in another
--    spelling ("-0", "+0", "007", " 1") is rewritten to its canonical text;
--    the order hash covers the number, not the text, so the order is the
--    same. Idempotent.
UPDATE seaport_order
   SET counter = (CAST(trim(counter) AS numeric))::text
 WHERE counter !~ '^(0|[1-9][0-9]*)$'
   AND CASE WHEN trim(counter) ~ '^[+-]?[0-9]+$'
            THEN CAST(trim(counter) AS numeric) >= 0
            ELSE false END;

-- 2. Anything else (a negative or non-numeric counter: Seaport can never fill
--    such an order). Review 4, U8: this constraint used to be validated here,
--    so one such legacy row stopped every upgrade. It is now added NOT VALID
--    (never aborts); 202612080042_order_uint_quarantine.sql records and
--    quarantines the rows that can not be made canonical and then VALIDATEs
--    it. Edited after it was applied on the dev / e2e databases: there it had
--    already succeeded and validated the constraint; 202612080042 re-creates
--    it under the same name, so the final schema is the same either way.
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_counter_canonical;
ALTER TABLE seaport_order
  ADD CONSTRAINT seaport_order_counter_canonical CHECK (
    CASE WHEN counter ~ '^(0|[1-9][0-9]{0,77})$'
         THEN CAST(counter AS numeric)
              <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
         ELSE false END
  ) NOT VALID;

-- 3. `salt` (bytea holding the text) is only hashed, never compared: a uint256
--    as the client sends it (0x and 1-64 hex digits) or the canonical decimal.
--    NOT VALID: rows written before are not rewritten or refused (nothing
--    depends on their text); every new or changed row is checked.
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_salt_uint256;
ALTER TABLE seaport_order
  ADD CONSTRAINT seaport_order_salt_uint256 CHECK (
    CASE WHEN convert_from(salt, 'UTF8') ~ '^0x[0-9a-fA-F]{1,64}$' THEN true
         WHEN convert_from(salt, 'UTF8') ~ '^(0|[1-9][0-9]{0,77})$'
         THEN CAST(convert_from(salt, 'UTF8') AS numeric)
              <= 115792089237316195423570985008687907853269984665640564039457584007913129639935
         ELSE false END
  ) NOT VALID;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_salt_uint256;
ALTER TABLE seaport_order DROP CONSTRAINT IF EXISTS seaport_order_counter_canonical;

-- +goose StatementEnd
