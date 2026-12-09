# WF notes (review-fixes-6): X9, X11 (+class 8), X12 (+class 9), X19

PROGRESS: done. Handoffs in WF-handoff.md (H1/H2 already applied by the coordinator when I last ran; H2b open).

## X9 started-orders cursor: Node clock vs DB clock
* Real: YES. Severity as measured: LOW-MED (needs the API host clock ahead of Postgres; then an order whose start falls in the gap is never ranked by this task - its asset's stored best listing/offer stays without it until something else recomputes the asset).
* Red: `red/X9-red.txt` (unit, model of the SQL, both tests fail on the original), `red/WF-dbtests-red.txt` (Postgres on stack B, Date.now spied +60 s: order not queued).
* Fix: `apps/server/src/tasks/order-sync/order.sync.service.ts` - one statement: CTE `bound` = FLOOR(EXTRACT(EPOCH FROM now())) (optionally lowered by `asOf`, tests only), `since` (stored cursor, or bound - FIRST_WINDOW when none, also DB clock), `started` (offerable + after since + start_time <= bound); the cursor advances to the returned bound. No Date.now in the task. `readStartedCursor` returns the stored row only. Empty result (impossible with Postgres) does not move the cursor.
* Guard: `order.sync.clock.spec.ts` "a run reads no clock of its own (Date.now is not called)".
* Tests: new `order.sync.clock.spec.ts`; new case in `order-sync-started.dbtest.ts` (x9-dbtest cursor, cleaned in afterAll).
* EDITED existing test `order.sync.started.spec.ts`: fake DB now returns the bound/since columns the new statement returns; `now` replacement -> `asOf`, `sinceTime` null when no stored position (the window is computed in SQL). Same scenarios, same assertions on queue calls / cursor.
* Residual (LOW, documented, not fixed): now() is the transaction start; an order inserted by a transaction that started before its start_time and commits after a run's bound passed it relies on its own afterOrderStored ranking.
* Also applied for WG (coordinator, WG-handoff H3): `convert_from(soa.token,'utf8')` -> `${STARTED_TOKEN_SQL}` = `byteaTextSql('soa.token')` (bound to a *Sql const for lint R7).

## X11 + class 8: failed job blocks its key
* Real: YES. Severity as measured: MED (one failed best-order recompute of an asset blocked every later recompute of that asset until the failed job was removed; removeOnFail: 5 keeps the first 5 failed jobs).
* Red: `red/X11-red.txt` (unit with Bull's job-id rules modelled, 2/3 fail), `red/WF-dbtests-red.txt` (real Bull + Redis on stack B: second run never happens).
* Fix by class: new `apps/server/src/core/bull-queue/enqueue-unique.ts` - THE way to queue under a fixed job id: pending (waiting/delayed/paused) -> nothing; active -> 'skip' or 'requeue' (after it settles, completed OR failed); completed/failed/stuck -> `job.remove()` then add; adds with `UNIQUE_JOB_OPTIONS` {removeOnComplete: true, removeOnFail: true}. `OrderQueueService.updateAssetBestOrder` uses it ('requeue'); `CacheOrQueue` uses it ('skip'). `bull-queue.module.ts` defaults of Order and BiruStore queues -> `QUEUE_DEFAULT_JOB_OPTIONS` (= UNIQUE_JOB_OPTIONS).
* Audit of every producer: OrderQueueService (fixed jobId + finished() on failed job + removeOnFail 5: BROKEN), CacheOrQueue (fixed jobId, removeOnFail true: OK except jobs kept by older options), BiruStore queue (defaults removeOnFail 5; no producer, no consumer). No other `.add(` on a Bull queue in apps/server/src.
* Guard: `core/bull-queue/unique-jobs.spec.ts`: `jobId:` only in enqueue-unique.ts; `.finished(` only there; `removeOnFail/removeOnComplete` never other than `true`; module defaults == UNIQUE_JOB_OPTIONS. First run (on the original files): `red/X11-guard-first-run.txt` - order-queue.service.ts jobId + finished(), module removeOnFail: 5 (x2), cache-or-queue jobId.
* Tests: new `queue/order-queue.spec.ts`, `unique-jobs.spec.ts`, `unique-jobs.dbtest.ts` (real Bull, prefix LootexQueueTest, obliterated after), test helper `fake-bull-queue.ts`; `refresh-queue.spec.ts` new case "stored failed refresh job of the key is replaced".
* EDITED existing test `refresh-queue.spec.ts`: its fake queue got `getJob: async () => null` (CacheOrQueue now looks the id up first); `hitWithoutLock` records writes.
* Static write check now sees `enqueueUnique -> job.remove` under 4 GETs: handoff H2 (REFRESH_DELETES entry + handler-writes expectation) - applied by coordinator when I last ran. H2b (explore-queue.spec fake needs getJob) OPEN.

## X12 + class 9: optional providers
* Decision: keep all three (Alchemy, Moralis, NFTScan): all reachable via GatewayService when a key is set (Moralis alone answers holders / collection stats / contract metadata), so not "unused"; fixed + covered instead.
* Real: YES, all four sub-claims. Severity as measured: LOW-MED (only with a provider key configured). Moralis key in Redis key names (`moralis_used_count:<key>_...`): confirmed. `items.push(tmpNFTs)`: confirmed (array of arrays, nftLimit counted pages). Gateway: 4 reads (get1155BalanceOf, getNftsByTokenIdsByContractOnChain, getNftByTokenIdByContractOnChain, getContractOwnerOnChain) threw TypeError on an unknown chain; 2 others (getContractInfoOnChain, getOwnersByTokenOnChain) already threw a plain Error with "chain: undefined". Extra findings: Moralis/NFTScan 429 branch was dead and errors embedded `JSON.stringify(response.request)`; NFTScan returned null -> callers TypeError; unsupported chain produced `chain=undefined` / `https://undefined.nftscan.com` / `https://.g.alchemy.com` URLs; `.env.example` MORAILS_URL example is wrong (handoff H3).
* Red: `red/X12-red.txt` (16 of 19 fail on the original files).
* Fix: new `core/third-party-api/gateway/provider-fetch.ts` (`providerGet`: only 429 retried, any failure thrown as "<Provider> answered HTTP <status>" / "request failed: <code>" - no URL path, no headers; `keyTag` digest for key names; `requireChain`; `nextPageSize`). Moralis (flat paginate helper, nftLimit exact, hashed counter key, backup key on 429, encodeURIComponent of path parts), NFTScan (providerGet, NFTSCAN_URL override, nftLimit exact), Alchemy (providerGet, baseUrl with requireChain, nftLimit exact, no `return undefined`), GatewayService (every on-chain read resolves via `getRpcChain`, message "chain <id> is not supported").
* Guard: `provider-clients.spec.ts` class-9 section: no httpService.get / firstValueFrom / fetch( / axios. in third-party-api outside provider-fetch.ts (rpc/ excluded); every `extends BaseNftApi` provider is in this spec.
* Tests: `gateway/provider-clients.spec.ts` (real local HTTP server + real HttpService/axios; 19 tests). Existing `alchemy-fetch.spec.ts`, `gateway-log-redact.spec.ts` pass unchanged.
* New env var: `NFTSCAN_URL` (optional) -> handoff H3 for .env.example. Lint: provider-fetch.ts needs the R8 exception (handoff H1; applied by the coordinator when I last ran).

## X19 Redis memory
* Real: YES (no maxmemory; CacheOrQueue wrote its lock before the capacity check). Severity as measured: LOW (cached answers already all carry TTLs; growth is distinct cached answers within their TTL).
* Reasoning (decision): lock keys DO carry TTLs (runExclusive `SET NX EX` + renew, `setIfAbsent` EX, sign-in nonces via setCache TTL), so any `volatile-*` policy on the shared instance can evict a lock; `allkeys-*` can evict Bull job data. Throttler is in-memory (not Redis). A per-DB-index split does not help (maxmemory is per instance). Chosen: `maxmemory` + `noeviction` on the one instance (bounded, nothing evictable; at the limit writes fail loudly, cached answers expire on their TTLs); GETs with a cached answer keep answering (refresh is best effort, logged). Separate evictable cache instance documented as next step (handoff H5) - needs CacheService (not WF's).
* Red: `red/X19-red.txt` (refresh-queue.spec on the original CacheOrQueue: lock written when full, OOM on add fails the GET, failed job blocks the key).
* Fix: `docker-compose.yml` redis: `REDIS_MAXMEMORY` (default 256mb, validated) -> `maxmemory`, `maxmemory-policy noeviction`; requirepass now appended (`>>`). `cache-or-queue.decorator.ts`: capacity check BEFORE the lock; refresh wrapped in try/catch + warn. Verified config in a throwaway redis:7-alpine: `red/X19-redis-config-green.txt` (maxmemory 268435456, noeviction; bad value refused).
* Tests (refresh-queue.spec.ts): full queue writes no lock; miss path and WaitAndCache store with TTL > 0; Bull add refused (OOM) still serves the cached answer.
* Prod profile: handoff H4 to WE. .env.example: H3.

## New product-owner questions
None.

## Checks I ran after my last change
* `pnpm --filter @lootex-core/server check-types` (as `pnpm check-types` in apps/server): 0 errors in my areas; 12 errors elsewhere at one point (other workers' in-flight castable/order-state renames), none from my files.
* `pnpm lint` (apps/server): errors only in api/v3/order/order.service.ts, core/dao/poller-dead-letter-dao.ts, core/order-state/order-state.service.ts (not mine). `npx eslint --max-warnings 0` on core/bull-queue, tasks/order-sync, core/third-party-api: clean.
* Targeted unit: `pnpm test -- order.sync order-queue unique-jobs refresh-queue provider-clients alchemy-fetch gateway-log-redact` -> 12 suites, 61 tests passed (`red/WF-unit-green.txt`).
* Full server unit suite `pnpm test`: 129 passed / 5 failed suites (1441 / 34 tests). Failures: explore-queue.spec (mine via CacheOrQueue -> handoff H2b, one-line fake fix), route-matrix.spec (fixture out of date), trait.service.spec, pagination-defaults.spec, backfill_smart.spec (other workers' in-flight changes; none touch my files).
* DB tests on stack B under lock: `E2E_PROJECT=lootex-e2e-b ... e2e/run.sh db-test "order-sync-started|unique-jobs"` -> 2 suites, 4 tests passed (`red/WF-dbtests-green.txt`); same against the original code: 2 failed (`red/WF-dbtests-red.txt`). Lock released. Stack B left up (WD owns it).
* Not run: scripts/verify.sh (coordinator), e2e scenarios.

STATUS: DONE
