# WA notes (review-fixes-6: X2, X16, X17, X18, X23 NFT-poller part, X22 TLC part; class "every chain read that decides order state is pinned")

PROGRESS: done. Stack A torn down (WC is DONE).

All red/green files are in `red/` of this work dir. Requests for files I do not own: `notes/WA-handoff.md` (H1/H1b migration columns - applied by WC in 202612080089; H2 offerable definition - applied by the coordinator; H3 decisions.md text; H4 README EN/ZH text; H5 how WE breaks the TLC gate).

## Model first (TLA+): red on the old guard, then green
| finding | guard (as found) | config(s) (new) | red (as found) | saved |
|---|---|---|---|---|
| X2 | `pinnedReads` (OrderLifecycle; new constant `NodeLag`, variable `cBalPrev`, row field `rb`) | OrderLifecycle.lag.cfg / .lag.live.cfg | S9_NoFalseDelisting (buyer lists after buying, lagging read invalidates it), S6 / S5 (sold / transferred listing stays offered), L_EventuallyConsistent | red/X2-tlc-red/ |
| X17 | `chainTimeSettle` (OrderLifecycle: SyncWrite settle choice, AheadSweep `SweepLag`) | existing sync / ahead / counter cfgs | S9_NoFalseDelisting in all three | red/X17-tlc-red/ |
| X16 | `retryAfterRange` (PollerProgress; constants `HungSide`, `SidePoison`, vars `side`, `sattempts`, `hidden`, `broken`; actions `RetrySide`, `HungRetry`, `SideFixed`) | PollerProgress.sideretry.cfg / .sideretry.live.cfg | L_PollerReachesHead, L_EveryEventApplied, L_FinalReachesHead | red/X16-tlc-red/ |
| X18 | `hideParkedSide` (PollerProgress) | PollerProgress.sideretry.cfg | S7i_ParkedSideHidden | red/X18-tlc-red/ |

Lagging-node model covers: side re-derivation of both pollers (HOwn/XferEffect, NftNext), PUT orders/sync (ClientSync), the re-derivation right after POST orders (CreateOrder with NodeLag), GET orders/sync (SyncWrite) and the asset page (ViewAsset) - all through `ReadPos(Need(..))`; retries are the same read rule (min = stored block; the model's "behind -> retried" is the step waiting for a node that has the block); sweep: AheadSweep (X17). Only owner / balance reads lag in the model (counter lag is ReadCounters, review 4) - documented in specs/README.md.
Full default run after the change: **256 HELD, 2 VIOLATED = exactly specs/expected-violations.txt** (OrderLifecycle.product P2_OnceDeadStaysDead_Quiescent, OrderLifecycle.strict S5_BestListingValid_Strict), no ERROR, exit 0 (red/WA-tlc-full-final.txt; first after-model run red/WA-tlc-full-after-model.txt, same counts). New guards in ALL_GUARDS, new cfgs in the default list; every old cfg got `NodeLag = FALSE` / `HungSide = {}` / `SidePoison = {}` (no behaviour change; they still hold).

## X2 (HIGH as reported; I measured MED-HIGH: real, needs a load-balanced / lagging RPC node) - real: yes
- Red: red/X2-red.txt (new unit `core/order-state/pinned-reads.review6.spec.ts` on the old service: 5 of 7 fail - stale "seller owns" kept the listing with no failure recorded, buyer's listing invalidated, GET sync decided from a node behind, unpinned eth_calls, retry resolved from a stale read); red/X2-e2e-red.txt (new e2e `20-poller-lag.test.ts` "20b" on stack A with the server as found: `expected 'invalidated' to be 'active'`).
- Fix (class): `core/order-state/read-at.ts` - `DecisionReadAt = {atLeastBlock, reason} | {observed: true, reason}` is a REQUIRED argument (no optional / default) of `callAt` / `call`, `readChain`, `revalidate`, `revalidateListingsOfAsset`, `getErc721OwnerOnChain/At`, `getErc1155BalanceOnChain/At`, `getOrderStatusOnChain/At`, `getCounterAt` (replaces getCounterAtHead / getCounterOnChain); `{head}` only for `getNftStandardOnChain` (decides no order state). Required block = max(named block, latest observed block = max poller_progress / poller_progress_project (not NFT_RangeSync_ rows), the order's `chain_read_block`). Node behind -> TransientError. Every revalidate write records `chain_read_block = GREATEST(old, read block)`.
  - side re-derivation: event block (both pollers via AssetDao.syncOwnershipFromChain; without a block (operator resync, range sync, asset import) -> observed);
  - retries: the block stored with the dead letter; `SideFailureSink` context `{blockNumber}` now required;
  - creation-time checks (decided: the latest block the server has observed; the client's block is a claim): `assertOffererHoldsOfferedNfts` now via OrderStateService (was the unpinned gateway), `assertNotDeadOnChain` returns the read blocks; node behind / counter LOWER -> 503 "try again" (counter higher stays 400); `OrderStateService.recordCreationReads` writes chain_read_block / counter_read_block / counter_read_block_time in the insert transaction; afterOrderStored revalidate reads at or past them;
  - GET orders/sync, read paths (revalidateThrottled), applyCancel / OrderFulfilled without a block: observed;
  - start-up counter check: observed + max chain_read_block of the maker's orders.
- Guard: types (above) + `core/order-state/chain-reads.guard.review6.spec.ts` (raw ownerOf / balanceOf / isApprovedForAll / getCounter / getOrderStatus calls or method names, and the unpinned gateway/rpc `native*` readers, outside reviewed exemptions with reasons; stale exemptions fail). First run (red/X2-guard-first-run.txt, run with order.service.ts as found): `order.service.ts` assertOffererHoldsOfferedNfts (gateway nativeGetOwnerOf / nativeGetBalanceOf, the creation-time check) and getOrderOffererAmount (3 more native reads; no caller -> deleted). Exempted with reasons: order-state.service.ts (the helpers), rpc.service.ts / gateway.service.ts (clients), rpc/constants.ts enum, NFT range-sync multicall (writes an owner row only where none exists), backfill_smart multicall builder, contract.service.ts import owner. Inside order-state.service.ts the type is the guard (unpinned read not expressible).
- Green: pinned-reads 7/7; dbtest `core/order-state/order-state.review6.dbtest.ts` "X2"; e2e 20b green after rebuild (red/WA-e2e-19-20-28.txt).
- Migration: columns `chain_read_block`, `counter_read_block`, `counter_read_block_time` (bigint NULL) in WC's `db/migrations/202612080089_order_counter_read_block.sql` (my H1/H1b). No env var, no dependency.

## X17 (LOW) - real: yes (API clock vs block time)
- Red: red/X17-red.txt (new unit `settle-chain-time.review6.spec.ts` on old order-state.ts: 1 of 3 fails); TLC red above.
- Fix: `counterReadIsSettled` compares the read block's timestamp with `counter_read_block_time` + 120 s (chain time); NULL (rows stored before the column) keeps the created_at rule - documented limitation. revalidate / invalidateCounterAhead pass it.
- Green: red/X17-green.txt; dbtest "X17".
- Note for the PO (H3): on a chain that mines no block the settle waits for the next block (seen on the anvil fork: test 28's counter-ahead copy needed its legacy columns NULL, see "existing tests edited").

## X16 (MED as reported, inferred; I measured MED where arbitrary contracts are listable, LOW otherwise) - real: yes (a hung contract: 50 rows x up to 30 s > POLLER_MAX_RUN_MS 20 min -> the watchdog abandoned the round before the range)
- Red: red/X16-red.txt (new unit `side-retry.review6.spec.ts` on the old service + old poller: 3 of 3 fail, the hung case times out).
- Fix: `EventPollerService.evmPoll` runs `retrySideFailures` AFTER `pollRound` (removed from in front of the range); `retryFailedRevalidations` budget per round (`REVAL_RETRY_MAX_ROWS` 10, `REVAL_RETRY_BUDGET_MS` 30 s, `REVAL_RETRY_ROW_TIMEOUT_MS` 15 s per row -> transient) and a per-NFT-contract circuit breaker (`REVAL_RETRY_BREAKER_OPEN_MS` 10 min; deferred rows logged "circuit breaker open"). Constants, not env vars.
- Green: side-retry 3/3. Limitation: `requeued()` still returns the 50 lowest-block due rows; hung rows back off (next_attempt_at) so they stop shadowing others.

## X18 (LOW) - real: yes
- Red: red/X18-red.txt (dbtest "X18" with the offerable definition as found: temporary in-place revert of the parked clause, restored); TLC red above.
- Fix: `core/dao/poller-dead-letter-dao.ts` `revalidationParkedSql(alias)` (parked 'order-revalidate' row of the order); part of `offerableSql` (core/dao/offerable-order.ts, applied by the coordinator from my H2). Derived best values recomputed when a row parks (`recordRevalidationFailure`) or is retried (`retryFailedRevalidations`). Not a state change; the dead letter is the one source of truth.
- Green: red/WA-review6-dbtest-green.txt ("X18").

## Product default: 0043-quarantined open orders invalidated at start (T13c extended)
- Red: red/Q0043-red.txt (dbtest "0043" on the old service). Fix: `invalidateQuarantinedOrders` also invalidates open legacy_quarantined rows whose offerer / zone / Seaport / item token / item recipient is not an address (`addressOfSql(..) IS NULL`). Green: dbtest "0043".

## X23 (NFT-poller part) - real: yes
- Red: red/X23-nft-poller-red.txt (range-sync.spec.ts new cases: 2 fail). Fix: `syncWhitelistRanges` hands the lock's `run` to `runBatchSync`, which calls `run.check()` + `assertRunActive` before every batch, read attempt, asset import, owner row and checkpoint, and rethrows JobLockLostError / an aborted run instead of logging it as "fatal". Green: red/X23-nft-poller-green.txt (9/9).

## X22 (TLC part) - real: yes
- Red: red/X22-tlc-red.txt (old run-tlc.sh: exit 0 on a missing cfg / unreadable cfg). Fix: specs/run-tlc.sh exit 3 (MISSING / ERROR, also a cfg with no property), 4 (no config run), 5 (no HELD / VIOLATED line); `TLC_EXTRA_CFGS` appends configs (passed into the container). Green: red/X22-tlc-green.txt (exit 4, 3, 5) and full run exit 0. How WE breaks it: handoff H5.

## Requests applied from other workers (files I own)
- WB H1: `scripts/backfill_smart.ts` - `enforceRedactionSelfTest('backfill')` at the top of bootstrap, `redactedErrorText(err)` in its catch. Existing test edited: `scripts/backfill_smart.spec.ts` mocks of '@/core/log/process-logging' (+ redactedErrorText) and '@/core/log/redaction-self-test' (3/3 green).
- WG H1 (order-state.service.ts: cancelAllOf + 6 decodes through `@/core/dao/castable` *Sql helpers, bound to UPPER_CASE constants for R7) and H2 (order.service.ts: quarantined wallet excluded, offerable best-order includes in getAccountOrderReceived, history perPrice via uintOfTextSql). castable.spec / castable.dbtest green.
- WF H1: `.eslintrc.cjs` R8 exception files -> `src/core/third-party-api/gateway/provider-fetch.ts` only (optional moralis tightening not done).
- WC H1: invariants.md S50 "Signed order hash" (WC's text). WC H2: e2e 28 item_index assertion flipped + two order_signed_item_repair outcome checks.

## Existing tests edited (and why)
- `counter-ahead.review5.spec.ts`, `counter-lag.review4.spec.ts`, `revalidate-noop.review4.spec.ts`, `order-state.service.spec.ts`: new required read-block argument, `getCounterAt` replaces `getCounterAtHead`, stubs for `readsOf` / `observedBlock`, mock `callAt` (the pinned helper) instead of `call`. Behaviour asserted unchanged.
- `order-state.review5.dbtest.ts`: same signature changes.
- `range-sync.spec.ts` "restart resumes": runBatchSync now also gets the run (5th argument).
- `e2e/tests/28-legacy-live-chain.test.ts`: the legacified real rows A..F (and the synthetic copies of A) get `chain_read_block / counter_read_block / counter_read_block_time = NULL` - rows stored by the pre-review-6 code carry none; without it the copies inherited A's fresh counter_read_block_time and the counter-ahead copy waited for 120 s of chain time on a fork that mines no block (test timed out once, red/WA-e2e-19-20-28.txt). Plus WC's H2.
- `scripts/backfill_smart.spec.ts` (above).
- Deleted dead code: `OrderService.getOrderOffererAmount` (no caller; unpinned reads).

## Invariants touched (verification/invariants.md)
S43 (X17 chain time), S44 (X16 budget / after range), S45 (0043 junk addresses invalidated); new S47 (pinned reads, X2), S48 (X17), S49 (X18), S50 (WC's X7 signed order hash). Statechart: T1 (creation-time reads, 503, recorded blocks), T9 (pinned reads, chain-time settle, X16 retries, X18 parked hidden), T13c (0043), T13d. specs/README.md: new configs, guards, model additions, run-tlc exit codes.

## Stack A incident
WC's migration 202612080089 had been applied on stack A before 0080 / 0081 (out of order); `rebuild` then refused ("found 2 missing migrations"). I deleted the 0089 row from goose_db_version (its ALTERs are IF NOT EXISTS) and rebuilt: 0080, 0081, 0089 applied in order. Test DB only.

## New product-owner questions
None beyond the defaults applied (H3 lists the implementer choices: observed block for POST orders, 503 on a lower counter, retry budget constants).

## Checks I ran after my last change
- `cd apps/server && npx tsc --noEmit -p tsconfig.json` (= server check-types): clean.
- `cd apps/server && npx eslint "src/**/*.ts" --max-warnings 0` (= server lint): clean.
- `pnpm --filter @lootex-core/server test` (full server unit suite): 137 suites, 1487 tests passed.
- `E2E_PROJECT=lootex-e2e-a ... e2e/run.sh db-test "castable|order-state|order-counter|order-cancel|poller-dead-letter|order-shape-sweep|run-exclusive|asset-dao|offerable"` (stack A): 13 suites, 84 tests passed (red/WA-dbtests-final.txt).
- e2e on stack A after `e2e/run.sh rebuild`: 19 (2/2) and 20 (2/2 incl. new 20b) green (red/WA-e2e-19-20-28.txt); 28 green 9/9 after the legacy-column fix (red/WA-e2e-28.txt). Server source unchanged after that rebuild (only test files edited since).
- `specs/run-tlc.sh` (full default): 256 HELD, 2 VIOLATED (exactly expected-violations.txt), exit 0 (red/WA-tlc-full-final.txt).
- Not run: scripts/verify.sh (coordinator), browser e2e.
- Stack A torn down (`e2e/run.sh down` with stack A env) after WC.md showed STATUS: DONE.

STATUS: DONE
