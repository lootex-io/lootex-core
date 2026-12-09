# Review fixes 3 (T1–T18 of the third independent review, the classes behind them, seven product-owner decisions)

Work was split among six workers with disjoint files (W1 SQL / collection / asset / explore / account / wallet / DAOs; W2 order service, order state, order-dao, sweep; W3 pollers, locks, TLA+ models, statecharts; W4 read-only guard, public-endpoints; W5 client SDK, order shape, fees; W6 error filter, guards, configuration, compose, auth) plus a docs worker (W7) and the coordinator. Each worker's record: `notes/W*.md` (per finding: real? red? fix, tests), `notes/W*-handoff.md` (requests applied by the owner or the coordinator). Per-finding red/green output: `red/<id>.txt`, concatenated in `red-then-green.txt`. TLC counterexamples found on the way: `tlc/`.

## What changed and why

| id | real? | red seen | fix (where) | tests |
|---|---|---|---|---|
| T1 | partly: the `'` breakout did not reproduce (the package doubles `'`, correct with standard_conforming_strings on); empty keywords → 500 with the DB error and SQL in the body, NUL → 500, `\ % _` acted as wildcards | yes (dbtest, e2e 21 on the baseline stack) | keyword search built from Sequelize structures, no SQL text (`collection-keyword-search.ts`); `escape-sql-string` removed (package.json, lockfile); R7 allows only `sqlParam`; `standard_conforming_strings=on` pinned on the connection | `collection-keyword-search.dbtest.ts`, e2e `21-hostile-input` |
| T2 | yes | yes (filter spec 16/19 red; e2e 23: 38 violations) | one global filter `core/exception/all-exception.filter.ts` (code, generic message, correlation id + header; 4xx of body-parser keep status; detail logged, URLs cut to host); `event-poller/status` returns safe fields; 40 `HttpException(err.message)` sites removed; lint rule `apps/server/eslint/error-disclosure.cjs` | filter spec, `order.sync-redact.spec.ts`, e2e `23-error-disclosure`, `17-auth` (413) |
| T3 | yes | yes (old checker missed 5/5 fixtures; guard off: 9 fail) | runtime guard `common/read-only/` (`READ_ONLY_GUARD`, SQL + both ioredis copies, background work, declared `@Refreshes` scopes); static checker rebuilt on the TS type checker | `read-only-guard.spec.ts`, `read-only-guard.dbtest.ts`, `handler-writes` fixtures, `public-endpoints.spec.ts` |
| T4 | yes | yes (unit); e2e red not captured (Docker stopped) | seller = sender of the NFT to the bidder from decoded ERC-721/1155 logs; balances read at the event block | `order` unit tests, e2e `24-erc1155-offer-seller` |
| T5 | yes | yes (unit with call counter); e2e red not captured | only the configured Seaport's events, ≤ 16 per request, concurrency 2; rpc-proxy counts calls | e2e `22-order-sync-bounds` (100-mint airdrop ≤ 6 reads) |
| T6 | yes | yes (server + client property tests) | fee due to the maker not required; self-paid item refused on offers; one merged item when marketplace = creator recipient; `fee-changed:` error | `order-shape.spec.ts`, client shape tests, e2e `26-fee-recipients` |
| T7 | yes (inferred, confirmed in code) | yes | SDK `trade-intent.ts`: contract, token id, units, currency, amounts compared with the checked order before any chain read | `trade-intent.test.ts`, `offer-intents.test.ts` |
| T8 | yes | yes (TLC `S6`, `S8c`; dbtest) | counter canonical decimal ≤ 2^256−1 (DTO, shape, CHECK via migration 202612080020); salt decimal or 0x+≤64 hex (the client signs hex salts); `cancelAllOf` numeric for every row | `order-counter` dbtest, TLC `OrderLifecycle.counter` |
| T9 | yes | yes (two contenders + TTL expiry, real Redis; TLC JobLock) | owner token, compare-and-delete, renewal at TTL/3, lost lock aborts; every cron/interval wrapped (7 of 9 were not) | run-exclusive dbtest, cron-walk spec, TLC `JobLock` |
| T10 | yes | yes | uncached `owner()` on writes; only supplied fields updated; fee through `fee-percent.ts`; migration 202612080010 (fails loudly on > 2 decimals; dev DB had none) | `collection.update.spec.ts` |
| T11 | yes | yes | sync reads at the tx block; amounts decoded with the ABI | unit |
| T12 | yes | yes (TLC `S7f`, liveness) | range final only after a second read N blocks deeper with identical logs, else re-applied; table `poller_range_read` (202612080030) | `poller-logs` specs, TLC `PollerProgress.split` |
| T13 | yes | yes | offers read are shape-checked and bounded; incomplete read → explicit "Continue anyway"; allowance re-read before approving, never lowered | `offer-approval*.test.ts` |
| T14 | yes | yes | buy/accept allowance = open offers in that currency + new spend | same |
| T15 | yes | yes | `IS_VERIFY_ORDER` removed; hash always checked | unit |
| T16 | yes | yes | trust proxy off by default; prod compose sets 1 hop | `throttle.spec.ts` "T16" |
| T17 | yes | yes (dbtest) | `shape_failing` flag (202612080021) set by every sweep; excluded from best offer, floor, lists | sweep dbtest, `shape-failing.spec.ts` |
| T18 | yes | yes | same-origin only (`ORIGIN_GUARD_ALLOW_SAME_SITE` opt-in); placeholder passwords any case; REDIS_PASSWORD with `" \` or control chars refused; collection best offer ranked net | `origin.guard.spec.ts`, prod-profile, `T18-bestOffer` dbtest |
| own (coordinator) | yes | yes (verify run 1, e2e 21) | `GET explore/assets/test` with `isVerified` filtered on a non-existent column (pre-existing) | e2e 21 |
| own (W1) | yes | yes | `collections/:slug/all-assets` 500 on every request; `explore/assets/simple` syntax error without filters, unbound `excludeUsername`; `explore/assets/test` keyword column; `contracts/:addr/all-assets` always 400; account null crashes; ERC-20 recordable as ERC-721 | dbtests, e2e 21 |
| own (W2) | yes | yes | `GET orders` currency filter SQL error for any input; `priceNotBetween` read `priceBetween`; query `false` parsed truthy; unknown `offererUsername` 500 | `order.query-dto.spec.ts`, `order-list-filter.dbtest.ts` |
| own (W5) | yes | yes | sell modal "You will receive" differed from the signed order; collection-offer picker could list another contract's items | client tests |
| own (W6) | yes | yes | session cookie not Secure behind https with `AUTH_LOCAL_COOKIE=true`; `CacheService.healthCheck` wrote Redis on every cached GET (W4) | `W6-cookie-secure`, guard spec |

Classes (B1–B9), guard and what it found when first switched on: see the final report and `verification/invariants.md` S21–S32. Summary: SQL inventory `verification/sql-inventory.md` (all assembly sites classified; only unsafe one outside T1: a quoting helper in `GET orders`); hostile corpus e2e 21 (31 routes, 19 red on baseline); error-disclosure lint (40 hits on baseline); runtime read-only guard on for the whole e2e + browser run (0 refusals; the static checker found `GET explore/assets` writing and 19 undeclared `@Refreshes`); public-work column (7 unbounded routes, all capped; `explore/assets_old` removed); cron walk (7 of 9 unwrapped).

## Product-owner decisions (2026-12-08), implemented
decisions.md 21–27: confirmations default 5 (+ client "Confirming on chain"), floor = native + wrapped only (`core/dao/floor-price.ts`), https-only stored links, SSR visitor-IP forwarding with `SSR_FORWARD_SECRET`, one-time invalidation of collection offers on non-NFT targets via `active|unfunded → invalidated`, sort listings gross / offers net, enforce sweep off by default with shape-failing rows hidden.

## Invariants touched
S12 (hash always verified), S18 (same-origin), S20 / P11 (shape-failing), S21 extended (SQL), new S22–S32 (error disclosure, GET read-only, public work bounds, SDK intent binding, allowances, fixed-decimal fees, order identity, job locks, range finality, chain reads at event block, SSR bucket).

## Transitions / model changed
- OrderLifecycle: `counterCanonical` guard, invariant `S8c` (TLC red on old guard, green now). Statechart rows T1, T5; T13b (decision 5, existing transition).
- PollerProgress: read / final checkpoints, split-batch scenario (`S7f`, liveness red on old, green now).
- New JobLock spec (L1, L2 red without token, green with).
- TLC: 170 held, 2 violated = the 2 expected, `expected-violations.txt` unchanged.

## What I ran (after the last change)
| check | command | result | log |
|---|---|---|---|
| everything | `scripts/verify.sh --browser --label review-fixes-3` | passed: lint 340 + 286 files, types, unit 761 server + 269 client, TLC 170 held / 2 expected, 87 DB tests, 127 e2e, 4 browser, prod-profile 54/54 | summary.md |
| rules bite | `scripts/prove-rules.sh` (run before the final verify; no rule or lint config changed after it) | 41 of 41 | lint-rule-proofs.md |
| normal stack | `docker compose up -d --force-recreate` | 4 migrations applied to the existing DB (now 202612080030); API, frontend 200; 0 restarts; sweep dry-run 0 failing | normal-stack.log |

## What I did NOT run, and why
- e2e RED for T4 (24) and T5 (22): Docker Desktop stopped during the round and the baseline stack was lost; red is unit-level only. e2e 26 red not captured either.
- The first full verify failed at e2e (21, `explore/assets/test` isVerified); the fix was one line and the second full run is the one recorded here.
- prove-rules ran before the explore.service.ts one-line fix (no rule changed).

## Existing tests edited (and why)
- `collection.update.spec.ts`, `asset.sync-collection.spec.ts` (uncached owner read, canonical fee text) — W1.
- `order.public-sync.spec.ts` (an unrelated log is now ignored, `[]`), `order-shape-sweep.service.dbtest.ts` (T17 / decision 5 tests added; floor assertion made independent of leftover equal-priced listings), order-sort unit expectations (decision 6 expression) — W2.
- `reached-to-block.spec.ts`, `event-poller.service.spec.ts`, `order.sync.overlap.spec.ts`, `collection-trading-data.service.spec.ts` (stubs/fakes for the new lock and range-read; assertions unchanged) — W3.
- `public-endpoints.spec.ts` (new column; three exemptions for deletes under refreshes, with reasons) — W4.
- offer-approval tests, the mirror identity test, three shape-check calls, `safe-url.test.ts` (two cases: http loopback only under `next dev`) — W5.
- `throttle.spec.ts` (old trust-proxy default), `origin.guard.spec.ts` (same-site case removed from the pass list), filter length test 301 → 601 chars (the longest `fee-changed:` message) — W6.
- e2e `11-frontend.test.ts`: cancels its own listing and offer in `afterAll` (a second run on one stack saw the first run's offer) — coordinator. `e2e/helpers/harness.ts` passes trade intents to the SDK — W5.

## Open questions raised (do not resolve here)
In the final report and `verification/decisions.md` "Other choices made by implementers in review round 3".
