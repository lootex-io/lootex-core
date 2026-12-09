-- +goose NO TRANSACTION
-- +goose Up

-- Review 5, V11: 202612080043 adds its 18 address CHECKs NOT VALID (no scan
-- while it holds ACCESS EXCLUSIVE locks); here each is validated in its own
-- short transaction. VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE: reads
-- and writes of the table continue while the rows are scanned. On a database
-- where 202612080043 had validated them already, each statement is a no-op.
-- (A failure leaves the remaining ones NOT VALID; goose records this file only
-- when every statement succeeded, so the next `goose up` retries it.)
ALTER TABLE contract VALIDATE CONSTRAINT contract_address_canonical;
ALTER TABLE currency VALIDATE CONSTRAINT currency_address_canonical;
ALTER TABLE collections VALIDATE CONSTRAINT collections_contract_address_canonical;
ALTER TABLE collections VALIDATE CONSTRAINT collections_owner_address_canonical;
ALTER TABLE collections VALIDATE CONSTRAINT collections_official_address_canonical;
ALTER TABLE collections VALIDATE CONSTRAINT collections_creator_fee_address_canonical;
ALTER TABLE user_wallets VALIDATE CONSTRAINT user_wallets_address_canonical;
ALTER TABLE asset_as_eth_account VALIDATE CONSTRAINT asset_as_eth_account_owner_address_canonical;
ALTER TABLE collection_trading_data VALIDATE CONSTRAINT collection_trading_data_contract_address_canonical;
ALTER TABLE seaport_order VALIDATE CONSTRAINT seaport_order_offerer_canonical;
ALTER TABLE seaport_order VALIDATE CONSTRAINT seaport_order_zone_canonical;
ALTER TABLE seaport_order VALIDATE CONSTRAINT seaport_order_exchange_address_canonical;
ALTER TABLE seaport_order_asset VALIDATE CONSTRAINT seaport_order_asset_token_canonical;
ALTER TABLE seaport_order_asset VALIDATE CONSTRAINT seaport_order_asset_recipient_canonical;
ALTER TABLE seaport_order_history VALIDATE CONSTRAINT seaport_order_history_contract_address_canonical;
ALTER TABLE seaport_order_history VALIDATE CONSTRAINT seaport_order_history_from_address_canonical;
ALTER TABLE seaport_order_history VALIDATE CONSTRAINT seaport_order_history_to_address_canonical;
ALTER TABLE seaport_order_history VALIDATE CONSTRAINT seaport_order_history_exchange_address_canonical;

-- +goose Down
-- validated constraints stay validated (202612080043's Down drops them)
SELECT 1;
