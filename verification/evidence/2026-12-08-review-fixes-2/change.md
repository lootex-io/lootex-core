# Review fixes 2 (S1–S21 of the second independent review, plus own findings)

Folder date: the final verify ran past local midnight, so `scripts/verify.sh`
named this folder `2026-12-08-review-fixes-2` (the run itself is
2026-12-07T16:06Z–16:21Z UTC). It is the folder the brief called
`2026-12-07-review-fixes-2`.

## What changed and why

Work was split into four areas (A order shape + client trading, B API
surface, C safe-fetch / secrets / production profile, D pollers + order
state) and integrated by the coordinator. Per-finding red/green output:
`red-then-green.txt` (one section per area, then the coordinator's).

| id | real? | red seen | fix (where) | tests |
|---|---|---|---|---|
| S1 | partly: **no SQL injection is reachable** (Sequelize 6.37 quotes every slot; a hostile direction becomes a quoted identifier / syntax error), but any column could be sorted on (ordering oracle, e.g. `signature`) and malformed values gave 500s | yes (unit, e2e) | `sortBy` is an allow-list enum mapped to constant `order` clauses (`api/v3/order/order-sort.ts`); 23 other free-form DTO arrays/objects constrained | `order-sort.spec.ts`, dbtest `order-sort.dbtest.ts` (records exactly what Sequelize does with each hostile value, and that every allow-listed sort runs), `dto-free-form.spec.ts`, e2e `20-api-surface` S1 |
| S2 | yes | yes | validator: an offer's NFT is `consideration[0]`, items in the client's signing order (server `core/order-shape/order-shape.ts` + byte-identical client copy); client reads quantities/indexes from the checked shape with BigInt (`orderUnits`, `CheckedShape`), no `consideration[0]` / `Number()` reads | `order-shape.spec.ts` "review 2", `shape-check.test.ts`, `quantity.test.ts` |
| S3 | yes | SDK: yes; browser: flow d failed in the first integrated run (see S3b below) | branded `ListingOrder` / `ItemOfferOrder` / `CollectionOfferOrder`; `buyListings` / `acceptOffers` take only their kind and re-check at run time; `useModal('purchase')` typed to ListingOrder; profile Offers tab: holder → Accept, everyone else → price text | `shape-check.test.ts`, `offer-price-action.test.ts`, `cart/checkout.test.ts`, browser flow d, architecture rule f, type probe Cf2 |
| S3b (own) | yes | yes (browser flow d) | the accept modal opened by hash alone (profile tab) had no items → "can not be computed"; it now uses the order's own asset (`accept-offer-modal.tsx`) | browser flow d |
| S4 | yes | yes | every fee recipient is paid **exactly** `feeDue` (no tolerance; decisions.md); best offer ranked by net-to-seller (`core/order-shape/net-price.ts`, one SQL constant used by asset best offer, collection best item offer, best collection offer; client `rankOffersByNet`); accept Continue disabled when the net can not be computed | `order-shape.spec.ts`, dbtest `net-price.dbtest.ts`, `offer-breakdown` via flow d |
| S5 | yes | yes (unit, e2e) | `sign-out`, `challenge/get`, `assets/fetch`, `assets/syncCollection` are POST; origin guard refuses a cookie-carrying unsafe request with neither allowed Origin/Referer nor same-site `Sec-Fetch-Site`; every GET handler must carry `@ReadOnly()` or `@Refreshes()` and a static walk (`test-support/handler-writes.ts`) fails a `@ReadOnly()` GET that reaches a write-capable method | `origin.guard.spec.ts`, `public-endpoints.spec.ts`, e2e `17-auth`, `20-api-surface` S5 |
| S6 | yes | yes (dbtest against the old implementation) | one implementation `OrderDao.getBestCollectionOffer` (active, `end_time > now`, chain re-check, net ranking), short TTL, key dropped on every collection-offer state change; duplicate deleted | dbtest `best-collection-offer.dbtest.ts` (expired, unfunded, cached-then-expired) |
| S7 | yes | type-level only (a behavioural red would have enforced the old sweep on the shared DB) | sweep is dry-run by default; `ORDER_SHAPE_SWEEP=enforce` to act; aborts on empty currency list or share > `ORDER_SHAPE_SWEEP_MAX_SHARE`; legacy rows (no `item_index`) only checked by fulfiller-protecting rules (`LEGACY_EXEMPT_RULES`). The dev DB had already been swept before this change, 0 orders invalidated there; after this change its start log reads "dry-run: 0 of 0 open order(s) fail" | dbtest `order-shape-sweep.service.dbtest.ts` (5) |
| S8 | yes | yes | safe-fetch destroys the request at the total deadline; one failure path; all URL parsing → `BAD_URL` | `safe-fetch.spec.ts` (trickle server sees close, malformed Location) |
| S9 | yes | yes (17 inputs) | `toGatewayUrl` rejects `.`/`..` segments at any decoding depth, backslashes, bad escapes; resolved path must stay under the gateway prefix | `safe-fetch.spec.ts` traversal table |
| S10 | yes | yes | weak/placeholder secrets refused in production **or** when the API is reachable beyond loopback (bind / published address / APP_URL); compose generates random secrets into the `dev_secrets` volume (`dev-secrets` service, `*_FILE`) | `auth-secrets.spec.ts`; prod-profile assertion "development API published on 0.0.0.0 refuses placeholder secrets" |
| S11 | yes (model and e2e) | yes (TLC, unit, e2e) | a range is saved only if the header of `toBlock` comes back in the same JSON-RPC batch as the logs (`common/utils/poller-logs.ts`); `EVENT_POLLER_CONFIRMATIONS` default 5 | `reached-to-block.spec.ts`, TLC `PollerProgress` (`LagBudget`), e2e `20-poller-lag` |
| S12 | yes | partly (truncation shown; approvals were inline in the modal) | all approvals run, case-insensitive address compare, exact total | `purchase-steps.test.ts` |
| S13 | yes | yes | every number ≤ 2^256−1; `strictValidateOrders` calls `assertOrdersOnSeaport` | `order-shape.spec.ts`, `shape-check.test.ts` |
| S14 | yes | yes | server: shared https-only validator on every stored URL field (collection, account); `syncCollection` checks on-chain `owner()`. Client: `utils/safe-url.ts`, shared `Link`/`Image` check every href/src; architecture rule e for JSX href/src **and** (coordinator) for `window.open` / `location.href|assign|replace` | `stored-url.spec.ts`, `asset.sync-collection.spec.ts`, `safe-url.test.ts`, architecture e, probes Ce, Ce2 |
| S15 | yes | yes (e2e) | bulk create is all-or-nothing (every order checked first, stored in one transaction) | e2e `20-api-surface` S15, `order.create-orders.spec.ts` |
| S16 | yes | yes | legacy item order breaks ties by recipient like `sortConsiderations` | `signed-items.spec.ts` |
| S17 | yes | yes (TLC, unit) | transient = `TransientError` from the RPC boundary / node behind / DB connection or deadlock, by type and code, never text; `STALLED` error log + `stalled` flag after `EVENT_POLLER_STALL_ALERT_AFTER` | `poller-retry.s17.spec.ts`, dbtest `poller-dead-letter-dao.dbtest.ts`, TLC `S7d_TransientStallIsReported` |
| S18 | yes | yes (e2e) | collection offers only for an importable NFT contract (`assertCollectionOfferTarget`) | e2e `20-api-surface` S18 |
| S19 | yes | yes | dead-letter view behind `OPERATOR_TOKEN` (constant-time, route 404 when unset) | `operator-token.guard.spec.ts`, e2e `15-operations`, `20-api-surface` S19 |
| S20 | yes | yes (db, unit) | CANCEL activity row written after `applyCancel`, from its result (`cancelled`, or `filled` per decision 6 — kept); undecodable NFT transfer log is a failing event | dbtest `order-cancel-history.dbtest.ts`, `reached-to-block.spec.ts` |
| S21 | fix held | yes (mutation test) | regression test deep-freezes inputs | `check-balances-and-approvals.test.ts` |
| own: RPC URL leak | yes | yes | `PUT orders/sync` error text no longer carries the RPC URL (keys) | `order.sync-redact.spec.ts` |
| own: throttler | yes | yes | `trust proxy` only via `THROTTLER_TRUST_PROXY`; `@StrictThrottle` (1/10 of global) on 15 expensive/auth routes | `throttle.spec.ts` |
| own: cart / buttons / modals | yes | yes | cart takes only requested hashes and listings; buy/accept/instant-sell match the requested hash; make-offer/sell quantities must be whole numbers | `cart/checkout.test.ts`, `offer-form.test.ts` |
| own: tasks | yes | yes | order-sync cron and trading-data job never overlap (in-process flag + Redis `SET NX EX`, `common/utils/run-exclusive.ts`); trading rows + log row in one transaction | `order.sync.overlap.spec.ts`, `collection-trading-data.service.spec.ts` |
| open item: offer approval | yes | yes | make-offer approves the maker's **active** open offers in that currency + the new one; unlimited only by opt-in checkbox; unfunded excluded, 5,000-offer read cap (decisions 18–19, confirmed) | `offer-approval.test.ts`, `offer-approval-fetch.test.ts` |
| prod compose | — | not run red | non-root `node` user for API/pollers/frontend; frontend built once by one-shot `frontend-build`; Redis password in a config file, not argv; explicit `GOSUMDB` for goose | `prod-profile` stage, 43 assertions |

## Invariants touched (ids from verification/invariants.md)
- S7, L1: lagging logs node (S11), type-based transient classification and stall report (S17), undecodable transfer log (S20).
- S9 / S19 / S20: validator tightened (S2, S4, S13); S20 now holds once the operator enforces the sweep (dry-run default).
- S6 / decision 8: one best-collection-offer implementation (S6), net ranking (S4).
- S18 (sessions/origins): S5 POST conversion and origin rule. S21 (no request data in SQL): S1 allow-list, R10/R10b.
- S17 (SSRF): S8, S9.

## Transitions / decisions changed
- T4: CANCEL activity row written from applyCancel's result (S20). Model: unchanged semantics of state; statechart text updated.
- T13: only with `ORDER_SHAPE_SWEEP=enforce`, abort conditions, legacy subset (S7).
- PollerProgress: `reachedCheck`, `typedTransient`, `stallAlert` guards; new `S7d_TransientStallIsReported`, `LagBudget` (TLC run: yes; as-found counterexamples in `red-then-green.txt`, D section).
- decisions.md: decision 11 (confirmations 5), retry paragraph (S17), sweep (S7), exact fees (S4), approvals; **18–20 and (a)–(d) confirmed by the product owner 2026-12-07**.

## What I ran (after the last change)
| check | command | result | log |
|---|---|---|---|
| everything | `scripts/verify.sh --browser --label review-fixes-2` | passed: lint 286 + 269 files, types, unit 423 server + 200 client, TLC 147 held / 2 expected violations, 35 DB tests, 87 e2e, 4 browser, prod-profile 43/43 | summary.md |
| rules bite | `scripts/prove-rules.sh verification/evidence/2026-12-08-review-fixes-2/lint-rule-proofs.md` | 34 of 34 | lint-rule-proofs.md |
| normal stack | `docker compose up -d` (containers recreated for the secrets change), then `up -d --force-recreate backend-build backend-api event-poller event-poller-nft-transfer` after the last server edit | no new migration this round (DB at 202612070004); API, pollers, frontend up, 0 restarts | normal-stack.log |

## What I did NOT run, and why
- No behavioural red for S7 (would have enforced the old sweep on the shared e2e DB), S12 approvals (old logic was inline in the modal), the prod-compose hardening assertions (written after the change), the `run-exclusive` lock in a multi-replica setting (unit-level only).
- S1 dbtest records Sequelize behaviour; it is not a red/green pair.
- e2e GREEN for scenarios first run red against the pre-fix stack is the full verify above.

## Existing tests edited
- `order-shape.spec.ts` (builders sort like the client; three tests follow the new item order), `order.service.spec.ts` ("more than due is fine" now expects rejection: exact fees), `order.force-bounds.spec.ts` (new SQL query), `quantity.test.ts` (real fixtures) — A.
- `origin.guard.spec.ts` (the no-Origin PUT moved from "passes" to "refused": it is the S5 hole), e2e `15-operations`, `17-auth` (POST + operator token) — B.
- `auth-secrets.spec.ts` (exposure argument now required; assertions unchanged) — C.
- `order.sync.service.spec.ts` (constructor gained the cache for the overlap lock) — coordinator.
- browser flow d (new this round) made re-runnable: cancels leftovers and its own offer — coordinator.

## Open questions raised (do not resolve here)
- Collection offers stored before S18 for non-NFT contracts are not cleaned up (the sweep does not check the target contract).
- Trading-data floor is `MIN(per_price)` across currencies (mixes ETH and WETH/USDC prices).
- Order-list `sort=price` is still by gross per-price, not net.
