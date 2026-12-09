# W3 handoffs (round 8) — edits in files W3 does not own

Each item: file, exact old text, exact new text, why. Ordered by urgency:
H1/H2 make two unit suites red until applied (a new route).

## H1 — `verification/public-endpoints.md` (new operator route, Z5 / A4)

Why: `public-endpoints.spec.ts` fails ("every route in the code is listed")
on `GET api/v3/operator/startup-jobs` (new, `apps/server/src/core/startup-jobs/startup-jobs.controller.ts`,
registered in `tasks/order-sync/order.sync.module.ts`).

Old (the dead-letters row, keep it):
```
| GET | `api/v3/orders/event-poller/dead-letters` | yes (operator token) | operator | nothing; 404 unless OPERATOR_TOKEN is set, then 401 without it in `X-Operator-Token` (S19) | at most 500 rows; payloads omitted, URLs redacted | n/a (operator token): ≤ 500 rows |
```
New (that row, then a new row right after it):
```
| GET | `api/v3/orders/event-poller/dead-letters` | yes (operator token) | operator | nothing; 404 unless OPERATOR_TOKEN is set, then 401 without it in `X-Operator-Token` (S19) | at most 500 rows; payloads omitted, URLs redacted | n/a (operator token): ≤ 500 rows |
| GET | `api/v3/operator/startup-jobs` | yes (operator token) | operator | nothing; 404 unless OPERATOR_TOKEN is set, then 401 without it in `X-Operator-Token` (S19). The start-up jobs (review 8 Z5, class rule A4): one row per job of `startup_job` (state, attempts, last run's progress counts, start / end, runner host:pid, last error cut to 500 chars with URLs removed) and the count of deferred signed item order searches | no parameter; one row per start-up job (7) | n/a (operator token): 2 SELECTs (`startup_job`, `order_signed_item_deferral` count), no Redis, no RPC |
```
If W? (A3) added per-outage latency columns to this table, the values for
this row: state Redis down / cache Redis down / RPC down / RPC lagging — no
effect (Postgres only); Postgres down — the global DB failure answer.

## H2 — `e2e/fixtures/route-matrix.json` (same route)

Why: `route-matrix.spec.ts` "e2e/fixtures/route-matrix.json is up to date".
Regenerate with `UPDATE_ROUTE_MATRIX=1 pnpm --filter @lootex-core/server test -- route-matrix`
(preferred), or insert this entry before the `"key": "GET api/v3/orders"` entry:
```json
    {
      "key": "GET api/v3/operator/startup-jobs",
      "verb": "GET",
      "path": "api/v3/operator/startup-jobs",
      "guarded": true,
      "safety": "read-only",
      "handler": "StartupJobsController.getStartupJobs",
      "fields": [],
      "bodyIsList": false
    },
```
e2e 27 drives public routes only; this one is guarded and has no field.

## H3 — `specs/run-tlc.sh` (new configs and guards, Z5)

Why: the default run must include the two new configs (they HOLD now) and
`--as-found` must know the two new guards.

Old:
```
ALL_GUARDS='{"statechart", ... "logDriven", "offerNeedsIndex", "serveNeedsIndex", "conflictSafe"}'
```
(literally the line ending `"logDriven", "offerNeedsIndex", "serveNeedsIndex", "conflictSafe"}'`)
New: the same line ending `"logDriven", "offerNeedsIndex", "serveNeedsIndex", "conflictSafe", "retryOnTimer", "retryDeferred"}'`

Old:
```
        SignedOrderRepair.cfg SignedOrderRepair.share.cfg SignedOrderRepair.live.cfg)
```
New:
```
        SignedOrderRepair.cfg SignedOrderRepair.share.cfg SignedOrderRepair.live.cfg
        SignedOrderRepair.restart.cfg SignedOrderRepair.restart.live.cfg)
```
`specs/expected-violations.txt` does not change (both new configs: every
property HELD; evidence `green/Z5-tlc-now.txt`).

## H4 — `specs/README.md` (model docs)

Old:
```
The start-up signed item order repair on two replicas, one crash anywhere, the
share-abort, and what the API offers / serves for filling. R1–R4, L1, L2; as
found `logDriven`, `offerNeedsIndex`, `serveNeedsIndex`, `conflictSafe`.

| config | scenario |
|---|---|
| `SignedOrderRepair.cfg` / `.share.cfg` / `.live.cfg` | repair: two replicas, one crash anywhere, share-abort; safety R1–R4, liveness L1, L2 |
```
New:
```
The start-up signed item order repair on two replicas, one crash anywhere, the
share-abort, and what the API offers / serves for filling. R1–R5, L1–L3; as
found `logDriven`, `offerNeedsIndex`, `serveNeedsIndex`, `conflictSafe`,
`retryOnTimer`, `retryDeferred`. Review 8 Z5 (`WithLock = TRUE`): the step's
job lock with its TTL (a crashed holder's lock stays until it expires), a
Redis failure on taking it, a deferred search, and per process start the
need for a completed run (class rule A4: start-up steps are jobs).

| config | scenario |
|---|---|
| `SignedOrderRepair.cfg` / `.share.cfg` / `.live.cfg` | repair: two replicas, one crash anywhere, share-abort; safety R1–R4, liveness L1, L2 |
| `SignedOrderRepair.restart.cfg` / `.restart.live.cfg` | Z5: the same under the job lock: a crash mid-step leaves the lock, the restart comes within its TTL, one Redis failure on the lock, one deferred search; R1–R5, L1–L3 |
```
And in the guard table, after the `checkBeforeWrite` row:
```
| `retryOnTimer` | (`SignedOrderRepair`, review 8 Z5) a start that found the step's job lock held (or could not take it: Redis error) skipped the repair, the hash check and the sweep until the next process start (`R5_StepNeverSkipped` in `.restart.cfg`; `L2`, `L3` in `.restart.live.cfg`) |
| `retryDeferred` | (`SignedOrderRepair`, review 8 Z5) a deferred search (time box) was looked at again only at the next start (`L2` in `SignedOrderRepair.restart.live.cfg`) |
```

## H5 — `verification/invariants.md` (S51 and a new row)

S51: in the cell beginning `(review 7 Y2 / Y5) **Signed item order known before offering.**`
Old: `MODEL: \`specs/SignedOrderRepair.tla\` R1–R4, L1, L2 (as found \`logDriven\`, \`offerNeedsIndex\`, \`serveNeedsIndex\`, \`conflictSafe\`).`
New: `MODEL: \`specs/SignedOrderRepair.tla\` R1–R5, L1–L3 (as found \`logDriven\`, \`offerNeedsIndex\`, \`serveNeedsIndex\`, \`conflictSafe\`, \`retryOnTimer\`, \`retryDeferred\`).`

New row (next free S number, after the last one):
```
| S<next> | (review 8 Z5, class rule A4) **Start-up steps are jobs.** Every start-up step (signed item order repair, signed order hash check, shape sweep, collection offer targets, quarantined orders, counter check, refused creator fee recipients) is retried every 30 s until a run of it that started after this process's start has completed (here or on another replica), whatever stopped it: its job lock held (a crashed process's lock until its TTL; logged at info), the lock not taken because the state store failed (logged at ERROR), the step failing, or the step incomplete (a deferred order; a purge the cache store did not take). Progress is persisted (`startup_job`), each change logged with the marker `STARTUP_JOB <name> state=…`; a deferred order has a row with its attempt count (`order_signed_item_deferral`) and an error `STARTUP_JOB_ALERT` after 5. A repaired order's derived best-order pointers are recomputed (`refreshDerived`, log column `derived_refreshed`: restart-safe; Z9). | CODE: `core/startup-jobs/startup-job-runner.ts`, `OrderShapeSweepService.startupJobs`, `configuration/marketplace-contracts.ts` `creatorFeeRecipientJob`, `core/order-shape/signed-order-repair.ts`; migration 202612080130; operator view `GET api/v3/operator/startup-jobs`. MODEL: `specs/SignedOrderRepair.tla` R5, L3 (`.restart.cfg`, `.restart.live.cfg`; as found `retryOnTimer`, `retryDeferred`). TEST: `startup-job-runner.dbtest.ts`, `signed-order-repair.dbtest.ts` (Z5, Z9), `order-shape-sweep.bootstrap.spec.ts`, e2e `35-startup-jobs.test.ts` (kill -9 mid-repair, restart within the TTL), `scripts/upgrade-test.sh` (7 jobs done; best-order pointers after the repair) | `SignedOrderRepair!R5_StepNeverSkipped`, `L3_StepEventuallyCompletes` |
```

## H6 — `verification/statechart-order.md` row T13e

Old (inside the T13e row): `A replica that finds the lock held skips this step, the hash check and the shape sweep.`
New: `A replica that finds the lock held (or can not take it: Redis error) retries every 30 s until a run that started after its own start has completed (review 8 Z5, class rule A4: core/startup-jobs); the hash check and the shape sweep run after the repair.`
Also in the same row: `start of the API, every start until done` stays correct.

## H7 — `verification/decisions.md` (implementer choices, not product decisions)

Append to the "Decisions 58 / 60 as implemented" paragraph:
`Review 8 Z13 (implementer's choice): switching the fee off (or to 0) is accepted while the STORED recipient is refused, also when a full-form body sends that stored address back unchanged; a different refused address is still refused, fee on or off. The start-up step purges the cached asset / collection answers when it switched a fee off (one helper for every writer of the fee columns, \`purgeCollectionFeeAnswers\`).`
And (Z5): `Review 8 Z5 (implementer's choice): a deferred signed item order search is retried by the start-up job; after 5 deferrals it is logged once at ERROR (\`STARTUP_JOB_ALERT\`), not retried again by that process, tried once more at each later start; it is NOT invalidated (it stays not offered and not served). Whether such an order should be invalidated after N attempts is a product question (open).`

## H8 — W1, `common/cache/response-cache.service.ts` (optional, for a stricter Z13 purge)

`delByPattern` swallows a SCAN / DEL failure and returns the count so far;
`purgeCollectionFeeAnswers` can only ask `healthCheck()` afterwards, which
misses a store that failed during the purge and answers again a moment
later. Request: a method that reports failure, e.g.
```ts
  /** like delByPattern, but rejects when the store failed (callers that must not lose a purge) */
  async delByPatternOrThrow(pattern: string): Promise<number> { ...same loop without the catch... }
```
or make `delByPattern` return `{ deleted, ok }`. When it exists, W3's
`api/v3/collection/collection-fee-cache.ts` should use it instead of the
`healthCheck()` probe. Not blocking.

## H9 — new e2e scenario file (coordinator to accept or move)

`e2e/tests/35-startup-jobs.test.ts` is a NEW file outside W3's list (the
assignment asks for an e2e-level kill/restart test). Number 35 chosen to
avoid collisions; renumber if another worker took it. It restarts and kills
`backend-api` of the stack it runs on (with `docker compose kill/start`),
seeds 40 CLOSED legacy orders and deletes them afterwards.

## H10 — README.md / README.CHINESE.md text

See notes `W3.md`, section "README text for the coordinator".
