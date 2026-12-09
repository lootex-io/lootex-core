# W4 handoff requests (database: U7, U8, U13/B4, U17, B5, defaults (d) (f) (g))

Storage is now canonical: every EVM address column holds `0x` + 40 lowercase
hex (CHECK `<table>_<column>_canonical`, migration 202612080043; inventory in
verification/sql-inventory.md "Address columns"). Model writes are lowercased by
hooks (`model/entities/canonical-address.ts`). The coordinator has applied
202612080040-0044 to the e2e DB (seen in goose_db_version, 19:27 UTC); 0050 is not
applied there yet (see "Coordinator").

## W2 (order.service.ts, order-dao.ts, order.dto.ts, order-sync)

1. `core/dao/order-dao.ts` ~568 (best collection offer include):
   `token: ethers.utils.getAddress(collection.contractAddress)` matches nothing once
   tokens are stored lowercase, so the stored best collection offer is cleared at
   ~581. Compare with the lowercase form (or `tokenMatchReplacements`). Test: the
   existing `best-collection-offer.dbtest.ts` with a lowercase stored token.
2. `api/v3/order/order.dto.ts` ~117-123: the `getAddress` transform on
   `OfferDTO.token` / `ConsiderationDTO.recipient` is where checksummed tokens came
   from. The model hook now lowercases them on `bulkCreate`, so storage is right,
   but any in-memory comparison of the DTO value against stored values must
   lowercase. Prefer `toLowerCase()` in the transform. `GetOrderDTO.contractAddress`
   (~320) and `DisableOrdersDTO.contractAddress` (~693) have no lowercase transform.
3. Default (d), seller inferred: column `seaport_order_history.seller_inferred
   boolean NOT NULL DEFAULT false` (migration 202612080044; entity attribute
   `SeaportOrderHistory.sellerInferred`). In `buildFulfilledOrderHistory`
   (order.service.ts ~3151-3189: `if (fromAddresses.length === 0 && txSender)
   fromAddresses.push(txSender)`), set `sellerInferred: true` on the rows built
   from `txSender` (it reaches the table through
   `order-state.service.ts` ~310 `bulkCreate(historyRows)`, so W7 does not need to
   change anything if the row object carries it). Optionally expose it in the
   activity DTO. Test: the existing fill-without-NFT-event test asserts
   `sellerInferred === true`, another fill asserts `false`.
4. Reply to your #8: the CHECK accepts ONLY the lowercase form (it never rejects
   lowercase). `token-match.ts` accepting both is fine; the checksummed branch is
   dead after 202612080043 and can go later.
5. `apps/server/src/api/v3/order/order-list-filter.dbtest.ts` ~62-64 writes
   `seaport_order_asset.token` by raw SQL with `getAddress(...)`: the CHECK
   `seaport_order_asset_token_canonical` now refuses that on the e2e DB. Write
   `.toLowerCase()` (and compare lowercase).
6. `apps/server/src/api/v3/order/order.service.w2baseline.ts` (a full copy of the
   old order.service.ts with checksummed writes) is in src: delete it or keep it
   out of the build.

## W3 (collection, explore, asset, DAOs)

7. `api/v3/collection/collection.service.ts` ~655
   `address: this.configService.get('ADMIN_WALLET')`: compare
   `.toLowerCase()` (wallet addresses are stored lowercase).
8. DB tests that build tokens with `ethers.utils.getAddress(...)`:
   `core/dao/best-collection-offer.dbtest.ts` ~125, `core/dao/floor-price.dbtest.ts`
   ~71, `core/dao/collection-order-statistic.dbtest.ts` ~82. Through a model API
   the hook lowercases them; through raw SQL the CHECK refuses them. Please make
   them lowercase explicitly so they test what production stores.
9. U2 stored rows: 202612080041 disabled the creator fee (is_creator_fee=false,
   creator_fee_address=NULL) of every collection whose recipient was the zero
   address or not an address, and added CHECK
   `collections_creator_fee_address_not_zero`; U17: CHECK
   `collections_creator_fee_range` (0-10) and the validated two-decimals CHECK.
   The controller must answer 400 before the DB refuses (else a 500).
10. Your #6 (map `seaport_order.shape_failing` on the entity): not done -- not
    needed by any reader (offerable fragments are literal SQL) and mapping it
    would invite model-API writes outside OrderStateService. Say if you need it.

## W7 (order-state, pollers)

11. `core/order-state/order-state.service.ts` cancelAllOf (~515-517):
    `AND CAST(trim(counter) AS numeric) < CAST(:newCounter AS numeric)` raises
    "invalid input syntax for type numeric" for a legacy row whose counter is not
    a number (e.g. "1.5", accepted by the HEAD DTO's @IsNumberString). Such rows
    are kept by 202612080042 with `legacy_quarantined = true` (+ shape_failing),
    so a CounterIncremented of that offerer would throw at every retry and park.
    Postgres does not short-circuit AND, so filter inside a CASE:
    `AND CASE WHEN counter ~ '^(0|[1-9][0-9]*)$' THEN CAST(counter AS numeric) < CAST(:newCounter AS numeric) ELSE false END`.
    DB test: insert an order, then in the same transaction
    `SET LOCAL lootex.migration = 'on'; UPDATE seaport_order SET counter = '1.5', legacy_quarantined = true, shape_failing = true WHERE id = ...`
    (the CHECK exempts flagged rows; only a migration-flagged session may set the
    flag), call cancelAllOf for that offerer: no error, other orders cancelled.
12. U8 code part (expiry skip-and-report) is yours; with 202612080042 the salt /
    counter CHECKs no longer block legacy rows (upgrade test: 3 quarantined
    past-due orders expire), so the loop is no longer reachable through these
    constraints, but skip-and-report still guards any other per-row failure.
13. Your H1 (poller_range_target): copied to
    `db/migrations/202612080050_poller_range_target.sql` (header lines of the
    proposal dropped), applied by the upgrade test.

## W8

14. `api/v3/trait/trait.service.ts` ~887 compares `eth_account.address = :ownerAddress`
    without lowercasing (method marked "no longer use"): lowercase or delete.
15. `api/v3/contract/contract.service.ts` ~466-476 bulkCreates
    `asset_as_eth_account.owner_address` from an RPC owner (checksummed): the hook
    now lowercases it (it did not before: `@BeforeCreate` does not run on
    bulkCreate). No change needed; mentioned because rows written before this
    round may be mixed case -- 202612080043 lowercases / dedupes them.

## Coordinator

16. Apply `202612080050_poller_range_target.sql` to the e2e DB
    (`docker compose -p lootex-e2e -f docker-compose.yml -f docker-compose.e2e.yml run --rm migrate`).
    0040-0044 are already applied there (by you, 19:27 UTC; 202612080043 recorded
    99 rows: 52 recipients + 47 tokens of e2e orders lowercased).
17. README (operator notes), from W4.md: the upgrade test
    (`scripts/upgrade-test.sh`, verify stage `upgrade-test`, `--no-upgrade`), the
    report table `migration_quarantine` (what to read after an upgrade), and the
    audit script `apps/server/src/scripts/audit-contract-standards.ts`.
