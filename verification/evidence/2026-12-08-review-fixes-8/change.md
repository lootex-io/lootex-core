# Review fixes 8 (Z1–Z17 of the eighth independent review; class rules A, B, C)

Five workers with disjoint files plus the coordinator: W1 (class A rule A1: client factories, Z1, Z12b, Z14, Z17 Redis / compose), W2 (A2: infrastructure errors never a verdict, model first; Z6, Z10, Z11, Z12, Z15), W3 (A4: start-up jobs, model first; Z5, Z9, Z13), W4 (class B: authorisation reads, Z4; Z2), W5 (class C: structured variants, nullability contract, cast property test; Z3, Z7, Z8, Z16); coordinator: the recheck-8 browser failure, A3 (fault-injection suite + verify stage + public-endpoints bounds), `@RpcCall` bound, paging guard, the handoffs into unowned files, Z17 verify / CI, docs. Worker records: `notes/W1..W5.md` and `*-handoff.md` (every handoff applied by the coordinator; W3 H8 — a throwing `delByPattern` — was optional and NOT applied). Red / green per finding: `red/`, `green/` (`red-then-green.txt` indexes them).

## First task: the fable-recheck-8 browser failure (`collection-controls` step 7, infinite scroll)

**Cause: a product bug, not test timing.** `GET explore/assets` read pages with LIMIT / OFFSET over an ORDER BY whose keys tie (`best_listing_per_price … NULLS LAST, asset_created_at DESC`; the e2e collection has 50 assets with 44 distinct `asset_created_at`; a keyword search had no ORDER BY at all). Postgres orders tied rows arbitrarily and differently per LIMIT / OFFSET (top-N heapsort), so page 2 repeated a row of page 1 and dropped another → the grid had 50 cards, 49 distinct. Proof: `red/own-paging-ties-psql.txt` (50 rows in 3 pages, 49 distinct, in Postgres 16 of the stack). The browser failure itself did NOT reproduce in 6 runs (3 on a fresh stack, 3 after a full e2e run; `notes` coordinator) — it depends on the plan Postgres picks. The class showed up deterministically elsewhere: new e2e 34 (every paginated public GET read 3 rows at a time must equal one page of 30) was red on `explore/assets/simple` (rows returned in DB order, not the page's order) and, intermittently, on `collections/:slug/all-assets` (no ORDER BY) — `red/own-paging-e2e34-red.txt`.
**Fix:** every paged explore query ends its ORDER BY with `ae.asset_id` (`pagedOrderSql` / `tieBrokenSql`); `findAssetsSimpleByIds` returns rows in the ids' order; `collections/:slug/all-assets`, `contracts/:addr/all-assets`, `GET collections`, `orders/account/received-offer` got a total order. **Guard:** `common/guards/paged-order.review8.spec.ts` (every Sequelize `offset` has an `order`, every raw `offset :offset` an `order by`; first switched on: 9 reports, 5 false positives — `replacements` objects — refined away, 1 exempt with reason (`_unionFindAssets` appends limit to SQL that already carries the tie-broken sort), 3 real sites fixed) + e2e 34. The test's expectation was right and is unchanged (a diagnostic print of every page was added to step 7).
**The `ApiResponseError: logoImageUrl must be an https: or ipfs: URL` in browser.log:** the expected refusal inside V20 (`review5-trade-defaults.spec.ts:195`, `expect(ownerApi.collections.updateCollection({...legacy logo})).rejects.toThrow()`); the SDK prints every failed request (`sdk/api/request.ts:174 console.error`). Not swallowed from another path.

## What changed and why

| id | real? severity as measured | red seen (file) | fix (where) | tests |
|---|---|---|---|---|
| Z1 | yes, HIGH availability: as-found Bull `queue.count()` on a stopped state Redis rejected after **232.9 s**; every cached `@CacheOrQueue` GET waited that long. Fault suite on the round-7 build: `GET collections/:slug` cut off at 35 s | `red/Z1-unit-cache-or-queue.txt`, `red/Z1-asfound-bull-count-latency.txt`, `red/fault-asfound-report.jsonl` | cached answer served first, refresh queued un-awaited (3 s deadline); Bull producer client 1 retry / 2 s (W1) | `cache-or-queue.z1.spec.ts`, e2e 32 D (cached GETs 3–5 ms), fault suite |
| Z2 | yes, MED: `JWT_SECRET=correct_horse_battery_staple_prod_key` not redacted, not canary-tested; also `PGPASSWORD` not secret-named, `REDIS_PASSWORD=123456` not reported short | `red/Z2-secret-exemptions.txt` (7/7) | secret-named variables: only exact literals exempt; `uncovered` refuses production boot; short values incl. numbers (W4) | `z2-secret-exemptions.review8.spec.ts` (fast-check, 12 character classes) |
| Z3 | yes, MED: `seaportOrder: null` → TypeError aborting the batch | `red/Z3-client-unrepaired-order-red.txt`, `red/C2-nullability-contract-red.txt` | nullable type (26 compiler sites fixed), shape check before chain reads, cancel offers counter increment (W5) | client tests, `nullability-contract.test.ts`, e2e 30 null-parameters order |
| Z4 | yes, MED: former contract owner kept edit / sync rights 300 s | `red/Z4-owner-flip.txt` (4/5) | `RpcService.getContractOwner` uncached; display variant named; receipts uncached (W4) | `contract-owner-flip.review8.spec.ts`, guard `decision-reads-uncached.review8.spec.ts` |
| Z5 | yes, MED: restart within the lock TTL skipped repair / hash check / sweep until the next start; Redis error reported as "another replica" | TLC `red/Z5-tlc-asfound-*`, `red/Z5-dbtest-asfound-bootstrap.txt` | start-up steps = jobs (`core/startup-jobs`, migration `202612080130_startup_job.sql`), retry every 30 s, `STARTUP_JOB` log marker, `GET api/v3/operator/startup-jobs`, deferral rows + alert (W3) | `startup-job-runner.dbtest.ts`, e2e 35 (kill -9 mid-repair, restart within TTL), upgrade-test, TLC `SignedOrderRepair.restart*.cfg` |
| Z6 | yes, MED: 12 unfunded offers = 10.9 s / 159 RPC calls, history rows, no cap | `red/Z6-unit-bulk-bounds.txt`, `red/Z6-e2e-36-*` | one read session + one confirmation per request, `creationRpcBound`, ≤ 20 open unfunded per maker, no activity row for unfunded (W2) | `order.bulk-bounds.z6.review8.spec.ts`, e2e 36 (3.5 s / 115 calls) |
| Z7 | yes, MED: rounding overflow → 22003 → 500 | (as-found run inside the property test; `red/Z7-*` is the green run that also runs the old code and finds the overflow) | bound checked after rounding (W5) | `castable.property.dbtest.ts` (fast-check, real Postgres, every accessor) |
| Z8 | yes, deeper: the route was DEAD (shadowed by `contracts/:chainId/:contractAddress`, 400 for everything); once reachable 5 × 500 | `red/Z8-0-*`, `red/Z8-1-*` | route order; shapes as data (`json-query-shapes.ts`) for validators AND the variant generator; SQL builders assert shape (W5) | e2e 27b (416 structured variants, 0 × 5xx), `route-shadowing.spec.ts` |
| Z9 | yes, MED: pointers cleared mid-repair stayed NULL | `red/Z9-dbtest-no-refreshDerived.txt` | repair calls `refreshDerived` (restart-safe log column) (W3) | `signed-order-repair.dbtest.ts`, upgrade-test pointer check |
| Z10 | yes, MED: a brief lag after an idle period clamped at once; POST orders / GET orders/sync could decide below consumed blocks | TLC `red/Z10-tlc-asfound-*`, `red/Z10-unit-progress-ahead.txt`, `red/Z10-put-sync-strict-red.txt` | continuous lag (sightings ≤ 30 s apart); `strictly` for POST orders, GET orders/sync (W2) and PUT orders/sync (coordinator, W2 H5) | `progress-ahead.z10.review8.spec.ts`, `order.sync-bounds.spec.ts` (2 new), TLC `ReadSession.lag.cfg` R6 / R7 |
| Z11 | yes, MED: state Redis outage → pointer NULLed in Postgres, `none` cached, 200 | `red/Z11-dbtest-best-collection-offer.txt` (4/5) | `rethrowInfrastructure`; 503; unknown slug 404 (W2) | dbtests, TLC `OrderLifecycle.infra*.cfg` S10 |
| Z12 | yes, LOW–MED: force key written before the existence check, unthrottled; unbounded challenges; `takeCache` ignored a failed DEL | `red/Z12a-*`, `red/Z12-unit-challenge-cap.txt`, `red/Z12b-take-cache.txt` | existence first + `StrictThrottleWhen`; ≤ 50,000 live challenges; DEL checked (W2, W1) | `order.collection-offer-throttle.z12…`, `auth.challenge-cap.z12…`, `take-cache.z12.spec.ts` |
| Z13 | yes, MED: boot disable left 24 h caches; fee could not be switched off with the stored refused address | `red/Z13-server-put.txt` (6/9), `red/Z13-client-creator-fee-form.txt` | one purge helper `purgeCollectionFeeAnswers`; deny-list skipped for the stored address when switching off (W3) | `collection.z13…`, `creator-fee-recipient-job…`, client form test, browser `review8-creator-fee-off.spec.ts` (coordinator) |
| Z14 | yes, MED (optional provider): 1000 for nftLimit 37 | `red/Z14-provider-limits.txt` | limit applied (W1) | `provider-limits.z14.spec.ts` (3 providers × 2 methods) |
| Z15 | yes, LOW: gateway text containing "revert" final | `red/Z15-unit-revert-classify.txt`, `red/Z15-boundary-poller-retry-red.txt` | `isContractRevert` (code 3 / revert data / prefix) (W2); the poller boundary classifier `isNodeFailure` uses it (coordinator, W2 H3) | `revert-classify.z15.review8.spec.ts`, `poller-retry.spec.ts` (1 new) |
| Z16 | yes, LOW | `red/Z16-fetch-open-offers-red.txt` (3/4) | frozen `endTimeGt`, fail closed on a changed / missing total (W5) | `offer-approval` tests |
| Z17 | yes, LOW each | `red/Z17-*` | compose refuses maxmemory 0; MISCONF/TRYAGAIN/CLUSTERDOWN = 503; prod-profile runtime checks of `redis-cache` (W1); verify.sh: lint-server count = ESLint's own JSON report, `PROVE_GATES_ONLY` unset for the stage and refused in CI, e2e stack logs saved BEFORE teardown (CI step after teardown removed), CI timeout 150 → 210 min (coordinator) | prod-config, ci-workflow gate, prove-gates |
| own-1 | yes, MED: `GET assets/:id` with a well-formed unknown id → TypeError 500 (route matrix probes only hostile ids) | `red/fault-asfound-report.jsonl` (500 in every run incl. healthy) | 404 | fault suite baseline (no 5xx with everything up) |
| own-2 | yes, MED availability + A2: `@RpcCall` tried 6 × 10 s then returned `undefined` (a failure read as "no answer"); `GET orders/event-poller/status`, `PUT orders/sync/:chainId/:txHash` > 45 s with the RPC not answering | `red/own-rpccall-unbounded-red.txt`, `red/fault-asfound-report.jsonl` | 2 tries within 12 s, then `TransientError` (503 / poller retry); an empty answer of a node, and a contract revert, are kept as "nothing" (first version also turned a revert into a TransientError: e2e 15's reverting tokenURI was retried as an outage instead of parked — verify attempt 1 failed there, `red/verify-attempt-1/`) | `rpc-call.review8.spec.ts`, fault suite (12.0 s) |
| own-3 | yes (A2, W2 H2): a raw RPC / Postgres infrastructure error reaching the exception filter was 500 | `red/A2-filter-infra-503-red.txt` | filter maps every infrastructure error to 503 + Retry-After | `all-exception.filter.review8.spec.ts` |
| own-4 | yes (test hygiene): W1's Z1 spec left ioredis clients reconnecting → jest never exited → verify's unit stage would hang | full unit run ran to the 900 s timeout | spec records and disconnects its clients | full unit run exits (68 s) |

## Class guards and what they found when first switched on

* **A1** `core/clients/clients.a1.spec.ts` (W1): 16 construction sites in 10 files (notable: `blockchain.service.ts` built `JsonRpcProvider('')` = localhost:8545; Bull with ioredis defaults; event poller provider without timeout; `HttpModule` without timeout ×3; 2 viem clients with defaults). Now 0; 2 exemptions with reasons (read-only guard's ioredis prototype wrap; poller-logs `fetchJson` with explicit timeout).
* **A2** `common/errors/infrastructure-catch.a2.spec.ts` (W2): 24 sites (49 on the naive first version, 31 false positives refined away); 13 fixed (notable: `transitionEach` treated a DB outage as "this row can not be written"; signature check: unreachable RPC = 400 "invalid signature"; `insertCheckedOrder` DB outage = 400 "Currency / Asset not found"; `getOrderHistory` outage = count 9999), 11 exempt with reasons. Not visible to the guard and fixed by hand: `publicFailure` (any error of POST orders → 400), sign-in ERC-1271 empty catch, `@RpcCall` returning `undefined`, the exception filter.
* **A3** fault-injection suite `e2e/fault/33-fault-injection.test.ts` + verify stage `fault`: see the outage matrix below.
* **A4** startup-job runner + TLC `R5_StepNeverSkipped` / `L3_StepEventuallyCompletes` (W3): 7 start-up steps converted; e2e 35 kill / restart.
* **B** `core/order-state/decision-reads-uncached.review8.spec.ts` (W4): call graph from 19 authorisation roots and 6 state-decision kinds: owner path 3 hits / 1 site (Z4, fixed); `getTransactionReceipt` (@Cacheable 120 s) 3 hits / 2 sites from the poller and GET orders/sync (fixed: reorg hazard); 37 hits / 7 sink kinds on asset import (exempt with reasons, none below an authorisation root); poller head 5 hits (exempt, conservative).
* **C** structured variants in e2e 27b from `json-query-shapes.ts` (5 × 500 once the route was reachable; 0 now), `route-shadowing.spec.ts` (0 other), `nullability-contract.test.ts` (1 mismatch: `LootexOrder.seaportOrder`), `castable.property.dbtest.ts` (the overflow), plus the coordinator's paging guard (3 sites).

## Outage matrix (A3): 49 public routes + a signed POST orders × 5 outages (state Redis down, cache Redis down, RPC failing, RPC not answering, RPC lagging)

| outage | bound | as found (round-7 build, `red/fault-asfound-report.jsonl`): routes violating | now (`green/fault-report-*.jsonl`) |
|---|---|---|---|
| none (baseline) | — | 1 (`GET assets/:id` 500) | 0 |
| state Redis down | 5 s | 3: `assets/:id` 500, `collections/:slug` hang > 35 s (Z1), `health` 503 without Retry-After | 0 (worst 4.2 s `GET collections`; health 503 now documented) |
| cache Redis down | 3 s | 1: `assets/:id` 500 | 0 |
| RPC failing | 10 s | 1: `assets/:id` 500 | 0 |
| RPC not answering | 15 s | 3: `assets/:id` 500, `orders/event-poller/status` and `PUT orders/sync/…` > 45 s | 0 (worst 12.0 s) |
| RPC lagging | 10 s | 1: `assets/:id` 500 | 0 |

No order status or best-order pointer changed by an outage in any run (as found either: the suite's single-replica runs did not hit Z11's path with a live collection offer — Z11 is shown red by its dbtest, not by this suite). Pollers caught up and sign-in worked after every outage in every run.

## Invariants touched
S47a (W4: decision reads include authorisation), S51 (MODEL line), new **S54** (an infrastructure error never changes order state or a derived pointer; W2), **S55** (anonymous state / RPC bounded; W2), **S56** (start-up steps are jobs; W3).

## Transitions / model
T13e (repair retried every 30 s on lock held / Redis error). Models first: `OrderLifecycle.infra.cfg`, `.infra.step.cfg` (action `InfraFault`, step property S10; as found `infraNoVerdict` violates S10 and S5c), `ReadSession.lag.cfg` (R6, R7; as found `continuousLag`, `strictNoClamp`), `SignedOrderRepair.restart.cfg`, `.restart.live.cfg` (R5, L3; as found `retryOnTimer`, `retryDeferred`). `run-tlc.sh` now parses "Action property … is violated". TLC: **323 held, 2 violated = the 2 of `specs/expected-violations.txt`** (293 / 2 before).

## Migrations, dependencies, configuration, compose
* Migration `db/migrations/202612080130_startup_job.sql` (`startup_job`, `order_signed_item_deferral`, repair log column `derived_refreshed`).
* Dependencies: none added (fast-check was already a dev dependency).
* Env: `POSTGRES_STATEMENT_TIMEOUT_MS` (default 30 s, 0 = off). Constants: `RPC_CALL_ATTEMPTS` 2, `RPC_CALL_BUDGET_MS` 12 s, `REFRESH_ENQUEUE_TIMEOUT_MS` 3 s, `BULL_COMMAND_TIMEOUT_MS` 2 s, `MAX_OPEN_UNFUNDED_PER_MAKER` 20, `MAX_LIVE_CHALLENGES` 50,000, `OBSERVED_AHEAD_CONTINUITY_MS` 30 s, `PROVIDER_REQUEST_TIMEOUT_MS` 15 s.
* Compose: `REDIS_MAXMEMORY` / `REDIS_CACHE_MAXMEMORY` must be a positive size; state Redis RDB written explicitly. verify: new stage `fault` (`--no-fault`), e2e stack logs saved on failure; CI timeout 210 min.

## Existing tests edited (and why)
* `e2e/browser/collection-controls.spec.ts`: diagnostic print of every page on failure (assertions unchanged).
* `e2e/tests/23-error-disclosure.test.ts` U21: the log pattern of "best collection offer revalidate" also accepts `get best collection offer error` — A2 moved the RPC failure's log line from the per-candidate catch (which skipped the candidate) to the method's handler (which answers 503); same path, same leak check.
* `api/v3/explore/explore.assets-simple.spec.ts`: the SQL of a paged read with no filter / sort now ends `order by ae.asset_id asc` (was no ORDER BY).
* `api/v3/explore/proxy/explore-queue.spec.ts`, `core/bull-queue/refresh-queue.spec.ts`: a 10 ms wait before asserting the queued refresh (Z1: no longer awaited); assertions unchanged.
* `api/v3/order/order.service.spec.ts` (2 signature tests): expect 503 instead of `false` (W2, A2), and the stub is the real `RpcHandlerService.createViemPublicClient` over a stubbed URL (A1 factory); `order.signature-log.spec.ts`: same stub change.
* `api/v3/order/order.sync-bounds.spec.ts`: 2 tests added (Z10 strict); nothing changed.
* `core/bull-queue/cache/cache-or-queue.z1.spec.ts` (W1's new file): clients disconnected after the run; the as-found queue gets a reconnect strategy that gives up (only so jest exits; the defaults that made the hit wait are kept).
* `core/order-state/read-session.review7.spec.ts` Y6 (W2): the lag is seen every 30 s (continuity rule); same assertions.
* `core/log/redaction-self-test.spec.ts` (W4): `uncovered: []` in the expected result shape.
* `core/dao/offerable-order.spec.ts` (W2): one EXEMPT entry (`countOpenUnfundedOf` counts unfunded orders).
* `query-shapes.spec.ts`, `trait.service.spec.ts` (W5): new shapes added / tuple typing. Client `fulfill-orders`, `shape-check`, `trade-intent`, `offer-approval-fetch`, `b11-offer-approval` tests (W5): types / `pagination.count` in mocks; expectations unchanged.
* e2e 27, 30, 32 extended (additions only). `apps/client/src/sdk/api/nullability-contract.test.ts`: `export` removed from helpers (biome `noExportsInTest`).

## Scenario coverage of each behaviour change

(a) legitimate use each change could break, then per cell what it does and the test. "—" = unaffected; **no test** where none.

| change | could break | healthy | LB RPC, backend behind | RPC outage | restart mid-operation | two replicas | Redis unavailable / full | fresh install | upgraded DB, legacy rows |
|---|---|---|---|---|---|---|---|---|---|
| A1 fail-fast clients | a slow but working dependency now fails (2 s Redis, 10 s RPC, 30 s SQL) | full e2e | fault `rpc-lagging` | fault `rpc-down`, `rpc-unresponsive` | — | **no test** | fault state / cache down, e2e 32 A–D | e2e stack | upgrade-test (statement timeout not exercised by a slow statement: **no test**) |
| Z1 serve cached first | refresh may be lost (logged) | e2e 32, unit | — | — | — | **no test** | e2e 32 D, fault | — | — |
| A2 infra → 503 (Z11, filter, `@RpcCall`) | a page that showed partial data now 503s during an outage | full e2e | fault lagging | fault, unit, dbtest Z11 | — | **no test** | fault, dbtest Z11 | — | — |
| A4 start-up jobs (Z5) | a job retried while another replica runs it (lock) | upgrade-test, e2e stack | — | — | e2e 35 (signed item repair ONLY; the other 6 jobs: dbtest of the runner with a killed lock holder, **no e2e**) | dbtest lock held (one process playing two), **no two-process test** | dbtest Redis error on the lock | e2e stack (7 jobs done) | upgrade-test 59 / 0 |
| Z9 refreshDerived after repair | extra recompute writes | — | — | — | dbtest restart-safe column | **no test** | — | — | dbtest, upgrade-test pointer check (1 asset) |
| Z10 continuous lag, strict sync | a strict read answers 503 longer behind a lagging node | unit | unit, TLC R6/R7, e2e 31 (full suite) | — | clamp state per process (**no test**) | per process, **no test** | — | — | — |
| Z6 bulk bounds, unfunded cap | a maker with > 20 unfunded orders refused | e2e 36 | e2e 31 | unit | — | cap counted in DB (shared) — **no two-replica test** | — | — | — |
| Z12 challenge cap | sign-in refused past 50,000 live | unit | — | — | counter in Redis, survives restart | shared counter — **no test** | unit (store failure → 503) | — | — |
| Z4 uncached owner | one RPC call per owner check | unit | owner read at head, not pinned (**no test**; decisions.md) | 503 by the A2 rules (**no e2e test**: the fault suite's sample slug names no collection) | — | — | — | — | — |
| Z13 fee off with refused address | — | browser review8, unit | — | — | boot job + purge (dbtest) | — | purge failure retried (job, unit) | — | — |
| C(i) shapes / route order | a client sending a previously accepted malformed filter gets 400 | e2e 27 / 27b | — | — | — | — | — | — | — |
| Z3 nullable `seaportOrder` | — | client tests, e2e 30 | — | — | — | — | — | — | e2e 30 null-parameters order |
| paging tie-break | different (now deterministic) order of tied assets | e2e 34, browser | — | — | — | — | — | — | — |

Cells without a test (honest list): every "two replicas" cell (the stack runs one API); restart mid-operation for the 6 start-up jobs other than the signed item repair (e2e) and for the clamp state; Postgres outage (not in the fault suite); a slow-but-alive Postgres hitting the 30 s statement timeout; Z4 owner read at a lagging head.

## What I ran (after the last change)
The last code change was `@RpcCall` keeping a contract revert as "nothing" (after verify attempt 1 failed at e2e 15). No file changed after the runs below except this note, the evidence index and the move of the work folder into this one. Moving the work folder changed its path in two source COMMENTS (`common/errors/infrastructure-catch.a2.spec.ts`, `core/order-shape/order-shape-sweep.startup.dbtest.ts`) and in `verification/tlc-findings.md`; after that edit I ran `check-types` (clean), eslint on both files (clean) and `jest infrastructure-catch.a2` (6 / 6); the dbtest file was not re-run (comment only).

| check | command | result | log |
|---|---|---|---|
| everything | `scripts/verify.sh --browser --label review-fixes-8` (attempt 2) | **passed, all 20 stages**: lint 513 + 326 files, types, ci-workflow, prod-config 4 / 0, prove-rules 45, prove-gates 25 (+2: `fault-no-anvil`, `fault-zero`), unit 1651 server + 773 client, TLC 323 held / 2 expected, db-tests 212, e2e 360, browser 12, **fault 6 / 6** (0 violations, 0 lost; worst 12.0 s RPC not answering, 4.3 s state Redis down), upgrade-test 59 / 0 (79 rows), prod-profile 78 / 0 | `summary.md`, `fault-report.jsonl` |
| stability | fresh e2e stack after the verify: `e2e/run.sh test tests/{23,28,31,32}-*.test.ts` ×3 each, `e2e/run.sh fault` ×3 | 23: 6/6 ×3, 28: 9/9 ×3, 31: 2/2 ×3, 32: 4/4 ×3, fault: 6/6 ×3 | `stability/` |
| normal stack | `docker compose up -d --force-recreate` on the existing dev DB | migration 202612080130 applied (goose at 202612080130); `/health`, `explore/assets`, frontend 200; 7 start-up jobs `done`; `redis` noeviction, `redis-cache` allkeys-lru | `normal-stack.log` |

Attempt 1 of the final verify failed at e2e (`15-operations` NFT poison pill: the first `@RpcCall` change turned a reverting `tokenURI` into a TransientError, so the mint was retried as an outage instead of parked); fixed (revert = the contract's answer), e2e 15 re-run 3/3 on a fresh stack, then attempt 2.

## Not done / not verified / partly working
* Two replicas: no test for any change of this round (shared stores, locks, caps, clamp state).
* Restart mid-operation: e2e only for the signed item order repair (e2e 35); the other 6 start-up jobs share the runner (dbtest with a killed lock holder), no e2e kill test each.
* Postgres outage is not in the fault suite (bounds stated from the client settings only); a slow-but-alive Postgres hitting the 30 s statement timeout is untested.
* The fault suite sends each public route with ONE valid sample; routes whose sample names nothing (write routes, `collections/:slug/owner`) stop at a 4xx before reaching a dependency. POST orders is exercised with one real signed listing per outage; other signed writes (bulk, sign-in with a real signature during an outage) are not.
* The as-found numbers of the outage matrix come from the round-7 build (normal stack's build volume) run with the current suite; the e2e 35 kill test was not run against as-found code (TLC + dbtest shim instead).
* The recheck-8 browser failure itself did not reproduce in 6 runs; the cause is shown by SQL and e2e 34 (see top).
* `seaportOrder` nullability contract only proves what the server DECLARES `| null`; most server response interfaces do not declare their real nullability (W5).
* Z4: the authorisation `owner()` is read at the node's head, not pinned to the observed block (decisions.md).
* Open product question (W2): an order stored `unfunded` that later becomes `active` gets no LIST / OFFER activity row. Not decided, not implemented. W3: whether a deferred order should be invalidated after N attempts (decisions.md, open).
* `GET orders` accepts a `traits` filter it never applies (W5 finding; left as is, not this round's scope).
* W3 H8 (a purge that reports failure instead of the health probe) not applied.
* Not reviewed by anyone independent: everything of this round.
