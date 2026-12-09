# WA notes (V1, V5, V9, quarantine invalidation, V10 sweep half)

V1 CODE READY (2026-12-08; server code in the working tree; I did not rebuild stack A)

All positions below are "orchestrator default, NOT yet confirmed by product owner". Proposed decisions.md rows: WA-handoff.md H1.

## Model first (TLA+), red on the old behaviour, then green
| guard (as found) | config | red (old) | saved |
|---|---|---|---|
| `counterAhead` (V1) | OrderLifecycle.ahead.cfg / .ahead.live.cfg (new) | S5_Quiescent, S6, S6b VIOLATED; L_PollersReachHead, L_EventuallyConsistent, L_OwnerEventuallyCorrect VIOLATED (NFT poller stutters before the transfer for ever) | red/V1-tlc-red/ |
| `isolateReval` (V1) | PollerProgress.sidestuck.cfg / .live.cfg (new) | L_SideStuckDoesNotStall, L_EveryEventApplied, L_PollerReachesHead, L_FinalReachesHead VIOLATED | red/V1-tlc-red-poller/ |
| `cancelLogIndex` (V5) | PollerProgress.reorgcancel.cfg / .live.cfg (new) | S9a (row lost), S9, L_OneSaleRowPerFill VIOLATED | red/V5-tlc-red/ |
| `abortInHandlers` (V9) | JobLock.cfg (L5b new) | L5b_NoEffectAfterStop VIOLATED | red/V9-tlc-red/ |

Full default `specs/run-tlc.sh` after the model change: **226 HELD, 2 VIOLATED = exactly the two of specs/expected-violations.txt** (OrderLifecycle.product P2_OnceDeadStaysDead_Quiescent, OrderLifecycle.strict S5_BestListingValid_Strict), no ERROR. Summary: red/WA-tlc-full-after-model.txt. (Specs not changed after that run, only specs/README.md text.)
Model notes: new constants AheadBudget (OrderLifecycle; 0 in all old cfgs), SideStuck / CancelBlocks (PollerProgress; {} in all old cfgs). PollerProgress `Save` clean-up now models the code exactly (deletes other log indexes of an applied tx without checking the answered version's row exists); the existing reorg cfgs still hold. New guards added to ALL_GUARDS in run-tlc.sh; new cfgs added to the default list.

## V1 (HIGH) - real: yes
- Evidence: old revalidate threw TransientError for any lower counter, never parked; revalidateListingsOfAsset propagated it -> event retried for ever.
- Design (deterministic convergence by block time): a lower counter is re-read at the head of a node pinned to that block (`getCounterAtHead`); if block.timestamp >= order.created_at + COUNTER_SETTLE_SECONDS (120 s) the read is "settled" and still-lower -> INVALIDATED; earlier block -> still "node behind" (decision 37). Non-canonical stored counter -> INVALIDATED without chain read. Start-up check `invalidateCounterAhead` (per maker+Seaport with counter != 0, share guard ORDER_SHAPE_SWEEP_MAX_SHARE).
- Isolation: `revalidateListingsOfAsset` re-derives each order on its own; failure handed to the poller round's sink (`common/utils/side-failures.ts`, AsyncLocalStorage; both pollers register `recordRevalidationFailure`) -> poller_dead_letter poller 'order-revalidate' key=order id; `retryFailedRevalidations` at each Seaport poller round (applyRound semantics: STALLED/parked/resolved). Outside a poller round (GET/API) only logged (fixes coordinator's public-endpoints report: GET no longer writes poller_dead_letter; public-endpoints.spec green).
- Caveat for PO: Seaport would accept such an order again if the maker incremented to exactly its counter; it stays closed.
- Red: red/V1-unit-red.txt (old code: 6 of 9 failed; test file later got one more case "outside a poller round"). Green: red/V1-unit-green.txt (10/10), red/V1-db-green.txt (order-state.review5.dbtest 6/6). DB-level red NOT obtained (the scratch copy of the old code could not connect to the DB; unit red covers the same path).
- Files: core/order-state/order-state.ts, order-state.service.ts, core/dao/asset-dao.ts, microservice/event-poller/event-poller.service.ts, event-poller-nft-transfer/event-poller-nft-transfer.service.ts (Optional OrderStateService injected), core/order-shape/order-shape-sweep.service.ts (start-up steps, each isolated), new common/utils/side-failures.ts.
- Tests added: core/order-state/counter-ahead.review5.spec.ts, core/order-state/order-state.review5.dbtest.ts.

## Quarantine invalidation + V10 (sweep half)
- `invalidateQuarantinedOrders` (T13c): open legacy_quarantined rows whose counter/salt fail the T8 rule -> INVALIDATED via transitionEach, at every start, idempotent. Rows quarantined for other reasons (0043 junk address) stay open but hidden.
- V10: `markShapeFailing` sets `shape_failing = (marked) OR legacy_quarantined` -> a quarantined row is never unmarked. dbtest "V10" + "quarantined" in order-state.review5.dbtest.ts (green). No red run (new tests written after the code; the old SQL plainly unmarked).

## V5 - real: yes
- Fix: api/v3/order/order.service.ts createCancelledOrderHistory looks only at CANCEL rows of hash+tx; same log index -> nothing; other/none -> those rows get the new log index (in place).
- Red: red/V5-red.txt (new dbtest api/v3/order/order-cancel-remined.review5.dbtest.ts on old code: 0 rows left). Green: red/V5-green.txt (also existing order-cancel-history.dbtest).

## V9 - real: yes
- Fix: run-exclusive.ts runs the body in an AsyncLocalStorage carrying the run's signal; `assertRunActive()` throws JobLockLostError when aborted (no-op outside a run). Called in every writing method of OrderStateService, AssetDao owner/balance writes, OrderService.createCancelledOrderHistory, SeaportOrderHistoryDao.deleteSupersededEventRows, and applyRound (before each batch and before recording failures; JobLockLostError from a handler stops the round without recording).
- Red: red/V9-red.txt (new common/utils/run-exclusive.v9.review5.spec.ts on old code: 2 of 3 failed). Green: red/V9-green.txt.
- Guard: core/order-state/run-guard.review5.spec.ts (every writing method of OrderStateService calls assertRunActive; labelHistory / adoptRowsWithoutLogIndex listed as running inside checked methods). First run: found nothing (asserts were already in).

## Other
- Coordinator request done: poller-retry.ts redactUrls now `mapUrls(redactText(text), () => '<url>')` (linear scanner, WB H2); poller-retry specs pass.
- Existing test edited: core/order-state/counter-lag.review4.spec.ts (mock `getCounterAtHead` with an unsettled head + createdAt: the review-4 behaviour is now "unsettled lower read = transient").
- No migration, no env var, no dependency added. COUNTER_SETTLE_SECONDS is a constant (120).
- Checks run at the end: server check-types clean, server lint clean, full server unit suite 114 suites / 1271 tests passed, db-test "order-state|order-cancel|run-exclusive|order-shape-sweep|poller-dead-letter" 9 suites / 48 tests passed (stack A).
- Not done by me: e2e (WC owns e2e/tests/28), pnpm verify.
- Incident: my first run of order-state.review5.dbtest (before scoping retryFailedRevalidations by orderIds) retried every due 'order-revalidate' dead letter in stack A's DB with the test's mocked chain: one row, order e56e8a43-f742-47b0-b6dd-ae54d0aee8cf (counter 5, created 21:33:48 UTC by an e2e run, probably WC test 28). Its dead letter is `resolved`, the order `cancelled` (21:36:32); I can not tell whether my test or the real chain did it. If WC's test 28 is red around it, rerun. The test is scoped now.

New PO questions: (1) is 120 s the right settle margin; (2) should an order whose counter is ahead stay invalidated even if the maker later increments to exactly that counter (current: yes, decision 2); (3) should 0043-quarantined (junk address) open orders also be invalidated rather than only hidden.

STATUS: DONE
