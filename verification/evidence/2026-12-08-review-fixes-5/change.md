# Review fixes 5 (V1–V20 of the fifth independent review, GAP 1 and GAP 2, orchestrator defaults 44–53)

Work was split among seven workers with disjoint files, plus the coordinator: WA (order state, pollers, TLA+: V1, V5, V9, quarantine invalidation, V10 sweep half), WB (log redaction, request size bounds, linear-time tests: V2, V4, V16, GAP 2), WC (legacy-on-live-chain e2e: GAP 1c), WD (client-contract test, DTOs: V3, V14, GAP 1a, default 52), WE (client, browser flows: V15, V20, GAP 1b, defaults 46 / 47 / 49 client), WF (migrations, upgrade test, CI, prod profile: V6, V7, V8, V10 entity half, V11, V17, V18, defaults 50 / 51 / 53), WG (V12, V13, V19, default 49 server). Each worker's record: `notes/W*.md` (per finding: real? red? fix, tests, existing tests edited, questions), `notes/W*-handoff.md` (requests for files the worker did not own; `notes/COORD.md` says who applied them). Red / green output per finding: `red/` (concatenated in `red-then-green.txt`). TLC counterexamples of the old behaviour: `red/V1-tlc-red*/`, `red/V5-tlc-red/`, `red/V9-tlc-red/`.

Parallel e2e stacks: `e2e/run.sh` takes `E2E_PROJECT` (compose project; the default stays `lootex-e2e`), so three stacks ran side by side during the work. Only the final verify's stack counts as evidence.

## What changed and why

| id | real? | red seen | fix (where) | tests |
|---|---|---|---|---|
| V1 | yes (pre-change code: NFT poller stuck at the transfer block retrying "the RPC node answered counter 0, the order was signed with 1.5" as transient) | yes: TLC (`counterAhead`: S5/S6/S6b, `L_PollersReachHead` violated; `isolateReval`: `L_SideStuckDoesNotStall` violated), unit 6 of 9, e2e 28 on the pre-change stack (the run was interrupted by a rebuild after the stall was logged — see "not done") | counter ahead converges by block time: re-read at a node's head pinned to that block; ≥ `COUNTER_SETTLE_SECONDS` (120 s) after `created_at` and still lower → invalidated (T9 / T13d); non-canonical counter → invalidated without a read; start-up check per maker. Side re-derivations isolated per order, failures recorded as `order-revalidate` dead letters through the poller round's sink (`common/utils/side-failures.ts`), retried each Seaport round; outside a poller only logged | `counter-ahead.review5.spec.ts`, `order-state.review5.dbtest.ts`, e2e `28-legacy-live-chain`, TLC `OrderLifecycle.ahead*.cfg`, `PollerProgress.sidestuck*.cfg` |
| V2 | yes (128 KB of `a.a.a.` = 4 s per pass; on the stack a concurrent `/health` got no answer in 20 s) | yes (unit 6 failing, e2e 29 4 failing) | linear redactor (`mapUrls` scanner, manual credential scan, clip before redaction), redaction ONCE per line at the sink, line cap 64 KB; request size bounds as the first middleware (`common/validators/request-bounds.ts`), body limit 1 MB → 256 KB, constant 413 / 431 / 400 bodies; validation messages quote ≤ 40 chars of a key, ≤ 20 messages; coordinator: `core/exception/redact.ts` `publicMessage` linear, `looksUpstream` bounded; WA: `poller-retry.ts` `redactUrls` linear | `v2-redact-linear-time.spec.ts`, `gap2-linear-time.spec.ts`, e2e `29-size-bounds` |
| V3 | yes (`priceMin=0.5` → 400) | yes (contract test, browser flow, unit with old validator) | one price definition `common/validators/price-field.ts` used by order and explore DTOs; client normalises typed prices | `request-price-fields.spec.ts` (guard: every `price*` request field uses it), e2e 30, browser `collection-controls.spec.ts` |
| V4 | yes (16 of 29 corpus cases) | yes | values redacted to closing quote / line end, userinfo cut at the last `@`, JWT / Bearer / PEM / mnemonic anywhere | `v4-credential-corpus.spec.ts` |
| V5 | yes (re-mined cancel lost its row) | yes (dbtest: 0 rows; TLC S9a) | `createCancelledOrderHistory` moves the CANCEL row to the new log index | `order-cancel-remined.review5.dbtest.ts`, TLC `PollerProgress.reorgcancel*.cfg` |
| V6 | yes by reading (HEAD == baseline today, so no failing run possible) | no (explained) | baseline pinned to `7791f4c4c3d7`, fails clearly when absent | upgrade-test check "baseline (7791f4c4c3d7) migrations applied" |
| V7 | yes | yes (leg fails with the convergence step disabled) | pre-edit texts recovered from the round-4 tree copy → `scripts/upgrade-test/applied-before-edit/`; second leg old → new vs direct: identical `pg_dump --schema-only` and rows; Down→Up round trip | upgrade-test |
| V8 | yes | yes (old TLC gate passed an empty summary; RPC-skip path) | CI runs `scripts/verify.sh --label ci`; actions pinned by SHA; stages `fork-rpc` (unreachable RPC fails), `prove-rules`, `ci-workflow` (guard); `tlc_gate` fails on an empty summary | stage `ci-workflow` |
| V9 | yes | yes (unit 2 of 3; TLC `L5b_NoEffectAfterStop`) | run signal in AsyncLocalStorage; `assertRunActive()` before every handler write | `run-exclusive.v9.review5.spec.ts`, guard `run-guard.review5.spec.ts`, TLC JobLock L5b |
| V10 | yes (second save / `validate:false` of a dedupe loser → unique violation, 500) | yes (5 of 5; hook skip removed: 9 fail) | hooks canonicalise only written attributes; `legacyQuarantined` mapped on 7 entities and never written by the app; sweep never unmarks; trigger keeps quarantined orders hidden (0051); offerable definition excludes quarantined rows | `canonical-address.spec.ts`, `order-state.review5.dbtest.ts` "V10", upgrade-test |
| V11 | yes, all parts (also seen live in e2e 28: shortened salt refused by the purchase modal) | yes | 0043: no abort on ETH/SOL wallet collision, no `updated_at` bump, no report of default `'eth'`, CHECKs NOT VALID; new 0052 validates each in its own transaction; new 0051 pads 1–63-digit hex salts to 64; 0042 Down re-creates 0020's CHECKs | upgrade-test (44 checks), e2e 28 "V11" leg |
| V12 | yes | yes | Lax only when certainly same-site; sibling hosts undecided → production boot refuses without `AUTH_COOKIE_SAMESITE` | `cookie-site.spec.ts`, `auth.decorator.spec.ts` |
| V13 | yes | yes | refresh queue capped at 500 waiting jobs per queue, job id = cache key; `@JobWrites` runs Bull jobs under the read-only guard | `refresh-queue.spec.ts` (guard: every `@Process` declares its writes; first run found 5) |
| V14 | yes | yes (2 of 3) | both `ParseArrayPipe`s use `REQUEST_VALIDATION_OPTIONS` | `route-matrix-list-bodies.spec.ts` |
| V15 | yes (modal pre-filled every unit; cart float total rounded 2 × 1e-8 to 0) | yes (unit) | default 1 unit; "/ unit" label on ERC-1155 prices; exact cart total | `quantity.test.ts`, `checkout.test.ts`, browser `review5-trade-defaults` "V15" |
| V16 | yes | yes (6 failing) | path kept for ipfs / ar / metadata hosts; dropped for service / RPC hosts and key-like segments | `v16-url-paths.spec.ts`, e2e 23 |
| V17 | yes (all 5 old expressions pass with the project down) | yes | exec success required; bounded refusal boots | prod-profile (62 / 0) |
| V18 | yes | yes | `--frozen-lockfile`; `${PUBLIC_API_BASE_URL:?}`; backfill exits 1 | `backfill_smart.spec.ts`, prod-profile |
| V19 | yes (also: the window could never pass one second holding > 500 items) | yes | started-orders cursor persisted (migration 202612080070, keyset on start time + id) | `order.sync.started.spec.ts`, `order-sync-started.dbtest.ts` |
| V20 | yes (PUT 400 with a stored `http://` logo) | yes (unit) | dialog sends only the three fee fields | `creator-fee-form.test.ts`, browser "V20" |
| own-C1 (coordinator, found by e2e 27 on a worker stack) | yes: `POST orders` of an order naming no stored asset ran `in ()` → SQL syntax error in the background | yes (e2e 27 44/45 on stack B) | `updateCollectionTotalByAssets` returns on an empty list | e2e 27 45/45 |
| own-C2 (coordinator, found by the first full verify) | test bug: the new V20 browser flow read the stored logo as `coalesce(...)`; after the e2e suite it is `''`, which the `sql` helper drops → TypeError | yes (verify browser stage, and reproduced: full e2e then browser) | flow reads `quote_nullable(...)` and restores the literal | browser suite 10 / 10 after the full e2e |
| decision 49 server (WG H6, coordinator) | yes (non-wrapped currency accepted as creator fee recipient) | yes (dbtest) | `CollectionDao.forbiddenFeeRecipients` uses every currency contract | `collection-fee-deny.dbtest.ts` |

## What each new guard found when first switched on

* **Client-contract test (GAP 1a; `apps/client/src/api-contract/client-requests.ts`, e2e 30, stale-check `client-requests.test.ts`)** — first run 36 of 130 samples failed: V3 (every decimal price filter); `page` / `limit` required by the server but optional in the SDK; order sorts `per_price` / `platformType` refused; SDK parameters the server refuses (order list ×3, explore `contractAddress`, personal collections `tradingDays` / `isSimple` and a `walletAddress` behind `@ts-ignore`, update-profile `externalLinks`); three documented non-2xx answers; one 429 when the file ran twice back to back.
* **Collection-controls browser flow (GAP 1b)** — `priceMin=0.5` and `priceMax=1.5` → 400 (V3); every sort, status, trait, search and infinite scroll passed; its own flake (a sort equal to the default sends no request) fixed.
* **Legacy-on-live-chain e2e (GAP 1c, e2e 28)** — V1 (NFT poller stalled at the transfer block); V11 live (a salt shortened by 0042 makes the listing unbuyable); 0043 no longer reports the `'eth'` owner; its first seed left 18 CHECKs NOT VALID (repaired at once; the helper now validates).
* **Linear-time tests (GAP 2)** — redactor (V2: quadratic URL pattern, `\s*\s*` after `password=`, JWT scheme), `likeLiteral` 923 ms on 2 MB of `%` (fixed); validators, query parser, order shape (server and client), `safe-url`, keyword search: already linear. Coordinator follow-ups from the same class: `poller-retry.ts` `redactUrls`, `core/exception/redact.ts` `publicMessage` / `looksUpstream`.
* Others: `ci-workflow` stage (the old workflow: tag-pinned actions, `E2E_DISABLED`); `@JobWrites` guard (5 handlers undeclared); entity-hook guard (contract, collection, asset-as-eth-account lowercased in their own hooks); upgrade-test "no kept open order is refused by the start-up sweep" (orders 13 / 14, short salts); `request-price-fields` guard (none offending on the fixed tree); `run-guard` (none).

## Product-owner defaults (decisions.md 44–53)
All recorded as **orchestrator default, NOT yet confirmed by product owner**: counter ahead → invalidated, one order never stalls a poller (44); migration-quarantined orders invalidated at start (45); better price needs no acceptance (46); ERC-1155 transfer quantity (47); ERC-1155 purchase default 1, unit price labelled (48); fee-recipient deny-list covers every currency contract (49); lowercase collisions: earliest kept, others flagged, never merged — **the code did NOT do this before** (0043 kept the lowercase-spelled row); now it does, and 0051 converges databases that ran the old 0043 (50); verified-by-default collections **not reset** — they cannot be told apart from provider-confirmed ones (51); client drops unknown keys, API keeps 400 (52); editing applied migrations accepted with the two-path leg (53). Also V12 appended to decision 32.

## Migrations, dependencies, configuration
* New migrations: `202612080051_legacy_quarantine_review5.sql` (salt padding, quarantined orders always hidden, duplicate convergence), `202612080052_address_checks_validate.sql` (`NO TRANSACTION`, validates 0043's CHECKs one by one), `202612080070_order_sync_cursor.sql` (table + index). Edited already-applied: `202612080043_address_canonical.sql` (review-4 text kept in `scripts/upgrade-test/applied-before-edit/`, covered by the two-path leg) and the Down of 0042.
* Dependencies: none added or removed.
* Configuration: production requires `PUBLIC_API_BASE_URL` (compose) and, for sibling-subdomain deployments, `AUTH_COOKIE_SAMESITE`; JSON body limit 256 KB; test-only `UPGRADE_TEST_TWO_PATH`, `PRODCHECK_REFUSE_TIMEOUT`, `E2E_PROJECT`. Constant (not an env var): `COUNTER_SETTLE_SECONDS` = 120.

## Invariants touched
S43 (counter ahead converges), S44 (one order never stalls a poller), S45 (quarantined invalidated / never unmarked), S46 (no write after stop); S9a (one cancel row per re-mined cancel), S29 / L5b, S35 (disclosure: bounded echo), S37 (canonical addresses, earliest kept), S38 (migrations), S39 (public request bounds).

## Transitions / model changed
* Statechart: T9 counter-ahead branch and side-re-derivation isolation, T13c (quarantined → invalidated at start), T13d (counter-ahead start-up check).
* TLA+: `OrderLifecycle` (`AheadBudget`, guard `counterAhead`, `S6b`, `L_PollersReachHead`; `OrderLifecycle.ahead*.cfg`), `PollerProgress` (`SideStuck`, `CancelBlocks`, guards `isolateReval`, `cancelLogIndex`; `S7h`, `L_SideStuckDoesNotStall`, S9a for cancels; `sidestuck*`, `reorgcancel*` cfgs), `JobLock` (`abortInHandlers`, `L5b_NoEffectAfterStop`). Each new guard set back to the old behaviour gives the violation listed above.
* TLC: 226 held, 2 violated = the 2 of `specs/expected-violations.txt` (unchanged; was 186 / 2 before this round). Counterexamples of the old behaviour: `red/V1-tlc-red*/`, `red/V5-tlc-red/`, `red/V9-tlc-red/`.

## What I ran (after the last change)
| check | command | result | log |
|---|---|---|---|
| everything | `scripts/verify.sh --browser --label review-fixes-5` | **passed**, all 16 stages: lint 424 + 312 files, types, ci-workflow, prove-rules 45 / 45, unit 1274 server + 401 client, TLC 226 held / 2 expected, fork-rpc, 134 DB tests, 316 e2e, 10 browser flows, upgrade test 44 / 0 (67 report rows), prod-profile 62 / 0 | summary.md |
| e2e 23 stability | `e2e/run.sh test tests/23-error-disclosure.test.ts` five times in a row on one stack | 5 of 5 passed (6 / 6 each) | red/stability-e2e23-x5.txt |
| e2e 28 stability | `e2e/run.sh test tests/28-legacy-live-chain.test.ts` five times in a row on the same stack | 5 of 5 passed (9 / 9 each) | red/stability-e2e28-x5.txt |
| normal stack | `docker compose up -d --force-recreate` on the existing dev DB | 202612080051, 0052, 0070 applied (now 202612080070); 0 quarantine rows, 0 NOT VALID constraints; API 200, frontend 200, 0 restarts; sweep dry-run 0 failing | normal-stack.log |

The two stability loops ran on the coordinator's stack after the last code change and before the final verify; after them nothing changed except this folder. The dev DB ran the earlier texts of 0084 / 0010 / 0020 (applied 2026-12-07 08:41 and 18:32 UTC) and of 0043 (20:52 UTC) — `normal-stack.log` "before" — and converged through 0051 / 0052 (0 rows reported there: it holds no legacy rows).

## What I did NOT run, and why / not done
* **V1 e2e red on the pre-change code is partial:** WC's run on the pre-change stack logged the NFT poller stuck at the transfer block retrying the counter-ahead order as transient, but another worker rebuilt the stack 2 minutes into the run, so there is no complete red e2e run (`red/GAP1c-red.txt` says so). The V1 red is TLC and the unit test (6 of 9). No DB-level red for V1 either (the scratch copy of the old code could not reach the DB).
* **V6:** no failing run possible (HEAD is still the baseline commit).
* **Default 52 (client drops unknown keys):** not seen red — the old builder was inline in a component.
* **Browser flows for V15, V20, defaults 46 / 47:** written after the fixes; their red is the unit tests.
* **Startup invalidations (decisions 44, 45) on the normal stack:** the dev DB has no open orders, so the logs show nothing to do; they are exercised by e2e 28 and the DB tests.
* **0043 downtime** is documented, not measured on a production-sized database.
* **Versions of 0010 / 0020 that existed for a few minutes during review 3** were not recovered; the two-path leg uses the round-4 texts.
* **WE handoff 2** (aria-labels on the grid / list view tabs so the browser flow covers list view): not done.
* Collections whose stored creator-fee recipient is now on the deny-list keep being charged (operator query in README); not changed.

## Existing tests edited (and why)
* `apps/server/src/api/v3/auth/auth.decorator.spec.ts` (coordinator, WG H1): the sibling-subdomain test asserted the V12 guess (Lax); now None unless `AUTH_COOKIE_SAMESITE=lax`; one title renamed.
* `apps/server/src/core/exception/all-exception.filter.spec.ts` (coordinator, WB H1): the URL test spies the logger before its sink; it now runs the logged text through `redactText` (redaction happens once, at the sink); renamed.
* `apps/server/src/core/order-state/counter-lag.review4.spec.ts` (WA): mocks `getCounterAtHead`; an unsettled lower read stays transient.
* `apps/client/src/features/purchase/quantity.test.ts` (WE): "buys everything available" (the V15 hazard) → "buys one unit".
* `apps/client/src/sdk/order/trade-intent-shown.test.ts` (WE): result includes `needsAcceptance: true`.
* `scripts/upgrade-test.sh` and fixtures (WF): duplicate check expects earliest-created (default 50); expiry check accepts `invalidated` for 3 quarantined past-due orders (start-up invalidation runs first); seed rows added; expected report 55 → 67 rows.
* `e2e/tests/23-error-disclosure.test.ts`, `e2e/helpers/harness.ts`, `e2e/helpers/hostile.ts` (coordinator): container / project names from `E2E_PROJECT` (default unchanged); harness `perPrice` sort key without the cast.
* `e2e/browser/review5-trade-defaults.spec.ts` (coordinator, own-C2; new this round).
* `e2e/helpers/legacy-seed.ts` (coordinator; new this round): also runs 0051's Up, as every upgrade does after 0042.
* `canonical-address.spec.ts` (WF): tests appended only. `e2e/fixtures/route-matrix.json` regenerated (WD: only the explore price validators changed).

## Open questions raised (do not resolve here)
In the final report and `notes/W*.md`.
