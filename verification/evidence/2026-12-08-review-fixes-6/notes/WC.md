# WC notes (review-fixes-6: X7, X21, X22 upgrade-test part; class "signed order parameters are immutable")

PROGRESS: done (all checks below run after the last change)

Invariant (text for verification/invariants.md in WC-handoff H1, WA owns the file): "for every order row
not in a closed state, the order parameters reconstructed from storage hash (EIP-712, Seaport 1.6) to the
stored order hash".

## X7 - real. Severity as measured: HIGH for the orders it hits (unfillable; no fund loss), MEDIUM overall
- Red: red/X7-red.txt. HEAD's signed-items.ts (legacyCompare, copied unchanged into a temporary spec, deleted
  after the run) on a legacy listing signed by the anvil test key #0 with two fees of 25 to
  0xBb00..01 and 0xaa00..00 (EIP-55): with the recipients as signed the reconstructed hash equals the stored
  hash; after 0043's lowercasing the order flips (0xaa < 0xbb) and the hash differs (0x9d5e.. != 0x1365..).
- Hits any legacy order with two consideration items of the same itemType and amount (e.g. platform fee and
  creator fee of the same %) whose recipients compare differently as signed-case vs lowercase strings.
- Fix (by design, class closed):
  - `core/order-shape/signed-order-hash.ts` (new): Seaport 1.6 struct hash of stored parameters
    (addresses as 20 bytes, numbers as uint256 values of any spelling), `findSignedItemOrder` (every
    permutation per side, given order first, at most 8! combinations; item hashes precomputed).
  - `core/order-shape/signed-items.ts`: `legacyCompare` DELETED. Rows without item_index are not guessed:
    returned as read; `hasSignedPositions`.
  - `core/order-shape/signed-order-repair.ts` (new) `SignedOrderRepair`:
    (a) `repair()`: every order with an unindexed item, once: recovers the item order from the stored hash,
        writes item_index, logs in `order_signed_item_repair`; no-match / unhashable are reported and, when
        open, invalidated through `OrderStateService.transitionEach` (no new order-state API needed),
        share-limited by ORDER_SHAPE_SWEEP_MAX_SHARE (above it: nothing invalidated, error logged). Runs in
        every mode (writing the provable order changes nothing a maker signed). Option
        `invalidateUnrecoverable:false` for the e2e helper / upgrade two-path leg.
    (c) `check()`: every open order (batches of 500, one pass, optional `limit`): reconstructed hash ==
        stored hash; outcomes unindexed / unhashable / mismatch. Follows ORDER_SHAPE_SWEEP: dry-run (default)
        reports only (no shape_failing mark: e2e fixtures with made-up hashes must not be hidden), enforce
        invalidates (same share limit).
  - `order-shape-sweep.service.ts`: start-up steps now: repair -> hash check -> shape sweep -> (rest
    unchanged). `isLegacyRow(order, repaired)`: the repair log is the "stored before the shape check" marker
    (item_index is set after the repair, so it could no longer be). New sweep rule `signed-order`: an open
    order whose items still have no signed position fails (checked after the shape rules, so an existing
    failure keeps its rule).
  - Migration `202612080080_signed_item_order_repair.sql`: table `order_signed_item_repair` (order_id PK FK
    cascade, outcome, reordered, tried, status, detail, repaired_at).
- (b) upgrade test: seed orders 316 (genuine hash, test-key signature, fees 0xBb../0xaa.. of equal amount,
  items written in neither order) and 317 (same, placeholder hash). `scripts/upgrade-test/sign-legacy-orders.cjs`
  (new) gives every seeded order the hash its maker signed (ethers, client's sortConsiderations on the
  strings as signed; independent of the server code), test-key orders also a real signature, and moves the
  history row's hash with it. `scripts/upgrade-test/order-hashes.cjs` (new) runs the compiled repair/check.
  Asserted: main path (server boot): repair outcome per order, 316's fees in signed order, unrecoverable open
  orders closed, "every open order reconstructs to its stored hash (open 9 failing 0)"; two-path leg: on
  tp_direct AND tp_old the repair then the invariant (only 303/307/312/317 fail - no server to invalidate
  them), and the rows compare (incl. item_index and the repair log) is identical on both paths.
- Also verified (signed-order-hash.spec.ts): lowercasing offerer/zone/token/recipient does not change the
  hash; 0051's padding of 1..63 hex digits is the same uint256 (every length tested) and the same hash; 0042's
  leading-zero/decimal normalisation likewise; hex vs decimal are told apart by the `0x` prefix ('0x10' != '10')
  - storage keeps the prefix, so no salt changes meaning. The X7 test covers all 24 read orders.
- What the repair / check found when first switched on:
  - upgrade-test fixtures (main path): 17 legacy orders looked at; 11 matched (1 reordered: 316, the X7
    case - HEAD would have served it in the wrong order), 5 unhashable (303 salt >= 2^256, 305 counter -1,
    306 counter 1.5, 307 NUL salt, 312 junk recipient - all quarantined by 0042/0043), 1 no-match (317,
    deliberate); all 6 open -> invalidated. Hash check afterwards: 9 open, 0 failing.
  - First run also found: fixtures 313/314 had identical parameters (salt 0xff both) -> the same genuine
    hash -> unique key; 314's salt changed to 0x..fe (check text updated). And signing order 9 moved its
    hash away from its history row (fixed: history follows).
  - e2e DB (stack A, 2026-12-08 ~09:05 UTC, read-only scan with the same code): 0 orders in seaport_order at
    that moment (fresh stack) -> nothing to repair, hash check open 0 failing 0. Scenario 28 exercises it on
    the next e2e run (WC-handoff H2).
- Guard: the start-up hash check (every open order, every start) + upgrade-test "hash invariant" on both
  paths + spec "uses the same EIP-712 types as the API". No guessed order exists any more to drift.
- Existing tests EDITED: `signed-items.spec.ts`: the two legacyCompare cases (old order / S16 recipient
  tie-break) replaced by "rows without item_index are not re-sorted by a guess" (the behaviour was the
  defect). `order-shape-sweep.service.dbtest.ts`: the legacy fixture is now "recovered by the repair" (log
  row) instead of NULL item_index; new case for rule `signed-order`. `scripts/upgrade-test.sh` /
  `seed-legacy.sql` / `expected-quarantine.txt`: 314 salt 0x..ff -> 0x..fe; +10 expected rows (316/317's
  normalised addresses); check "short hex salts" expects 14:..fe.
- e2e: `e2e/helpers/legacy-seed.ts` `seedLegacy` now runs the repair (write half, compiled module in the API
  container) after the migrations (`repairSignedItemOrder`). Test 28 needs one assertion changed (H2). Not run.

## X21 - real, LOW (confirmed)
- 0043 Down left 'quarantined' report rows of flags it drops, and left seaport_order rows flagged (0042's
  column) that only 0043 had flagged. Shown red by the new upgrade-test check on the first run (goose down
  also failed until the unflag ran after the CHECK drops).
- Fix: 0043 Down (after dropping the CHECKs) unflags orders only 0043 flagged and deletes 'quarantined' rows
  of 0043 and of 0051 (except 0051's shape_failing rows: that value stays). 0051's Down needed no change
  (its normalised values stay; its flags are dropped by 0043's Down, which now removes their rows).
- Child rows: migration `202612080081_legacy_quarantine_children.sql`, view `legacy_quarantine_children`
  (contract: asset / asset_extra / asset_as_eth_account; currency: seaport_order_asset; collections:
  asset_extra / asset_traits). Seed: asset f5 under the quarantined contract c2.
- Tests (upgrade-test): view lists `contract:c2:asset.contract_id:1`; down-to 0042 removes 9 stale rows and
  leaves 03:true 12:false 15:false; Down then Up records each 0043 quarantine once.

## X22 (upgrade-test part) - real
- `refused()` now takes SQLSTATE + expected text and runs psql with VERBOSITY=verbose; passes only on
  `ERROR:  <sqlstate>:` AND the constraint / guard text: 23514 seaport_order_asset_token_canonical,
  23514 collections_creator_fee_range, 23514 "seaport_order.legacy_quarantined may only be set by a migration".
- No separate red file (the old function accepted any error by construction: `psql ... || pass`).

## Requests handled for others
- WA H1/H1b: `db/migrations/202612080089_order_counter_read_block.sql` (counter_read_block,
  counter_read_block_time, chain_read_block; bigint NULL; Down drops them).
- WE H1: `UPGRADE_PROVE_BREAK=fixture` in upgrade-test.sh: a corrupt copy of seed-legacy.sql through the
  same seed step; message `FAIL seed fixture seed-legacy.corrupt.sql failed (see the psql error above)`
  (matches `fixture|corrupt`). Not run in break mode by me.
- WG H4: net-price.ts uses `uintOfByteaSql` (via *Sql bindings feeAmountSql / paidAmountSql: R7 rejects
  helper calls inline). net-price dbtest passed.
- upgrade-test.sh: `UPGRADE_PROJECT` (default lootex-upgrade) so runs do not collide; I ran as
  `lootex-upgrade-wc` on ports 25442/26389/25009. The project is removed by the script (checked: none left).

## Migrations / env / deps
Migrations 202612080080, 202612080081, 202612080089 (WA's); 0043 Down edited (Up unchanged). Env vars:
`UPGRADE_PROJECT`, `UPGRADE_PROVE_BREAK` (test only). No new runtime env, no new dependency.

## Product-owner questions (new)
None (invalidating unrecoverable open orders follows the existing default for 0043-quarantined junk orders;
recorded as an engineering decision in WC-handoff H4).

## Checks I ran after my last change
- `pnpm --filter @lootex-core/server test -- order-shape` : 6 suites, 245 tests passed.
- `apps/server: tsc --noEmit -p tsconfig.json` : 0 errors (an earlier run showed one in
  tasks/order-sync/order-sync-started.dbtest.ts, not mine; gone in the last run).
- `eslint "src/core/order-shape/**/*.ts"` : clean. Full `pnpm --filter @lootex-core/server lint`: FAILS on
  files not mine (order.service.ts, order-state.service.ts R7; provider-fetch.ts) - WC-handoff H5.
- `e2e/run.sh db-test order-shape` on stack A (lock held): 3 suites, 23 tests passed.
- `UPGRADE_PROJECT=lootex-upgrade-wc UPGRADE_PG_PORT=25442 UPGRADE_REDIS_PORT=26389 UPGRADE_API_PORT=25009
  scripts/upgrade-test.sh` : **54 passed, 0 failed**; report = exactly the expected 77 rows
  (red/X7-X21-X22-upgrade-green.txt; first run 45/6: red/X7-X21-X22-upgrade-first-run.txt).
  NOTE: 0089 gained chain_read_block after that run (additive column, not re-run).
- NOT run: e2e scenario 28 / full e2e, scripts/verify.sh, prove-gates, UPGRADE_PROVE_BREAK=fixture.
- Stack A left up (WA's stack); no stack of mine to tear down.

STATUS: DONE
