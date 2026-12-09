# Review fixes 11 (U1 class C; U2 test harness)

Scope fixed by the product owner's stopping rule: the one class C defect of
the eleventh review (U1) and one test-harness item (U2). Nothing else.
Done by one person, model first. Red / green: `red/`, `green/`, index
`red-then-green.txt`.

## What changed and why

| id | real? (as measured) | red seen | fix | guard |
|---|---|---|---|---|
| U1 | yes, class C. dbtest as found: owner A@100, burned at 110, re-minted to B at 120, B lists; the poller applies the burn log at head 130 -> owner row zero@130, B's listing `invalidated`; the mint log then restores B@130 but the listing stays `invalidated`. Mint applied first (B@130, listing active), then the burn log at the same head -> zero@130 wins the `>=` tie, listing `invalidated`. e2e as found (fork): NFT poller's `eth_getLogs` failed in the proxy during burn / re-mint to the buyer / the buyer's listing; after release the owner row became the buyer but the listing was `invalidated` | TLC `--as-found-only burnRead`: `O10_ValidListingNotClosedByEvent` (remint.cfg) and `L_OwnerConverges` (remint.live.cfg: the tie). With constraints isolating each order (`red/tlc-traces/order-*.cfg`): O10 violated for burn-first (log order, late) and for mint-first. dbtest 2/3 red (plain burn green before and after). e2e 39 test 1 red (`expected 'invalidated' to be 'active'`), test 2 (plain burn) green | `AssetDao.syncOwnershipFromChain`: the `trustedBurn` shortcut is removed; every ERC-721 owner (a burn log too) is `getErc721OwnerAt(at, stored)`: a session at or past `max(head, observed, stored read block)`; a revert = zero at the session's block; the write carries that block. Listings are always re-derived through `revalidateListingsOfAsset` (the per-event side budget / deferral unchanged): a burned token's listings are invalidated by `revalidate` because the maker no longer owns it; a re-minted owner's listing stays active. `OrderStateService.invalidateListingsOfAsset` deleted; the poller no longer passes `trustedBurn` | dbtest `burn-remint.review11.dbtest.ts` (3), e2e `39-burn-remint` (2), TLC `AssetOwnership.remint*.cfg` |
| U2 | test harness. Not reproduced here (it failed once in round 10's attempt 2: the baseline app answered 404 instead of 500) | — | the five specs that serve HTTP through supertest now `app.listen(0, '127.0.0.1')` (new `test-support/http.ts` `listenLocal`, which also checks the bound address) and send requests to that URL; status-only assertions got a body assertion. Code under test unchanged. The other specs that open servers (`provider-limits.z14`, `provider-clients`, `cache-or-queue.z1`, `metadata-callers`, `safe-fetch`, `redis-roles.y1`, `u21`'s own RPC stub) already bound 127.0.0.1 | unit suite 5x in a row (see below) |

### Caller search (U1)

| path | reads chain before closing? | action |
|---|---|---|
| `invalidateListingsOfAsset` (only caller: `syncOwnershipFromChain`, burn / zero owner) | no | removed (this fix) |
| `revalidate` / `revalidateListingsOfAsset` (transfers, fills, retries) | yes, pinned session | — |
| `invalidateCounterAhead` (start-up) | yes, `getCounterAt` pinned at or past every order's read | — |
| `invalidateQuarantinedOrders`, shape sweep (`order-shape-sweep.service.ts` ~372 / ~644), signed-order repair, collection-offer target check | static order shape / contract verdict, not transfers or burns | not this class; untouched |
| `disable` (admin: contract un-whitelisted) | operator action, not an event | untouched |
| `order.service.ts` ~1122 (`UNFUNDED` at creation) | creation-time read | open state, not a close |

No other path closes listings because of a transfer or burn without a pinned read.

## Invariants touched
S63 (new), S61 (text: a burn log is read like any owner). S58, S62 unchanged.

## Transitions / decisions / model
* `verification/statechart-asset-ownership.md`: O1'' re-guarded (read, re-derive), O5 note, review 11 paragraph.
* `verification/decisions.md`: decision 13 has no exception any more; "Review 10 — trusted burn" marked superseded; new "Review 11" (orchestrator default, NOT confirmed).
* Model first (TLC run before the code change): `specs/AssetOwnership.tla` constants `MintBudget`, `ListBudget`; actions `Mint`, `List`; `PollRead` applies an unapplied burn log and mint log in either order; listings after an owner write (`Rederive` / as found close-all); ghost `badInval`; `O10_ValidListingNotClosedByEvent`, `L_ListingFollowsOwner`; guard `burnRead` (added to `run-tlc.sh` `ALL_GUARDS`); configs `AssetOwnership.remint.cfg`, `.remint.live.cfg` (ReorgBudget 0, TransferBudget 0). The burn path with the guard fixed is the generic read, identical to the old trusted path where the chain owner is zero, so the four existing AssetOwnership configs hold as before (`AssetOwnership.cfg` 94 distinct states as before; `burn*.cfg` 1,737,020 instead of 1,704,882: the new `pBurn` variable keeps the "this sync applies a burn log" flag in the state, which splits otherwise equal states).
* TLC as found (`red/tlc-asfound-burnRead.txt`): remint O10 VIOLATED, remint.live L_OwnerConverges VIOLATED; all other properties held. Shortest O10 trace (`red/tlc-traces/`): the poller reads the burn, the id is re-minted and listed before its write, the write closes the listing. Order-isolating constraints: `order-LateBurn.asfound.out`, `order-MintFirst.asfound.out` both violate O10; `green/tlc-order-*.now.out` hold.

## Scenario coverage of U1

| scenario | effect of the change | tested by |
|---|---|---|
| healthy node | burn log = one `ownerOf` read + re-derivation | e2e 39 (both), dbtest 3, TLC remint*, e2e 15 / 38 T1 (existing burn scenarios) |
| lagging backend | a node below head / stored read block: transient, event retried (as for transfers) | review 10 dbtest T1 reorg case (now through the same read); **no new lagging-node test for a burn** |
| RPC outage | a burn now needs an RPC read (before: none); transient, retried until the node answers | **no test** |
| restart mid-operation | de-dup key set after the owner write and re-derivation; a restart between them re-applies the event | **no kill test** |
| two pollers / replicas | Seaport poller re-deriving the same listing concurrently: `revalidate` version CAS (existing) | **no two-process test** |
| state Redis down / full | de-dup key not written: event re-applied (idempotent) | **no new test** |
| cache Redis down / full | — | — |
| Postgres slow / down | owner write or re-derivation fails: event retried / side failure recorded (existing) | **no test** |
| upgraded legacy DB | NULL `owner_read_block`: no floor | upgrade-test ran; **no dedicated assertion** |
| shallow reorg within the margin | burn log on a removed branch is no longer written as zero; the read is pinned at or past the stored block | TLC `AssetOwnership.burn*.cfg` (reorg, fixed burn path); remint configs have **no reorg**; **no e2e reorg** |
| side budget | burn re-derivation now goes through the budgeted path (was unbudgeted bulk close) | e2e 37 (transfers; ran 3x); **no burn-specific budget test** |

## Existing tests edited (and why)
* `apps/server/src/core/dao/stale-writes.review10.dbtest.ts`: stubbed `invalidateListingsOfAsset` (deleted) -> stubs `revalidateListingsOfAsset`; `invalidated` renamed `rederived`. Same assertions (the burn re-derives the token's listings).
* `apps/server/src/common/validators/http-input.http.spec.ts`, `core/exception/all-exception.filter.http.spec.ts`, `common/read-only/read-only-guard.spec.ts`, `common/read-only/u16-read-only-body.spec.ts`, `core/log/u21-log-redaction.spec.ts` (U2): requests go to the app listening on 127.0.0.1; body assertions added to status-only checks (http-input: 500 `code`, 400 message; all-exception: `/t/sql` code, malformed JSON message matches `/JSON/`; read-only-guard: 200 bodies `{ok:true}`, 500 bodies `statusCode`; u21: body `ok`). No assertion removed or loosened.
* `specs/AssetOwnership.cfg`, `.live.cfg`, `.burn.cfg`, `.burn.live.cfg`: `MintBudget = 0`, `ListBudget = 0` (inert).

## Migrations, configuration
None.

## What I ran (after the last change)
The last code / test change was before the verify below (the U2 spec edits and the U1 fix); after it only this note, `red-then-green.txt` and the moved evidence changed. The verify deletes its folder: `red/`, `green/` and this note were parked outside and copied back after it.

| check | command | result | log |
|---|---|---|---|
| everything | `scripts/verify.sh --browser --label review-fixes-11` | **passed, all 20 stages**: lint 522 + 327 files, types, ci-workflow, prod-config 4 / 0, prove-rules 45, prove-gates 25, unit 1661 server + 782 client, TLC 360 held / 2 expected, db-tests 239, e2e 366, browser 12, fault 6, upgrade-test 65 / 0 (80 report rows), prod-profile 78 / 0 | `summary.md` |
| stability (U2) | `pnpm --filter @lootex-core/server test` x5 in a row, while the e2e stack ran and e2e tests used it | 1661 / 1661 x5 | `stability/unit-server-run{1..5}.log` |
| stability (U1) | fresh `e2e/run.sh up` after the verify; `e2e/run.sh test tests/{39,37,38}-*.test.ts` x3 each, interleaved | 39: 2/2 x3, 37: 2/2 x3, 38: 2/2 x3 | `stability/e2e-*.log` |
| earlier as-found guards still bite | `specs/run-tlc.sh --as-found-only <g>` for revertBlock, readAtStored, provDeleteGuard (burn*.cfg), ownerOneRow, ownerNewerRead (AssetOwnership*.cfg) | same violations as round 10 (O8; L_Owner/L_Burn; O9 + both liveness; O5/O6/L_Owner; L_Owner) | not saved (console) |
| normal stack | `e2e/run.sh down`; `docker compose up -d --build --force-recreate` on the existing dev DB | 7 containers up, 0 restarts; `explore/assets` 200, frontend 200; built server has no `trustedBurn` / `invalidateListingsOfAsset`; 7 start-up jobs `done`; no migration | `normal-stack.log` |

TLC: 352 -> 360 held (+5 `AssetOwnership.remint`, +3 `.remint.live`), the 2 violations are those of `specs/expected-violations.txt`.

## Not done / not verified
* Reorgs are not in the remint model (ReorgBudget 0); "burn log on this branch" is approximated as "still burned, or re-minted after it".
* The sync without the poller's head writes no listing in the model (its code path changed from close-all to re-derive after a pinned read; covered by review 10's dbtest T1 sync case only through a stub of the re-derivation).
* The e2e applies burn and mint in log order only; the mint-first / equal-height tie order is covered by the dbtest and TLC only.
* U2's flake was not reproduced; the fix removes the wildcard binding and adds body checks, it does not prove the cause.
* Every untested cell of the scenario table above.
* Backlog 47 / 48 recorded, not fixed. Nobody independent has reviewed this round.
