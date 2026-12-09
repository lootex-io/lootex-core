# TLA+ models

Three small models of the parts of the marketplace where several processes write
the same rows. They model the code **as it is now**, guard by guard, so that TLC
can look for interleavings in which the database ends up wrong. A model checker
verifies the model, not the code: a property that holds here holds only for the
behaviours the model contains, and each guard of the model is also covered by a
test against the real system (`verification/tlc-findings.md`, section 0).

The models were first written against the code as found on 2026-12-07 17:42 and
produced the findings F1–F10. Those are fixed; the models were updated with the
fixes. The code as found is still reachable: the constant `AsFound` (a set of
guard names, `{}` by default) puts individual guards back.

## Run

```bash
specs/run-tlc.sh                          # every scenario, the code as it is now  (~25 s)
specs/run-tlc.sh --as-found               # the code as found on 2026-12-07        (~1 min)
specs/run-tlc.sh --as-found-only retry    # one guard as found: what is that guard for?
specs/run-tlc.sh --set 'HasUniqueIndex = FALSE' OrderLifecycle.cfg   # mutation test
specs/run-tlc.sh OrderLifecycle.sync.cfg                             # one scenario
```

Needs Docker only. The script starts one throw-away container
(`eclipse-temurin:21-jre`, no ports published, only `specs/` mounted) and downloads
`tla2tools.jar` v1.8.0 from the official TLA+ release into `specs/.tools/` on first
use. Results go to `specs/out/<label>/` (git-ignored): `summary.txt` with one
`HELD` / `VIOLATED` line per property and scenario, and one
`<scenario>.<property>.trace.out` per violation. Each invocation rewrites the
`summary.txt` of its label (`now`, `asfound`, `asfound-only-<guard>`, …).

TLC stops at the first violated property, so the script re-runs a scenario with
that property removed until the rest holds; every property gets its own verdict.

Expected result of the default run: every property holds except
`S5_BestListingValid_Strict` (violated by design: an off-chain index lags the
chain) and `P2_OnceDeadStaysDead_Quiescent` (can not hold; see the module).
Results of record: `verification/evidence/2026-12-07-post-fix/`.

## Models

### `OrderLifecycle.tla`

One NFT, up to two listings on it (`o1` by A at price 2, `o2` by B at price 1; a
fill of `o1` moves the token to B, a fill of `o2` to C; X is an outsider), the chain
as ground truth with an append-only event log, and every process that writes order
rows. `Amount = 1` is an ERC-721, `Amount = 2` an ERC-1155 listing of two units
(partial fills). An order row carries `tier` (0 open, 1 closed, 2 final): the
statechart of `apps/server/src/core/order-state/order-state.ts`.

The whole state space with every actor enabled does not finish in minutes, so it
is cut into scenarios, each a `.cfg` that enables a few actors:

| config | scenario | what is enabled |
|---|---|---|
| `OrderLifecycle.cfg` | writers | client sync + event poller on the same events, one handler error, one poller crash, 2 orders |
| `OrderLifecycle.sync.cfg` | sync | `GET orders/sync` racing cancel, fill, expiry, bulk cancel, off-chain disable |
| `OrderLifecycle.transfer.cfg` | transfer | plain NFT transfers, NFT poller (with one failure), asset page view |
| `OrderLifecycle.replay.cfg` | replay | `PUT orders/sync/…` with old tx hashes, plain transfers |
| `OrderLifecycle.forge.cfg` | forge | `PUT orders/sync/…` with a tx whose logs only look like Seaport events (only possible as found) |
| `OrderLifecycle.best.cfg` | best | two overlapping best-listing recompute jobs, create, disable, expiry |
| `OrderLifecycle.erc1155.cfg` | erc1155 | one listing of 2 units: partial fills, client sync, `GET orders/sync`, handler error, page view |
| `OrderLifecycle.erc1155x.cfg` | erc1155x | ERC-1155: maker moves a unit away, page view |
| `OrderLifecycle.live.cfg` | live | temporal properties under weak fairness of the system steps |
| `OrderLifecycle.closed.cfg` | closed | the statechart as a property of every step (`S1b_ClosedNeverReopens`): sync, disable, transfers, expiry, bulk cancel |
| `OrderLifecycle.product.cfg` | product | decisions 1 and 2: `P1`, `P2b`; and `P2` in the form that can not hold |
| `OrderLifecycle.strict.cfg` | strict | best listing valid in *every* state — violated by design, kept as a reminder |
| `OrderLifecycle.ahead.cfg` / `.ahead.live.cfg` | ahead | review 5 V1: a legacy listing whose counter is above its maker's, transfers, NFT poller, lagging sync read; `S6b`, `L_PollersReachHead` |
| `OrderLifecycle.lag.cfg` / `.lag.live.cfg` | lag | review 6 X2: `NodeLag` - every owner / balance read that decides an order's state may be answered by a node one event behind (side re-derivation of both pollers, the re-derivation right after `POST orders`, `GET orders/sync`, the asset page); o2 is B's listing made after B bought o1's token; `S6`, `S9`, `L_EventuallyConsistent` |
| `OrderLifecycle.infra.cfg` / `.infra.step.cfg` | infra | review 8 A2 / Z11: a read path that re-checks the stored best order meets an infrastructure failure (state store / RPC / Postgres; FailBudget), the best pointer recomputed by the job, expiry, disable. Now nothing changes (503): `S10_InfraErrorChangesNothing` (a step property: every step that spends a fail budget leaves the order rows and the best pointer as they were), `S5c`; as found (`infraNoVerdict`) the catch-all nulled the pointer and nothing recomputed it |
| `OrderLifecycle.create.cfg` | create | review 7 Y3: POST orders for a maker who can not deliver at that moment (CreateChecksOwner = FALSE), one RPC / DB failure; the state is derived before the insert (`deriveAtCreate`; as found the derivation after the insert failed, was only logged and the order stayed offered: S6) |

### `ReadSession.tla` (review 7 Y4 / Y6 / Y9)

One derivation after another reading the chain through a round-robin load
balancer over a backend at the head and one `Lag` blocks behind; a backend
asked for a block it has not got answers an error. Now (`AsFound = {}`): one
head per derivation, every read pinned to it and retried at that block
(`oneHead`), a revert returned at once (`revertFinal`), a saved poller progress
above every head clamped after `ClampAfter` failing derivations
(`clampStale`) - review 8 Z10: only while the lag is continuous
(`continuousLag`: an idle period or a read that reaches the saved progress
ends it) and never for a creation-time / sync decision (`strictNoClamp`).
Properties R1 (reads at or past the required block), R2 (one block per
derivation), R3 (a revert is a verdict), R4 (no transient failure behind the
balancer), R5 (a stale progress does not stop read-path decisions for good),
R6 (a brief lag never clamps), R7 (a strict decision never reads below the
saved progress).

| config | scenario |
|---|---|
| `ReadSession.cfg` | three derivations, the chain moving on; `--as-found-only oneHead`: R2, R4 fail |
| `ReadSession.revert.cfg` | the first read reverts (burned token); `--as-found-only revertFinal`: R3 fails |
| `ReadSession.stale.cfg` | saved progress above every head; `--as-found-only clampStale`: R5 fails; `--as-found-only strictNoClamp`: R7 fails (review 8 Z10) |
| `ReadSession.lag.cfg` | review 8 Z10: brief lags of the whole endpoint (`StuckEpisodes`), separated by a read that reaches the saved progress or an idle period (`Gaps`); derivations are read paths or strict (POST orders, GET orders/sync) at random; `--as-found-only continuousLag`: R6 fails |

### `SignedOrderRepair.tla` (review 7 Y2 / Y5)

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

Interactions across scenarios (say, a forged event racing an expiry) are **not**
explored.

Action → code (paths relative to `apps/server/src/`):

| action | code |
|---|---|
| `CreateOrder` | `api/v3/order/order.service.ts:394` createOrder (target `:222`, ownership `:242`, dead on chain `:287`, end time `:448`), best orders recomputed `:729` |
| `PollNext`, `PollSave`, `PollerCrash` | `microservice/event-poller/event-poller.service.ts:195` evmPoll; progress `:330`–`:347` |
| `HHist`, `HIns` | `order.service.ts:3153` handleOrderFulfilledEvent → `core/order-state/order-state.service.ts:242` applyFill (sale rows + remaining quantity + state, one transaction) |
| `HOwn` → `XferEffect` | `order.service.ts:3204` → `api/v3/asset/asset.service.ts:2142` → `core/dao/asset-dao.ts:722` syncOwnershipFromChain → `order-state.service.ts:519` |
| `HStatus` | as found only: `order.service.ts` createFulfilledOrderHistory (status after the history row) |
| `HCancel` | `order.service.ts:3473` handleOrderCancelledEvent → `order-state.service.ts:349` applyCancel |
| `HCounter` | `event-poller.service.ts` applyEvent → `order-state.service.ts` cancelAllOf (orders with `counter < newCounter` on the emitting Seaport; `db[o].ctr` is the counter an order was signed with) |
| `HExtra` | `order-state.service.ts:141` afterTransition, `:163` refreshDerived |
| `HFail` | poller: `event-poller.service.ts:330` (failed block recorded, progress not saved past it); client: per-log `try/catch` in `order.service.ts:2513` |
| `ClientSync` | `order.service.ts:2513` syncSeaportOrderByTxHash |
| `ForgedSync` | as found only; now dropped at `order.service.ts:2595` |
| `SyncRead`, `SyncWrite` | `order.service.ts:2268` syncOrderByHash → `order-state.service.ts:451` revalidate (version check `:473`) |
| `Decide`, `Reval` | `core/order-state/order-state.ts:121` decideOpenState; chain read `order-state.service.ts:668` |
| `Close`, `CloseExp`, `Unfund`, `FinalCanc`, `FinalFill` | `order-state.service.ts:98` transition; `core/order-state/order-state.ts:41`; trigger `db/migrations/202612070001_order_status.sql:55` |
| `Disable` | `order.service.ts:3690` disableOrder → `order-state.service.ts:398` |
| `Sweep` | `order-state.service.ts:406` expireDue (cron: `tasks/order-sync/order.sync.service.ts:34`) |
| `CheckExtra` | `tasks/order-sync/order.sync.service.ts:48` _checkExtraOrder |
| `JobRead`, `JobWrite` | `core/dao/asset-extra-dao.ts:113` refreshBestOrders (row lock `:119`, then one statement); definition `:258` |
| `ViewAsset` | `api/v3/asset/asset.service.ts:979` checkAssetOrderStatus |
| `InfraFault` | `core/dao/order-dao.ts` getBestCollectionOffer (the re-check `revalidateThrottled`, its `.catch`, the outer catch); the rule: `common/errors/infrastructure-errors.ts`, guard `common/errors/infrastructure-catch.a2.spec.ts` |
| `NftNext` | `microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts:492` syncTransferredAsset (progress `:355`) → `core/dao/asset-dao.ts:722` |
| `ChainFill`, `ChainCancel`, `ChainCounter`, `ChainXfer`, `TimePasses` | the chain and its users (environment) |

Guards that can be put back to the code as found (members of `AsFound`):

| guard | as found |
|---|---|
| `statechart` | no `status` column: every writer set the flags unconditionally; `GET orders/sync` could re-activate anything; a cancel event was believed without asking Seaport |
| `syncAtomic` | `GET orders/sync` wrote a chain read made many RPC calls earlier, and compared the maker's balance with the stored `available_amount` |
| `ownerFromChain` | the ERC-721 owner (and whose listings to disable) was the event's `to` |
| `checkEmitter` | the client sync believed any log with a Seaport topic |
| `retry` | a failed handler / NFT sync was logged and the block marked done |
| `idempotent` | an existing history row ended the fill handler; the row was written before the order was updated |
| `nftInvalidates` | the NFT poller touched no order on an ERC-1155 transfer |
| `view` | the asset page check compared with `startAmount` and wrote NULL instead of recomputing |
| `bestAtomic` | best-listing recompute was a SELECT followed later by an UPDATE; no end-time filter; a fast path on create |
| `keyAfterHandle` | (`PollerProgress`) the Redis key was written before the work |
| `park` | (`PollerProgress`) no dead letters: an event that failed every time was retried forever and held its poller up |
| `transientCounts` | (`PollerProgress`) a failure of the RPC endpoint counted as an attempt: an outage longer than `EVENT_POLLER_MAX_ATTEMPTS` parked healthy events (R13) |
| `reachedCheck` | (`PollerProgress`, `PollLagging`) an empty `getLogs` answer from a node that had not reached `toBlock` was saved as done (review 2 S11) |
| `typedTransient` | (`PollerProgress`, `LooksTransient`) errors were classified by message text: a handler error that mentioned "timeout" / "429" was retried forever (S17) |
| `stallAlert` | (`PollerProgress`, `S7d_TransientStallIsReported`) an event failing transiently for ever produced only warnings (S17) |
| `counterFilter` | (`OrderLifecycle`) `CounterIncremented` cancelled every open order of the offerer, also one signed with the new counter (G12) |
| `atomicConsume` | (`AuthChallenge`) the challenge was deleted with a plain DEL after the verification |
| `infraNoVerdict` | (`OrderLifecycle`, `InfraFault`, review 8 A2 / Z11) an infrastructure failure on a read path was caught as "unknown": the best pointer was nulled and `none` cached |
| `continuousLag` | (`ReadSession`, `Gap`, review 8 Z10) the start of a lag survived idle periods: a brief lag later clamped at once |
| `strictNoClamp` | (`ReadSession`, review 8 Z10) the progress-ahead clamp applied to POST orders and GET orders/sync too |
| `keyByNonce` | (`AuthChallenge`) the challenge was stored under the address, so a second request for it replaced the pending one (S10c) |
| `counterAhead` | (`OrderLifecycle`, review 5 V1) a counter read lower than the order's was always "node behind": a listing stored with a counter Seaport never had threw a transient error at every re-derivation and stalled the poller that reached it |
| `isolateReval` | (`PollerProgress`, review 5 V1) a failing side re-derivation (another order than the event's own) failed the event, transiently, for ever |
| `cancelLogIndex` | (`PollerProgress`, review 5 V5) a re-mined cancel wrote no CANCEL row (one of the order and tx existed) and the clean-up deleted the old one |
| `abortInHandlers` | (`JobLock`, review 5 V9) only checkpoint writes checked the run: an abandoned run kept applying events |
| `pinnedReads` | (`OrderLifecycle`, `NodeLag`, review 6 X2) the owner / balance reads of `revalidate` named no block: a node one event behind kept a sold / transferred listing offered (`S6`, `S5`, `L_EventuallyConsistent`) and invalidated a buyer's listing made right after the purchase (`S9`); now every decision read is made at a node that reached the event's block / the order's `chain_read_block` / the latest observed block (`ReadPos`, `Need`) |
| `chainTimeSettle` | (`OrderLifecycle`, review 6 X17) the counter settle rule compared a block timestamp with `created_at` (the API host's clock): with that clock slow, a lagging node's lower counter looked settled and a valid order was invalidated (`S9` in `sync`, `ahead`, `counter`) |
| `retryAfterRange` | (`PollerProgress`, review 6 X16) the retries of failed side re-derivations ran in front of the event range with no budget: one whose contract hangs (`HungSide`) used up every round (`L_PollerReachesHead`, `L_EveryEventApplied` in `PollerProgress.sideretry.live.cfg`) |
| `hideParkedSide` | (`PollerProgress`, review 6 X18) an order whose side re-derivation was parked (`SidePoison`) stayed offered (`S7i_ParkedSideHidden` in `PollerProgress.sideretry.cfg`) |
| `sideBudget` | (`PollerProgress`, `SideFlood`, review 9 S1) an event re-derived every open listing of the token it moved, with no budget: N listings made the round outrun the watchdog before progress was saved, for ever (`L_PollerReachesHead`, `L_EveryEventApplied`, `L_SideFloodSettles` in `PollerProgress.sideflood.live.cfg`) |
| `stopInSideLoop` | (`PollerProgress`, `Overrun`, review 9 S1) a run abandoned by the watchdog stopped only at its next write; a re-derivation that changes nothing writes nothing, so it kept running next to the following rounds (`L_AbandonedRunsStop`) |
| `ownerOneRow` | (`AssetOwnership`, review 9 S3) the range sync and the transfer poller each found no owner row and each inserted one: two owner rows of an ERC-721 token, and the transfer back to the ghost owner was parked (`O5_OneOwnerRow`, `O6_NoParkedOwnerEvent`, `L_OwnerConverges`) |
| `ownerNewerRead` | (`AssetOwnership`, review 9 S3) the last writer won: the range sync's older read overwrote the poller's newer owner (`L_OwnerConverges` in `AssetOwnership.live.cfg`) |
| `revertBlock` | (`AssetOwnership`, review 10 T1) a reverting `ownerOf` (a burned token) came back with block 0; a sync without the poller's head wrote the burn with block 0 and it was discarded against any stored read (`O8_NoReadLostToOlder` in `AssetOwnership.burn.cfg`) |
| `readAtStored` | (`AssetOwnership`, review 10 T1) after a shallow reorg the stored `owner_read_block` was above the head a write was read at: the poller's burn was discarded and its event still marked done (`L_BurnConverges`, `L_OwnerConverges` in `AssetOwnership.burn.live.cfg`) |
| `burnRead` | (`AssetOwnership`, review 11 U1) a burn log the poller read itself was trusted: the zero address written for its head and every open listing invalidated with no read; a re-minted owner's valid listing was closed for good, and on the equal-height tie the zero address overwrote the new owner (`O10_ValidListingNotClosedByEvent` in `AssetOwnership.remint.cfg`, `L_OwnerConverges` in `.remint.live.cfg`) |
| `provDeleteGuard` | (`AssetOwnership`, review 10 T3) the provider wallet refresh deleted the row ids it recorded at its start: a row the poller had rewritten in place to another owner, or a chain-read row a lagging provider did not list (`O9_NoChainRowDeletedByUnknown`, `L_OwnerConverges`) |
| `resolveAtRead` | (`PollerProgress`, review 10 T2) the Seaport poller's retry resolved an `order-revalidate` row whatever its block: the NFT poller's deferral for a newer block, made during the retry, was erased (`S7l_DeferralNotErased`, `L_DeferralRederived` in `PollerProgress.deferrace*.cfg`) |
| `failGreatest` | (`PollerProgress`, review 10 T2) a failure upsert kept the stored block on conflict: a failure recorded for a newer block left the older one, which the retry then resolved (`S7l`, `L_DeferralRederived`) |
| `domainBound` | (`AuthChallenge`) the message had no domain and the server checked none (S10b) |
| `counterCanonical` | (`OrderLifecycle`) a stored counter could be a second spelling of the number (`"-0"`), and `cancelAllOf` skipped rows whose counter text failed `^[0-9]+$` (review 3 T8; `S6`, `S8c` in `OrderLifecycle.counter.cfg`) |
| `rangeFinality` | (`PollerProgress`, `PollSplit`) one read of a block range was final: a provider that split the header+logs batch across nodes gave an incomplete answer that passed the S11 check (review 3 T12; `S7f`, `L_EveryEventApplied` in `PollerProgress.split*.cfg`) |
| `ownerToken` | (`JobLock`) the job lock of `runExclusive` had no owner: a run whose lock expired deleted the next holder's lock (review 3 T9) |
| `supersedeSale` | (`PollerProgress`, `Reorg`) a fill re-mined at another log index by a reorg inside the confirmation window added a second sale row (review 4 U9; `S9`, `L_OneSaleRowPerFill` in `PollerProgress.reorg*.cfg`) |
| `resyncFirstRead` | (`PollerProgress`, `Reorg`) a re-read synced only the holders the new logs named; one named only by the vanished log kept a stale balance (review 4 U19; `S10`, `L_NoStaleHolding`) |
| `watchdog` | (`JobLock`) no maximum run time: a hung run renewed its lock for ever (review 4 U18; `L4` in `JobLock.live.cfg`) |
| `counterLag` | (`OrderLifecycle`, `ReadCounters`) any counter mismatch cancelled an order: a lagging node answering the counter from before an increment cancelled an order signed with the new one, for good (review 4; `S8`, `S8b`, `S9` in `OrderLifecycle.counter.cfg` / `.sync.cfg`) |
| `checkBeforeWrite` | (`JobLock`) the pollers' second read wrote its rewind without `run.check()` (review 4 U18; `L5`) |
| `retryOnTimer` | (`SignedOrderRepair`, review 8 Z5) a start that found the step's job lock held (or could not take it: Redis error) skipped the repair, the hash check and the sweep until the next process start (`R5_StepNeverSkipped` in `.restart.cfg`; `L2`, `L3` in `.restart.live.cfg`) |
| `retryDeferred` | (`SignedOrderRepair`, review 8 Z5) a deferred search (time box) was looked at again only at the next start (`L2` in `SignedOrderRepair.restart.live.cfg`) |

Each guard is load-bearing: `--as-found-only <guard>` makes at least one property
fail (`verification/evidence/2026-12-07-post-fix/tlc-one-guard-as-found.txt`).

Constants used only for mutation tests: `HasUniqueIndex`, `AbsoluteFill`,
`CreateChecksOwner` (all `TRUE` = the code).

Review 6 additions. `OrderLifecycle`: constant `NodeLag` (`FALSE` in every
config but `lag*`), variable `cBalPrev` (balances before the last log entry:
what a node one event behind answers), row field `rb` (the block of the read
the order's state was derived from = `seaport_order.chain_read_block`; set at
creation, raised by every changing re-derivation; tracked only with
`NodeLag`). Only owner / balance reads lag in the model (Seaport's status and
counters are read at the head; the counter lag is `ReadCounters`, review 4).
With `NodeLag` the re-derivation right after `CreateOrder` is modelled (without
it it is the identity). `PollerProgress`: constants `HungSide`, `SidePoison`
(`{}` in every config but `sideretry*`), variables `side` (the
`order-revalidate` dead letter of a block's failed side re-derivation),
`sattempts`, `hidden`, `broken` (circuit breaker); actions `RetrySide`,
`HungRetry` (as found only), `SideFixed`.

Review 9 additions. `PollerProgress`: constants `SideFlood` (blocks whose
event reaches more listings than a round can re-derive) and `OverrunBudget`
(watchdog abandonments for another reason), variable `zombies` (abandoned runs
still running), actions `FloodOverrun` (as found only), `Overrun`,
`ZombieStops`; configs `PollerProgress.sideflood*.cfg` (`{}` / `0` in every
other config). New module `AssetOwnership.tla` (configs `AssetOwnership.cfg`,
`.live.cfg`): one ERC-721 token, the transfer poller and the range sync as
two writers.

Review 10 additions. `AssetOwnership`: the chain is a branch of blocks
(`own`, head `chainBlock`, `top`) with burns (`BurnBudget`), empty blocks,
shallow reorgs (`ReorgBudget`; `Remine`, and `Recheck`: the U19 re-sync of a
token whose event block a reorg removed) and two more writers: an ownership
sync without the poller's head (`SyncBudget`) and the provider wallet
refresh (`ProvBudget`, unknown age); ghosts `lost`, `chainDel`; properties
`O8_NoReadLostToOlder`, `O9_NoChainRowDeletedByUnknown`, `L_BurnConverges`;
configs `AssetOwnership.burn*.cfg` (the new constants are `0` in the review
9 configs). Assumption of the model: no owner read is in flight across a
reorg that removes its own block (`verification/backlog.md`, equal-height
reads of two branches). `PollerProgress`: constant `DeferRace` (`0` in every
config but `deferrace*`), variables `dq`, `dch`, `nfth`, `rsc`, `rsb`,
`rrb`, `ost`, `owed`, `lostDef` (one order's `order-revalidate` row, the
Seaport poller's retry and the NFT poller's deferral under separate locks);
properties `S7l_DeferralNotErased`, `L_DeferralRederived`.

Review 11 additions. `AssetOwnership`: constants `MintBudget` (the contract
re-issues the burned id: `Mint`) and `ListBudget` (one listing, created by the
owner at the head: `List`); variables `pendMint` (a re-mint log after an
unapplied burn log; the poller applies the two in either order), `pBurn`,
`lst`, `lMaker` and the ghost `badInval`; property
`O10_ValidListingNotClosedByEvent` and `L_ListingFollowsOwner`; configs
`AssetOwnership.remint*.cfg` (no reorg, no transfer; the new constants are
`0` in the other four `AssetOwnership` configs). The sync without the
poller's head writes no listing in the model (its re-derivation reads the
chain as before and after the fix).

`run-tlc.sh` exits non-zero (review 6 X22) when a config is missing or
unreadable or lists no property (3, `MISSING` / `ERROR` line), when TLC could
not check a config (3), when no config was run (4) or when the summary has no
`HELD` / `VIOLATED` line (5). `VIOLATED` alone exits 0: whether it is expected
is `scripts/verify.sh`'s check against `expected-violations.txt`.
`TLC_EXTRA_CFGS="X.cfg ..."` appends configs to the run (used by
`scripts/prove-gates.sh` to show a missing config turns the gate red).

Deliberately left out: offers and collection offers (only listings); bundles;
more than one token; more than two orders; `OrderValidated`; approvals (assumed
granted — in the code a missing approval is `unfunded`, like a missing balance);
burns; chain reorganisations; the 30 s Redis event key (it is in
`PollerProgress`); the poller's batch of up to 100 blocks and its concurrency of 5
(one event at a time here); the collection-level caches; prices other than "o2 is
cheaper"; real time (expiry is a flag that flips once); the client's own
pre-flight validation; the version counter of `revalidate` (its effect — read and
write behave as one step — is what `SyncWrite` models). `ClientSync` applies the
transfer-log effect before the fill handler, whereas the code runs the logs of one
receipt concurrently.

### `PollerProgress.tla`

The checkpoint (`poller_progress.last_polled_block`) and the Redis key
`event:<chain>:<tx>:<logIndex>` of the Seaport poller
(`microservice/event-poller/event-poller.service.ts:195`–`:388`), with handler
errors, crashes and key expiry, and the dead letters of both pollers
(`common/utils/poller-retry.ts`): attempts per event, parking after
`MaxAttempts`, the operator's re-queue, and a poisoned block whose cause can be
fixed. Configs: `PollerProgress.cfg` / `.live.cfg` (no poison: the strict S7 and
"every event applied" hold) and `PollerProgress.poison.cfg` / `.poison.live.cfg`
(block 2 poisoned: progress only past applied-or-parked events, the poller
reaches the head, every event applied or parked, a re-queued event is applied
once its cause is fixed). One block = one event; the handler's effect is one
boolean. Leaves out: backoff timing, several Seaport addresses sharing one
progress row, RPC errors before the handler, reorgs.

Range finality (review 3 T12): `prog` is the READ checkpoint, `fin` the FINAL
one (`poller_range_read`, `common/utils/poller-logs.ts` `confirmRanges`).
`PollSplit` is a provider that splits the header+logs batch across nodes: the
first read misses the event although the S11 check passes. `Recheck` is the
second read, once the range is `EVENT_POLLER_CONFIRMATIONS` blocks deeper: the
same answer makes the range final, a different one sends `prog` back to `fin`.

Reorg inside the window (review 4 U9 / U19): `Reorg(b)` gives a block that is
not final yet another version of its log (`chainv`: the fill re-mined at
another log index, a transfer to another holder). `rows` are the sale rows
per log version, `stale` the holders a vanished log named, `tg` the targets
stored in `poller_range_target`. `PollerProgress.reorg.cfg` /
`.reorg.live.cfg` (`ReorgBudget = 1`): `S9a` (a recorded sale is never
lost), `S9` / `L_OneSaleRowPerFill` (one sale row per fill, of the log the
chain has), `S10` / `L_NoStaleHolding`. Reorgs deeper than the window
(`b <= fin`) are not modelled (decision 11).
`PollerProgress.split.cfg` / `.split.live.cfg` (`SplitBudget = 1`): `S7f` (the
final checkpoint only past applied-or-parked events), `S7g` (final <= read),
every event applied, both checkpoints reach the head. Strict `S7` on `prog` is
not listed there: the read checkpoint may pass a missed event until the second
read. Assumption, stated in the module: a node that answers is fewer than N
blocks behind the head, so the deeper read is complete.

### `JobLock.tla`

The job lock of `common/utils/run-exclusive.ts` (review 3 T9): three replicas,
one expiry of a holder's lock while it runs (a stall longer than the TTL).
`L1` no run deletes another run's lock, `L2` two runs overlap only if one of
them lost its lock, `L3` the key always belongs to a running replica,
`L5` no checkpoint write after the run was told to stop (review 4 U18).
`JobLock.live.cfg`: `L4` a run that hangs does not hold the lock for ever
(watchdog after `MAX_RUN_TTLS` × TTL, review 4 U18).
Renewal timing is not modelled (no clocks): that a run longer than its TTL
keeps its lock and that a lost lock aborts the run is tested against a real
Redis (`run-exclusive.dbtest.ts`).

### `AuthChallenge.tla`

Two sign-in requests carrying any message an attacker can produce (any nonce,
any domain) and two `challenge/get` calls for the same address, against
`api/v3/auth/auth.service.ts` `verifyOneTimeChallengeEth` (EIP-4361 message
keyed by nonce; domain check; GET, verify, atomic take). S10 used once, S10b
JWTs only for the configured domain, S10c a pending challenge is never
replaced. Leaves out: challenge TTL (only removes keys), the URI / chain id
checks (same shape as the domain check), JWT lifetime.

## Is the model itself sound?

* **Deadlock.** `CHECK_DEADLOCK TRUE` in every config. The only allowed
  stuttering is `Done`, enabled when the system is quiescent, so TLC would report
  any state in which work is pending and nothing can move. None was reported.
* **Not vacuous.** Every property was seen to fail at least once: on the code as
  found (`--as-found`), or after putting back or breaking the one guard that makes
  it true (`--as-found-only <guard>`, `--set`).
* **Same model as before, for the code as found.** `--as-found` gives the same
  verdicts and the same state counts as the baseline run that produced the
  findings (`verification/evidence/2026-12-07-tlc-baseline/`): the update did not
  change what the old behaviour means. (Since review 3 the state counts are
  larger: `OrderLifecycle` rows carry `canon`, `PollerProgress` carries `fin`
  and `rd`, and `--as-found` also puts back `counterCanonical`,
  `rangeFinality` and `ownerToken`; the verdicts of the old properties are the
  same.)
* **Two of the first fixes tried in the model were wrong** (comparing the maker's
  ERC-1155 balance with the `available_amount` column instead of Seaport's
  remaining quantity, in the NFT poller and in the page-view check). The code
  compares with Seaport's figure everywhere (`decideOpenState`).
