# Review fixes 10 (T1–T3 of the tenth review: stop-rule class C; T3 related)

Scope fixed by the product owner's stopping rule: the two class C regressions
of round 9 (T1 burn kept its former owner, T2 newer deferral erased) and the
related T3 (provider refresh deletes a newer chain-read owner row). One
invariant, violated three ways: **a write derived from an OLDER or
UNKNOWN-AGE observation never overrides or erases a NEWER chain-derived
fact** (new S61 / S62). Done by one person, model first. Red / green per item:
`red/`, `green/`, index `red-then-green.txt`.

## What changed and why

| id | real? (as measured) | red seen (model / DB test / e2e) | fix | guard |
|---|---|---|---|---|
| T1 | yes, class C. dbtest as found: a sync without the poller head on a burned token with a stored read block 100 left owner A (the revert came back as block 0 and lost); a poller burn with stored read block 300 > its head 250 was dropped and the event marked done (de-dup key set), owner A for good. e2e as found (fork): stored read block 49 above the head, burn: the owner row still the seller 60 s after the chain passed that block (listing invalidated, owner never) | TLC `revertBlock` → `O8_NoReadLostToOlder`; `readAtStored` → `L_BurnConverges`, `L_OwnerConverges`. dbtest 2/2 red. e2e 38 T1 red | `getErc721OwnerAt` opens its read session itself: a revert is the zero address **at the session's block** (never 0), and the read is made at or past the stored `owner_read_block` too (`openReadSession` floor). `syncOwnershipFromChain`: a trusted poller burn is valid for the head it read the logs up to only when no newer read is stored, otherwise `ownerOf` is read like any owner; the write carries `read.block` (no `max(…, 0)`). Reorg case (decision "Review 10"): a node below the stored block is "behind" → transient → the event is retried and NOT marked done (the Redis key is set only after the write) until the chain is mined past it; that read is the newest truth and wins. A write that still loses lost to a newer chain read written meanwhile (superseded). | `replaceErc721Owner` refuses any block that is not null (unknown) or a positive integer; dbtest + e2e 38 T1 |
| T2 | yes, class C. dbtest as found: row deferred at 100, the NFT poller deferred it at 200 during the retry's re-derivation (read at 100) → row `resolved` at block 200; with a failure recorded at 200 instead → `resolved` at block 100 (block never advanced). e2e as found (fork, two pollers, side budget 5): X deferred, the Seaport poller's retry held in the RPC proxy, the maker sells every unit, the NFT poller defers X at the sale block, the hold is released → row `resolved`, X `active` (chain_read_block below the sale) 90 s later | TLC `resolveAtRead` → `S7l_DeferralNotErased`, `L_DeferralRederived`; `failGreatest` → same two. dbtest 2/2 red. e2e 38 T2 red | `PollerDeadLetterDao.resolve` takes `{ key, block }` per applied event and is one compare-and-set statement per row: `… AND block_number <= :block` (the block the re-derivation was required to read at; its reads are at or past it). `recordFailure` / `recordTransientFailure` set `block_number = GREATEST(stored, new)` on conflict (as `defer` already did). `applyRound` passes each event's block. | `DeadLetterStore.resolve` type takes the block (no caller can resolve without one); dbtest + e2e 38 T2 |
| T3 | yes (reviewer rated "none"; data loss of a chain-read row, healed only by the token's next chain read). dbtest as found: the poller rewrote the recorded row in place to B (block 300) during the refresh → the refresh deleted it (no owner row); a lagging provider deleted the wallet's chain-read row (block 300) | TLC `provDeleteGuard` → `O9_NoChainRowDeletedByUnknown`, `L_OwnerConverges`, `L_BurnConverges`. dbtest 2/2 red (the "unknown-age row still deleted" case green before and after) | the end of the provider refresh is `AssetDao.deleteUnlistedOwnerRows(ids, wallet)`: one statement, deletes a recorded id only while it still names the wallet AND its owner is of unknown age (`owner_read_block IS NULL`; ERC-1155 rows have none: unchanged). | dbtest |

No e2e for T3: the e2e stack has no third-party NFT API (the provider path is
not reachable there; `updateAssetsByQueue` falls back to the RPC path).
No e2e through the "sync without the poller head" callers for an ERC-721:
`asset.service.ts` `transferAssetOwnershipOnchain` has no caller; `asset-dao.ts`
~330 passes from/to only for ERC-1155 (wallet refresh); the range sync's
"row disagrees" path needs a burn between its multicall and its re-read (a
race); covered by the dbtest (the real `syncOwnershipFromChain` /
`getErc721OwnerAt` with a stubbed node).

## Invariants touched
S61 (new: T1, T3), S62 (new: T2); S58 unchanged (one row), S59 / S7k
unchanged (deferral recorded), O1'' row of the ownership statechart re-guarded.

## Transitions / decisions / model
* `verification/statechart-asset-ownership.md`: note under the header (S61), O1'' guard (trusted burn only when no newer read is stored).
* `verification/decisions.md` "Review 10" (orchestrator defaults, NOT confirmed): reorg case (wait for the chain, never drop), trusted burn, provider deletes only unknown-age rows, CAS resolution.
* Models first (TLC run before the code change, as-found switches kept):
  * `specs/AssetOwnership.tla`: the chain as a branch of blocks (`own`, head, `top`), `Burn`, `Empty`, `Reorg` (head drops 1–2), `Remine`, `Recheck` (U19 re-sync of a token whose event block a reorg removed), writers `sync` (no poller head) and `prov` (provider refresh, unknown age); ghosts `lost`, `chainDel`; new `O8_NoReadLostToOlder`, `O9_NoChainRowDeletedByUnknown`, `L_BurnConverges`; configs `AssetOwnership.burn.cfg`, `.burn.live.cfg`; new constants `0` in the two review-9 configs. Model assumption: no owner read in flight across a reorg that removes its own block (backlog 36).
  * `specs/PollerProgress.tla`: constant `DeferRace`, one order's `order-revalidate` row, the Seaport poller's retry (`DRRetryStart/Read/Resolve`) and the NFT poller's deferral / failure record (`DRNftSide`) under separate locks; `S7l_DeferralNotErased`, `L_DeferralRederived`; configs `PollerProgress.deferrace.cfg`, `.deferrace.live.cfg`; `DeferRace = 0` in the 16 existing configs (inert: the new variables never change).
  * Guards `revertBlock`, `readAtStored`, `provDeleteGuard`, `resolveAtRead`, `failGreatest` in `run-tlc.sh`; `specs/README.md` updated.
* TLC now: **352 held, 2 violated = the 2 of `specs/expected-violations.txt`** (340 / 2 before; +12 properties). Violated as found, one guard at a time: `revertBlock` → O8; `readAtStored` → L_OwnerConverges, L_BurnConverges; `provDeleteGuard` → O9, L_OwnerConverges, L_BurnConverges; `resolveAtRead` → S7l, L_DeferralRederived; `failGreatest` → S7l, L_DeferralRederived (`red/*-tlc-asfound-*.txt`, `red/tlc-traces/`). A first version of the model also found the equal-height tie (backlog 36).

## Pattern search (step 3)

| what | where | finding | class / action |
|---|---|---|---|
| `ON CONFLICT … WHERE EXCLUDED.<block> >= …` | `asset-dao.ts` `replaceErc721Owner` (only one) | tie on equal height of two branches (no block hash) | candidate C, narrow, not reproduced → backlog 36 (HIGH) |
| other block-carrying upserts | `poller-dead-letter-dao.ts` ×3 (now all GREATEST), `order-state.service.ts` `chain_read_block = GREATEST(…)`, `event-poller.dao.ts` range reads (one writer per poller lock; zombies stop at `assertRunActive`), start-up job rows (`markEnd … WHERE runner = :runner`), signed-order repair (one runner under the job lock) | none | — |
| literal `0` / `undefined` blocks | `getErc721OwnerAt` revert, `trustedBurn` (fixed: T1); `callAt` `{ head }` reads `block: 0` (head reads decide no state; not an owner write); `namedBlock(atObserved) = 0` as a deferral block (only reachable outside a round, where nothing is deferred; GREATEST never lowers) | fixed / none | T1 |
| resolve / delete / mark done on concurrently upserted rows | dead letters (fixed: T2); poller Redis de-dup keys (set only after the effect; NFT poller: now not set while the stored read is newer than the node); range-read / range-target rows (one writer per lock); start-up job rows (CAS on runner); quarantine rows (migration only) | fixed / none | T2 |
| delete by ids captured earlier | provider refresh (fixed: T3); ERC-1155 balance rows: find-then-update/destroy without a read block by 5 writers | ERC-1155 older balance can win; a deleted row is not re-read by the RPC refresh | pre-existing (not rounds 8–10), candidate C on holdings rows only, not reproduced → backlog 35 (HIGH) |
| unknown-age writes of RPC reads | asset import, `updateAssetOwnershipByAssetId`, contract import store `NULL` | lose information, never override a chain row | backlog 44 (INFO) |
| range sync skips reverting `ownerOf` | `runBatchSync` | heals no burn (does not corrupt) | backlog 43 (LOW) |

## Scenario coverage of each behaviour change

"—" = the change does not act there; **no test** = it does, and nothing tests it.

| change | could break | healthy node | lagging backend | RPC outage | restart mid-operation | two replicas | state Redis down / full | cache Redis down / full | Postgres slow / down | fresh install | upgraded legacy DB | shallow reorg |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| T1 owner read at or past the stored read block; revert at the session block | a token whose stored read block is above the node's head waits (transient) - one more `SELECT` per ERC-721 ownership sync | e2e full suite (every ownership sync), dbtest | a node below the stored block answers "behind" → retried (dbtest with a node at 260 < 300; e2e 31 lagging backend existing, **no new lagging-node test**) | transient as before (**no new test**) | the event is not marked done before the write: retried after a restart (**no kill test**) | concurrent writers: the newer read wins (S3 dbtest, existing); **no two-process test** | the de-dup key is written after the effect; Redis down → event retried (existing) | — | `SELECT` of the stored block fails → event retried (**no test**) | e2e stack (fresh) | NULL read blocks: no floor (upgrade-test ran, **no dedicated assertion**) | e2e 38 T1 (reorg simulated by a stored block above the head; **no real reorg**), dbtest, TLC |
| T2 CAS resolve; GREATEST on failure upserts | a row deferred again during its retry is re-derived once more (extra work) | dbtest, e2e 37 (all deferrals resolved), e2e 38 T2 | the retry is required at the row's block (existing X2) | transient failure upsert keeps the newer block (dbtest T2 failure race) | persisted rows (**no kill test**) | Seaport retry vs NFT poller (two processes, two locks): e2e 38 T2; two Seaport replicas share one lock | — | — | Postgres down → resolve fails → round fails (existing; **no test**) | e2e stack | — | — |
| T3 conditional delete in the provider refresh | an unknown-age row of the wallet not listed is still deleted; a chain-read row the provider does not list stays until the next chain read | dbtest (3 cases) | — | — | — | the poller rewriting the row in place during the refresh: dbtest (one process, interleaved) | — | — | — | **no test** (needs a provider key; e2e has none) | post-upgrade rows have NULL read block → deletable as before (**no test**) | — |

Untested cells (honest list): every T3 cell outside the dbtest (no provider on any stack); T1 with a real reorg (simulated), a lagging node below the stored block on the e2e stack, a restart mid-retry, Postgres down; T2 with a process kill; every two-replica cell except T2's two-poller case.

## Existing tests edited (and why)
* `apps/server/src/core/order-state/order-state.service.spec.ts`: the stub of the owner read moved from `callAt` to `openReadSession` (the read opens its session itself now, to return the session's block on a revert); +1 assertion (revert → block 7, not 0). Existing assertions unchanged.
* `apps/server/src/core/order-state/revert-classify.z15.review8.spec.ts`: same stub move; assertions unchanged.
* `apps/server/src/common/utils/poller-retry.spec.ts`: the in-memory store's `resolve` takes `{ key, block }[]` (the new interface); assertions unchanged.
* `specs/PollerProgress*.cfg` (16 existing): `DeferRace = 0` (inert). `specs/AssetOwnership.cfg`, `.live.cfg`: the six new constants `0` / `MaxBlock = 2` (behaviour unchanged; 94 states as before).

## Migrations, configuration
None. No migration, no new env variable, no README change (no behaviour described there changed).

## What I ran (after the last change)
The last change was `e2e/tests/38-stale-observations.test.ts` (T1's waits reordered after stability run 3 of the first series failed on its own timing, see below). Nothing but this note, `red-then-green.txt` and the moved evidence changed after the runs below.

| check | command | result | log |
|---|---|---|---|
| everything | `scripts/verify.sh --browser --label review-fixes-10` (attempt 3) | **passed, all 20 stages**: lint 520 + 327 files, types, ci-workflow, prod-config 4 / 0, prove-rules 45, prove-gates 25, unit 1661 server + 782 client, TLC 352 held / 2 expected, db-tests 236, e2e 364, browser 12, fault 6, upgrade-test 65 / 0 (80 report rows), prod-profile 78 / 0 | `summary.md` |
| stability | fresh e2e stack after the verify: `e2e/run.sh test tests/{23,28,31,32,37,38}-*.test.ts` ×3 each, `e2e/run.sh fault` ×3, `e2e/run.sh db-test src/core/dao/stale-writes.review10.dbtest.ts` ×3 | 23: 6/6 ×3, 28: 9/9 ×3, 31: 2/2 ×3, 32: 4/4 ×3, 37: 2/2 ×3, 38: 2/2 ×3, fault: 6/6 ×3, dbtest: 7/7 ×3 | `stability/` |
| normal stack | `docker compose up -d --force-recreate` on the existing dev DB | running build contains the new code; goose at 202612090010 (no new migration); `explore/assets` 200, frontend 200 (`/api/health`, `/api/v3/health` 404 as in round 9's log); 7 start-up jobs `done` | `normal-stack.log` |

Verify ran with the local date 2026-12-09 (it names its folder by local date) and was moved here; its own timestamps are UTC 2026-12-08.

Earlier attempts (`red/verify-attempts/`): attempt 1 passed all 20 stages (before the e2e 38 T1 reorder). Attempt 2 failed at unit-server: `common/validators/http-input.http.spec.ts` "object-shaped query value" (Express baseline app answered 404, expected 500). This round did not touch that test or the code under it. It passed 5 of 5 on its own and passed in attempts 1 and 3, so it is flaky; NOT investigated. First stability series, run 3: e2e 38 T1 timed out waiting for the listing invalidation (60 s). With the fix, invalidation follows the owner write, which waits for the chain to pass the stored block (about 50 blocks at about 1 block/s, plus backoff). The test now waits for the retry, mines past the block, then asserts.

## Not done / not verified / partly working
* The red of e2e 38 T1 ran the PREVIOUS revision of the test (same scenario and assertions; the revision only moved the waits and added "the burn is retried"). That revision failed as found because the owner never became the zero address. The current revision was NOT run against the as-found build. Its added wait (a transient retry recorded) cannot pass as found, where nothing is retried.
* The reorg in e2e 38 T1 is simulated: the stored read block is set above the head, and the fork is not reorganised. The dbtest stubs the node.
* T3 has no e2e test: no third-party NFT API exists on any stack.
* The "sync without the poller head" callers cannot reach an ERC-721 burn through an API on the e2e stack (see above). They are covered only by the dbtest.
* The T2 resolve uses the block the retry was required to read at, not the head it actually read. This is conservative: it may re-derive once more, but never loses a deferral (backlog 45).
* The model assumes no owner read is in flight across a reorg that removes its own block. The equal-height tie (no block hash) is NOT fixed: backlog 36, HIGH candidate, not reproduced.
* ERC-1155 balance rows have the same kind of race (no read block). It predates rounds 8-10 and is NOT fixed: backlog 35, HIGH candidate, not reproduced.
* A stored read block above every head for good holds the NFT poller at that token's event (STALLED) until an operator clears it: backlog 42.
* Every two-replica cell is untested, except T2's two pollers. See the scenario table.
* Nobody independent has reviewed this round.

## Open questions raised (do not resolve here)
`decisions.md` "Review 10" (orchestrator defaults, NOT confirmed): wait for the chain on a stored read above the head; trusted burn; the provider deletes only unknown-age rows; CAS resolution. Backlog: 46 items (2 HIGH candidates, 7 MED, 27 LOW, 10 INFO).
