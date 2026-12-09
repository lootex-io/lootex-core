# TLC findings

What the model checker reported against the model of the code **as found**, what
of that is real, and what held.

* Models and how to run them: `specs/README.md`.
* Run of record: 2026-12-07, `specs/run-tlc.sh` (as found, 60 s), `--fixed` (11 s),
  ten `--without <switch>` runs (157 s), three mutation runs. Raw summaries and
  every counterexample: `verification/evidence/2026-12-07-tlc-baseline/`.
* Code snapshot: 2026-12-07 17:42 (hashes in `statechart-order.md`). The server was
  being changed during this work; four things found earlier in the day were fixed
  by the other worker before the snapshot and are listed in section 5, not here.

**Read this first.** TLC checks the model, not the code. Sections 1–4 are the
analysis of the code **as found** (snapshot 2026-12-07 17:42) and are kept as
written: "CONFIRMED IN CODE" there means the implementation was re-read, nothing
more. Since then every finding has been reproduced against the running e2e stack
(or, for F8, against Postgres) and fixed; each finding below carries a **Status**
line, and section 0 is the summary. A property that "held" held for a model with
one token, at most two listings, at most three chain events and at most one or
two faults per run.

## 0. Status after the fix pass (2026-12-07)

Paths in the status lines are relative to `apps/server/src/` unless they start
with `db/` or `e2e/`. Evidence (red runs on the code as found, TLC summaries):
`verification/evidence/2026-12-07-post-fix/`.

| finding | reproduced against the running system | fixed | regression test |
|---|---|---|---|
| F1 | yes (e2e + RPC proxy) | yes | `12-findings` F1 |
| F1b | yes (e2e + RPC proxy) | yes | `12-findings` F1b |
| F2 | yes (e2e, replay variant) | yes | `12-findings` F2 |
| F3 (+ C2) | yes (e2e, hostile contracts on the fork) | yes | `12-findings` F3 |
| F4 | yes (e2e + RPC proxy, both pollers) | yes | `12-findings` F4, F4 (NFT poller) |
| F5 | yes (e2e + RPC proxy) | yes | `12-findings` F5 |
| F6 | yes (e2e) | yes | `12-findings` F6 |
| F7 | yes (e2e) | yes | `12-findings` F7 |
| F8 | yes (Postgres-backed test with a forced interleaving; not e2e) | yes | `asset-extra-dao.dbtest.ts` |
| F9 | yes (e2e, poller killed mid-handler) | yes | `12-findings` F9 |
| F10 | yes (e2e, contract wallet) | yes | `12-findings` F10, `auth.service.spec.ts` |

The model now describes the fixed code by default; `specs/run-tlc.sh --as-found`
runs the model the findings were found on and gives the same verdicts and state
counts as the baseline (47 violated). On the code as it is now: 116 (property,
scenario) pairs, **114 hold, 2 violated** — `S5_BestListingValid_Strict`
(violated by design, section 2) and `P2_OnceDeadStaysDead_Quiescent` (can not
hold; decision 2 is checked as `P2b_ClosedIsNotOffered` and
`S1b_ClosedNeverReopens`, which hold). `P1_DisabledStaysDisabled` now holds.
Putting any single guard back to "as found" makes at least one property fail
again (`evidence/2026-12-07-post-fix/tlc-one-guard-as-found.txt`).

Observations of section 5: C1 fixed (`tasks/order-sync/order.sync.service.ts:48`,
a join instead of an unordered `LIMIT 1000`), C2 fixed with F3, C3 fixed
(`core/order-state/order-state.service.ts:406`, loops until done), C4 fixed
(`api/v3/order/order.service.ts:3690`, decision 4; every transition recomputes
the best orders of all assets of the order), C5 fixed (`order.service.ts:1573`,
filters on `status = filled`), C6 fixed (`common/utils/chain.config.ts`
`seaportVersion`, `order.service.ts:1142`; unit test `order.service.spec.ts`),
C7 fixed (`core/order-state/order-state.ts:66`: full fill is `totalFilled =
totalSize`, not "an item reached 0"), C8 untouched (left to the lint work),
C9 fixed (ownership question 14,
`event-poller-nft-transfer.service.ts:738`).

### 0a. Poison pill: bounded retry and dead letters (2026-12-07, later)

After the F4 fix a permanently failing event held its poller up for good.
`specs/PollerProgress.tla` now models attempts, parking in `poller_dead_letter`,
the operator's re-queue and a fixable poisoned block (configs
`PollerProgress.poison.cfg`, `PollerProgress.poison.live.cfg`; guard `"park"`
= as found, no dead letters). On the code now the whole suite gives **123 hold,
2 violated** (the same two as above; `specs/expected-violations.txt`), in
`specs/out/now/summary.txt`; evidence in the newest
`verification/evidence/*-verify/tlc.summary.txt`. Checks that the new
properties can fail:

* `specs/run-tlc.sh --as-found-only park PollerProgress.poison.live.cfg`:
  `L_EveryEventAppliedOrParked` and `L_PollerReachesHead` VIOLATED (the poller
  re-tries the poisoned block forever), `L_RequeuedIsApplied` holds vacuously.
* `specs/run-tlc.sh --set 'MaxAttempts = 1' PollerProgress.cfg`:
  `S7_ProgressOnlyPastApplied` VIOLATED — with a budget smaller than the
  transient failures an event that would have succeeded is parked; the weaker
  `S7_ProgressOnlyPastAppliedOrParked` still holds. This is the trade-off of
  `EVENT_POLLER_MAX_ATTEMPTS`.

### 0b. Review 2: lagging logs node, typed transient errors, stall alert (2026-12-07)

`specs/PollerProgress.tla` gained three environment / guard pairs (all
`PollerProgress*.cfg` set the new constants `LagBudget`, `LooksTransient`,
`StallAfter`):

* `PollLagging` (S11): the node that serves `getLogs` has not reached `to`.
  Guard `"reachedCheck"` as found = the empty answer is saved as done. Now the
  header of `to` is asked in the same JSON-RPC batch and its absence is an RPC
  error (`common/utils/poller-logs.ts`).
  `--as-found-only reachedCheck`: `S7_ProgressOnlyPastApplied`,
  `S7_ProgressOnlyPastAppliedOrParked` (`PollerProgress.cfg`),
  `L_EveryEventApplied` (`.live`), `L_TransientOnlyIsApplied`,
  `L_EveryEventAppliedOrParked` (`.outage.live`) VIOLATED.
* `LooksTransient` (S17): a poisoned block whose error text reads like an RPC
  error. Guard `"typedTransient"` as found = classified by text, retried
  forever. `--as-found-only typedTransient`: `L_EveryEventAppliedOrParked`,
  `L_PollerReachesHead` (`.poison.live`) VIOLATED.
* `tfails` / `stalled` with the new invariant `S7d_TransientStallIsReported`
  (S17): an event that failed transiently `StallAfter` times is reported, and
  (S7c, unchanged) never parked. Guard `"stallAlert"` as found = only warnings.
  `--as-found-only stallAlert`: `S7d_TransientStallIsReported` VIOLATED in
  `PollerProgress`, `.poison`, `.outage`.

On the code now (`specs/run-tlc.sh`, all scenarios): **147 hold, 2 violated**
(the two of `specs/expected-violations.txt`), 0 errors.

### 0c. Review 3: canonical counter, range finality, job lock (2026-12-08)

* `OrderLifecycle`, guard `"counterCanonical"` (T8): rows carry `canon`; as
  found a counter stored as `"-0"` escaped the text filter of `cancelAllOf`.
  New invariant `S8c_CounterCancelsAllOlder_Quiescent` (`.counter.cfg`).
  `--as-found-only counterCanonical`: `S6`, `S8c` VIOLATED.
* `PollerProgress`, env action `PollSplit` and guard `"rangeFinality"` (T12):
  a provider that splits the header+logs batch across nodes passes an
  incomplete answer; now a range is final only after a second, deeper read
  with the same logs (`fin`, `Recheck`, `poller_range_read`). New `S7f`,
  `S7g`, `L_FinalReachesHead`; configs `PollerProgress.split.cfg` /
  `.split.live.cfg`. `--as-found-only rangeFinality`: `S7f`,
  `L_EveryEventApplied` VIOLATED. `--as-found-only reachedCheck` now violates
  only S7 on the read checkpoint (the second read repairs the liveness).
* New module `JobLock` (T9), guard `"ownerToken"`: `L1_NoForeignRelease`,
  `L2_OverlapOnlyAfterExpiry` VIOLATED as found, held now.

On the code now (`specs/run-tlc.sh`, all 22 scenarios): **170 hold, 2
violated** (the two of `specs/expected-violations.txt`), 0 errors.
Evidence: `verification/evidence/2026-12-08-review-fixes-3/tlc/`.

### 0d. Review 4: reorg inside the window, hung jobs (2026-12-08)

Model first, then code (traces in
`verification/evidence/2026-12-08-review-fixes-4.parts/tlc/`).

* `PollerProgress`, env action `Reorg(b)` (`ReorgBudget`): a block not final
  yet gets another version of its log (`chainv`). New variables `rows` (sale
  rows per log version), `stale` (holders a vanished log named), `tg`
  (stored targets). Configs `PollerProgress.reorg.cfg` / `.reorg.live.cfg`.
  - guard `"supersedeSale"` (U9): as found a re-mined fill added a second
    sale row. `--as-found-only supersedeSale`: `S9_OneSaleRowPerFill_Quiescent`,
    `L_OneSaleRowPerFill` VIOLATED. Now held, and `S9a_SaleRowNeverLost`.
  - guard `"resyncFirstRead"` (U19): as found the re-read synced only what the
    new logs named. `--as-found-only resyncFirstRead`:
    `S10_NoStaleHolding_Quiescent`, `L_NoStaleHolding` VIOLATED.
  - **TLC refuted the first fix tried** (re-sync the first read's targets
    when the second read differs): a crash after the apply and before the
    range record, then a reorg, then a re-read that matched its own second
    read, left the holder stale for good (trace
    `first-attempt-resync-at-rewind.PollerProgress.reorg.S10.trace.out`). The
    fix modelled and implemented instead: targets stored before the apply,
    kept until the block is final, synced by every read of the block (`tg`).
    Also held with `--set 'ReorgBudget = 2'` (two reorgs).
* `JobLock`: hang / resume of a run, `Detect` (renewal sees the loss),
  `Watchdog`, `Write` / `ZombieWrite`.
  - guard `"watchdog"` (U18): `--as-found-only watchdog JobLock.live.cfg`:
    `L4_HungRunReleasesLock` VIOLATED (the hung run renews for ever).
  - guard `"checkBeforeWrite"` (U18): `--as-found-only checkBeforeWrite`:
    `L5_NoWriteAfterStop` VIOLATED (the second read's rewind after the lock
    was lost).
  - new config `JobLock.live.cfg` (fairness: watchdog, renewal, a run that
    is not hung ends).
* `OrderLifecycle`, `ReadCounters` (a node that is behind answers the
  counter from before the last increment; used by `GET orders/sync`) and
  guard `"counterLag"` (decideOpenState review): as found any counter
  mismatch cancelled. `--as-found-only counterLag` on `.counter.cfg` and
  `.sync.cfg`: `S8_NoPhantomFacts`, `S8b_CounterCancelsOnlyOlder`,
  `S9_NoFalseDelisting` VIOLATED (increment, order signed with the new
  counter, sync read from a lagging node → cancelled). Now: only a higher
  counter cancels, a lower one writes nothing; all held.

### 0e. Review 5: counter ahead, isolated side re-derivations, re-mined cancels, abandoned runs (2026-12-08)

Model first, then code. Counterexamples on the old behaviour (each guard as
found, the rest as now) were saved with the round's worker notes
(`r5/red/V1-tlc-red`, `V1-tlc-red-poller`, `V5-tlc-red`, `V9-tlc-red`); the
coordinator copies them into the round's evidence folder.

* `OrderLifecycle`, env action `LegacyAheadOrder` (`AheadBudget`): a legacy
  listing stored with a counter above its maker's (the code before review 4
  did not check it). `Decide` takes `settled` (the counter was read at a
  block after the order was stored: the current counter; a lagging node's
  read is not settled). Sys action `AheadSweep` (the start-up check);
  `RetryStuck` (as found: the poller retries for ever). Configs
  `OrderLifecycle.ahead.cfg`, `.ahead.live.cfg`; properties
  `S6b_NoCounterAheadOffered_Quiescent`, `L_PollersReachHead`.
  - guard `"counterAhead"` (V1): `--as-found-only counterAhead`:
    `S5_BestListingValid_Quiescent`, `S6_NoUnbuyableOffered_Quiescent`,
    `S6b` VIOLATED (the order stays offered); on `.ahead.live.cfg`
    `L_PollersReachHead`, `L_EventuallyConsistent`,
    `L_OwnerEventuallyCorrect` VIOLATED (a transfer of its token: the NFT
    poller stutters in front of the event for ever). Now all held.
* `PollerProgress`, constant `SideStuck` (events whose handler also
  re-derives an order that can not be re-derived), variable `flagged`;
  configs `PollerProgress.sidestuck.cfg`, `.sidestuck.live.cfg`; properties
  `S7h_SideFailureRecorded`, `L_SideStuckDoesNotStall`.
  - guard `"isolateReval"` (V1): as found the side failure failed the event,
    transiently, every time (never parked). `--as-found-only isolateReval
    PollerProgress.sidestuck.live.cfg`: `L_SideStuckDoesNotStall`,
    `L_EveryEventApplied`, `L_PollerReachesHead`, `L_FinalReachesHead`
    VIOLATED. Now held.
* `PollerProgress`, constant `CancelBlocks`; configs
  `PollerProgress.reorgcancel.cfg`, `.reorgcancel.live.cfg`. `Save`'s
  clean-up now models the code exactly (other log indexes of an applied
  transaction are deleted, without looking whether the row of the answered
  version exists).
  - guard `"cancelLogIndex"` (V5): as found the re-mined cancel wrote no row
    (a row of the order and tx existed). `--as-found-only cancelLogIndex`:
    `S9a_SaleRowNeverLost`, `S9_OneSaleRowPerFill_Quiescent`,
    `L_OneSaleRowPerFill` VIOLATED (no CANCEL row left). Now held; the
    existing `.reorg*.cfg` (fills) still hold with the exact clean-up.
* `JobLock`, env action `EffectWrite`, ghost `badEffect`, property
  `L5b_NoEffectAfterStop`.
  - guard `"abortInHandlers"` (V9): `--as-found-only abortInHandlers
    JobLock.cfg`: `L5b_NoEffectAfterStop` VIOLATED (a run that lost its lock
    or was abandoned by the watchdog still applies events). Now held.
* Full default run after the change: 226 HELD, the 2 expected violations of
  `specs/expected-violations.txt` and nothing else.

## 1. Result in one table

114 (property, scenario) pairs were checked on the code as found: **67 held,
47 violated**. Of the 47, 44 are violations of properties from section A of
`invariants.md`; they come from the 11 root causes below. The other three are the
two product-decision properties and the strict form of S5, which cannot hold.

| property | as found | with all fix switches |
|---|---|---|
| S1 no resurrection | violated (sync, erc1155) | held |
| S2 no double fill record | **held** (8 scenarios) | held |
| S3 no stale overwrite | violated (writers, transfer, replay, forge) | held |
| S4 filled ≤ amount | **held** (8 scenarios) | held |
| S5b best listing valid at quiescence | violated (writers, sync, transfer, erc1155, erc1155x) | held |
| S5c best listing is the cheapest | violated (writers, transfer, replay, best) | held |
| S6 nothing unbuyable offered at quiescence | violated (writers, sync, transfer, erc1155, erc1155x) | held |
| S7 progress only past applied events | violated (writers, transfer, replay, erc1155, erc1155x; PollerProgress) | held |
| S8 no phantom facts | violated (forge) | held |
| S9 no false delisting | violated (replay, forge, erc1155, erc1155x) | held |
| S10 challenge used once | violated | held |
| L1 events reflected (quiescence form and `L_EventuallyConsistent`, `L_EveryEventApplied`) | violated | held |
| L2 owner reflected (quiescence form and `L_OwnerEventuallyCorrect`) | violated | held |
| P1, P2 (product decisions) | violated | violated — they need an answer, not a fix |
| S5 strict (every state) | violated | violated — by design, see 4 |

## 2. Violations, by root cause

Each root cause was isolated by switching on every fix except one
(`evidence/…/tlc-minus-one-matrix.txt`); the traces quoted are those minimal ones.
Severity is for a marketplace: **funds** (someone can lose money), **price**
(a wrong price or sale is shown), **unbuyable** (something is offered that cannot
be bought, or something buyable is hidden), **cosmetic**.

None of the findings lets anyone take funds or NFTs: settlement is Seaport's, and
the client refuses to send a fulfilment anywhere else
(`apps/client/src/sdk/marketplace/fulfill-orders.ts:88,155`). What they damage is
the order book — what is shown, at what price, and whether it can be bought.

### F1 — `GET orders/sync` writes an old chain read over a newer state

**Status (2026-12-07, after the fix pass):** REPRODUCED yes (e2e, stale `getOrderStatus` answer held back by the RPC proxy: the cancelled order came back as fillable). FIXED at `core/order-state/order-state.service.ts:451` (`revalidate`: closed/final orders are left alone, the write is conditional on the row version read before the chain, `:473`) and `:98` (`transition`: conditional `UPDATE … WHERE status IN (…)`), called from `api/v3/order/order.service.ts:2268`; database trigger `db/migrations/202612070001_order_status.sql:55`. Regression test: `e2e/tests/12-findings.test.ts:67` "F1: an orders/sync that read the chain before a cancel does not bring the order back"; `core/order-state/order-state.spec.ts`; `core/order-state/order-state.service.dbtest.ts`.

*Properties:* S1, S5b, S6, L1 (scenario sync; also erc1155). *Switch:* `syncAtomic`.

1. Maker lists the NFT; the order is Active.
2. Anyone calls `GET /api/v3/orders/sync?hash=…`. The server reads the row and
   Seaport's status: not cancelled, not filled.
3. Maker cancels on chain.
4. The event poller processes `OrderCancelled`: `is_fillable=false, is_cancelled=true`.
5. The request from step 2 finishes its remaining RPC calls and writes what it
   computed in step 2: `is_fillable=true, is_cancelled=false`.
6. Nothing ever corrects it: the cancel event is done. The cancelled order is the
   asset's best listing until it expires or someone syncs it again.

The same happens with a fill instead of a cancel (step 3).

*Code:* `api/v3/order/order.service.ts:2501`. Chain read at `:2542`, then balance,
signature and approval calls (`:2547-2721`), then an unconditional
`UPDATE … SET is_fillable, is_expired, is_cancelled, is_validated WHERE hash, chain_id`
at `:2725`. No transaction, no re-read, no version.
*Confirmed:* **CONFIRMED IN CODE.** The window is the duration of several
sequential RPC calls (signature validation alone is an `eth_call`). The endpoint
is public and the client calls it whenever its pre-flight check fails
(`apps/client/src/features/purchase/purchase-modal.tsx:117`).
*Severity:* **unbuyable** / **price** — a cancelled or sold listing is shown as the
floor; buying it reverts on chain (gas lost). Low probability per call, no way to
recover without another sync.
*Smallest fix:* make the write monotone — never set `is_fillable=true` or
`is_cancelled=false` from this path when the row already says cancelled, and do
the chain read and the write inside one transaction with `SELECT … FOR UPDATE` on
the order row. One function.

### F1b — `GET orders/sync` right after an ERC-1155 partial fill delists the rest

**Status (2026-12-07, after the fix pass):** REPRODUCED yes (e2e, poller stalled through the proxy: the remaining unit was delisted). FIXED at `core/order-state/order-state.ts:121` (`decideOpenState` compares the balance with `remainingAmount`, Seaport's figure) via `order-state.service.ts:451`. Regression test: `e2e/tests/12-findings.test.ts:98` "F1b: orders/sync right after an ERC-1155 partial fill keeps the rest listed"; `order-state.spec.ts` "after a partial fill the maker only needs the remaining units".

*Property:* S9 (scenario erc1155). *Switch:* `syncAtomic`.

1. Maker holds 2 units and lists both. A buyer buys 1. Maker now holds 1, Seaport
   says 1 of 2 filled.
2. Before the fill handler has updated `available_amount` (still 2), anyone calls
   `GET orders/sync`.
3. The server compares the maker's balance (1) with `available_amount` as loaded
   at the start (2): "offerer amount not enough" → `is_fillable=false`.
4. The fill handler later sets `available_amount=1` but never sets
   `is_fillable=true`. The remaining unit is valid on chain and hidden.

*Code:* `order.service.ts:2593` compares with `asset.availableAmount` of the row
read at `:2506`, although the fresh value was computed a few lines above
(`:2558`) and is being written without `await` (`:2565`).
*Confirmed:* **CONFIRMED IN CODE**, for makers who list everything they hold.
*Severity:* **unbuyable** (a valid listing disappears until someone syncs again).
*Smallest fix:* compare with the value computed at `:2558`.

### F2 — the ERC-721 owner is taken from an event argument, and the endpoint that does it is public

**Status (2026-12-07, after the fix pass):** REPRODUCED yes (e2e, replay variant: owner became the old recipient and the valid listing was disabled; the out-of-order variant was not reproduced separately — same code path). FIXED at `core/dao/asset-dao.ts:722` (`syncOwnershipFromChain`: owner from `ownerOf`, `:760`; the three copies of `transferAssetOwnershipOnchain` are gone, `api/v3/asset/asset.service.ts:2142` delegates). Regression test: `e2e/tests/12-findings.test.ts:127` "F2: replaying an old transfer through orders/sync changes neither owner nor listing".

*Properties:* S3, S9, L2 (scenarios replay, writers, transfer). *Switch:* `ownerFromChain`.

Replay (S9, S3):
1. Token moves A → X and later X → A (two ordinary transfers, any time in the past).
2. A, the owner, lists it. The listing is valid.
3. Anyone calls `PUT /api/v3/orders/sync/<chainId>/<hash of the first transfer>`.
4. The server walks the logs of that old receipt, finds `Transfer(A → X)`, stores
   X as the owner and disables every listing of the token whose maker is not X —
   that is A's valid listing.
5. The owner shown is X until the token moves again; the listing stays hidden
   until someone calls `GET orders/sync` for it.

Out of order (S3, L2):
1. A's listing is bought by B; B immediately sells or transfers to C.
2. The NFT poller is ahead of the Seaport poller: it has already stored C.
3. The Seaport poller reaches the first fill and stores its recipient, B.
4. The NFT poller is past both transfers; B stays the stored owner.

*Code:* `order.service.ts:3214-3239` (every ERC-721 `Transfer` log of any receipt),
`:3912` (fill handler) → `api/v3/asset/asset.service.ts:2195`; the ERC-721 branch
at `:2276-2309` writes `ownerAddress: toAddress` and calls
`disableErc721ListingsOfFormerOwners(assetId, toAddress)` (`core/dao/asset-dao.ts:694`).
The NFT poller's own path reads `ownerOf` (`asset-dao.ts:265-289`).
*Confirmed:* **CONFIRMED IN CODE** for the replay — no auth, no check that the
transaction is recent, no check against the chain. The only limit is a 15 s cache
on identical arguments (`asset.service.ts:2191`). The out-of-order variant is
**CONFIRMED IN CODE** as possible but needs the Seaport poller (10 s interval)
to lag the NFT poller (5 s) across two transfers of one token.
*Severity:* **unbuyable** — anyone can delist any ERC-721 listing whose token has
ever been transferred by replaying a public transaction hash, as often as they
like; plus a wrong owner on the asset page. No funds at risk.
*Smallest fix:* in the ERC-721 branch read `ownerOf` and use that (as
`syncAssetOnChain` already does) instead of `toAddress`. Two call sites, one helper.

### F3 — `PUT orders/sync/:chainId/:txHash` believes any log that looks like a Seaport event

**Status (2026-12-07, after the fix pass):** REPRODUCED yes (e2e, a log-emitting contract placed on the fork: forged `OrderCancelled` cancelled the order; C2 reproduced with a contract answering "cancelled"). FIXED at `api/v3/order/order.service.ts:2526` / `:2595` (logs not emitted by the configured Seaport are dropped; other chain ids rejected), `:3153` (the handler also requires the emitter to be the order's own Seaport), `order-state.service.ts:349` (`applyCancel` records a cancel only if Seaport confirms it); C2: `order.service.ts:2268` ignores the caller's `exchangeAddress`. Regression test: `e2e/tests/12-findings.test.ts:145` "F3: events that only look like Seaport events are ignored".

*Properties:* S8, S9; with a forged fill also S3 and L2 (scenario forge). *Switch:* `checkEmitter`.

1. Maker has an Active listing with hash H.
2. An attacker's own contract emits `OrderCancelled(H, maker, zone)` in some
   transaction T.
3. The attacker calls `PUT /api/v3/orders/sync/<chainId>/T`.
4. The server matches `topics[0]`, runs the cancel handler:
   `is_fillable=false, is_cancelled=true`. Seaport knows nothing about it.

With a forged `OrderFulfilled(H, …, offer = [any token], recipient = attacker)`:
a SALE history row with an invented price is stored (it feeds volume and trading
boards), and for an ERC-721 the "recipient" becomes the stored owner (F2).
Seaport's real status is read afterwards, so the order itself is not marked filled.

*Code:* `order.service.ts:3051` and `:3081` compare only `log.topics[0]`;
`log.address` is passed on as `exchangeAddress` (`:3070`) and is used for nothing
but a label (`:3796`). The poller is not affected: it queries logs of the
configured Seaport address only (`microservice/event-poller/event-poller.service.ts:203`).
*Confirmed:* **CONFIRMED IN CODE.** Requires deploying a contract on the same
chain; the endpoint needs no login.
*Severity:* **unbuyable** (any listing or offer can be marked cancelled by anyone)
and **price** (invented sales). No funds at risk.
*Smallest fix:* skip logs whose `address` is not in
`ActiveChainConfig.contracts.seaport` — one `if` before each of the two branches.
The same parameter problem exists in `GET orders/sync`, see C2.

### F4 — a failed event handler is logged, skipped, and the block is marked done

**Status (2026-12-07, after the fix pass):** REPRODUCED yes (e2e, one injected RPC failure in the poller's handler: the cancel was never applied; NFT poller: owner stayed wrong). FIXED at `microservice/event-poller/event-poller.service.ts:330`–`:347` (progress stops in front of the first failed block) and `microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts:355` (same), `:492` (`syncTransferredAsset` reports failure; ownership no longer depends on the metadata fetch). Later the same day: a permanently failing event no longer blocks the poller — bounded retry with backoff, then parked in `poller_dead_letter` (see `decisions.md`, "Other choices"; model section 0a below). Regression tests: `e2e/tests/12-findings.test.ts:222` "F4: a cancel whose handler failed once is still applied by the poller", `e2e/tests/12-findings.test.ts:249` "F4 (NFT poller): a transfer whose sync failed is still applied".

*Properties:* S7, L1, S5b, S6 (scenarios writers, erc1155, erc1155x, live; PollerProgress); for the NFT poller L2 (transfer). *Switch:* `retry`.

1. Maker cancels on chain.
2. The poller fetches the `OrderCancelled` log and starts the handler.
3. An RPC or database call inside the handler throws (the first thing the handler
   does is `event.getBlock()`).
4. The error is caught and logged; `saveProgress(toBlock)` runs.
5. The poller never looks at that block again. The order stays Active.

NFT poller: `syncAssetOnChain` returns null (metadata host down, collection
suspended, RPC error) → nothing is stored, the block is still marked polled, the
owner stays wrong until the token moves again.

*Code:* `event-poller.service.ts:322-332` (`.catch` at `:325`, comment "A failing
event is logged and skipped so that it can not block the poller forever");
`microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts:517-528`
and `:367`.
*Confirmed:* **CONFIRMED IN CODE** — it is the documented intent; the repair path
named in the comment (`PUT orders/sync`) only runs if a client happens to call it.
*Severity:* **unbuyable** — a cancelled or sold order stays listed until expiry;
every RPC hiccup during a poll is a candidate.
*Smallest fix:* on a handler error do not advance past that block; retry with a
bound and, after the bound, park the event in a table that an operator (or a slow
retry job) drains, instead of forgetting it. Must be done together with F5 and F10.

### F5 — the "already processed" marker is written before the order is updated

**Status (2026-12-07, after the fix pass):** REPRODUCED yes (e2e, `getOrderStatus` failing for the poller after it wrote the sale row: the sold-out listing stayed active after the retry). FIXED at `api/v3/order/order.service.ts:3153` (no "history row exists → return"), `core/order-state/order-state.service.ts:242` (`applyFill`: sale rows + remaining quantity + state in one transaction; rows unique per chain log, `db/migrations/202612070001_order_status.sql:87`). Regression test: `e2e/tests/12-findings.test.ts:277` "F5: a fill whose first handling stopped after the history row is completed on retry"; dbtest "a fill is recorded once per chain log, quantity only goes down, filled is final".

*Properties:* S7, L1, S5b, S6 (scenarios writers, transfer, erc1155, erc1155x). *Switch:* `idempotent`.

1. A listing of 2 ERC-1155 units is bought completely.
2. The poller's handler inserts the SALE history row.
3. The next step fails (owner update, or the `getOrderStatus` RPC), or the process
   is restarted.
4. On the retry — the poller after a restart, or the client's sync — the handler
   finds the history row and returns at once.
5. `available_amount` and `is_fillable` are never updated: the sold-out listing
   stays Active.

*Code:* `order.service.ts:3635` (return if a history row for `(hash, txHash)`
exists), history insert at `:3896`, order update only at `:3930-3987`.
*Confirmed:* **CONFIRMED IN CODE.** For ERC-721 the damage is usually limited,
because the NFT poller independently disables the former owner's listings
(`core/dao/asset-dao.ts:285`); for ERC-1155 nothing else does.
TLC also reports S7 for the plain interleaving "client handler has inserted the
row, poller sees it and saves progress, client handler not finished yet" — real,
harmful only if the API process then fails, which is this finding.
*Severity:* **unbuyable**, mainly ERC-1155.
*Smallest fix:* when the history row exists, still run the status part
(`:3930-4046`); it only reads chain state and is idempotent. Better: insert the
history row and update the order in one database transaction.

### F6 — an ERC-1155 listing survives the maker moving the tokens away

**Status (2026-12-07, after the fix pass):** REPRODUCED yes (e2e: the listing of 2 stayed active after the maker moved a unit away). FIXED at `core/dao/asset-dao.ts:825` (ERC-1155 transfers re-derive the listings of both parties) → `order-state.service.ts:519`. Decision 9: `unfunded`, active again when the units are back. Regression test: `e2e/tests/12-findings.test.ts:316` "F6: an ERC-1155 listing is withdrawn while its maker holds too few units, and returns with them".

*Properties:* S5b, S6 (scenario erc1155x). *Switch:* `nftInvalidates`.

1. Maker holds 2 units and lists both.
2. Maker transfers one unit to someone else with a plain transfer.
3. The NFT poller rewrites the two balance rows. No order is touched.
4. The listing of 2 stays Active and is the best listing.

*Code:* ERC-1155 branch of `transferAssetOwnershipOnchain`
(`core/dao/asset-dao.ts:849-945`) has no order logic; the invalidation added today
is inside `if (contractType === ERC721)` (`:268-289`).
*Confirmed:* **CONFIRMED IN CODE.** Lazily repaired when someone opens the asset
page (`asset.service.ts:972`), when another order of the token fills
(`order-dao.ts:436-468`), or by `GET orders/sync`.
*Severity:* **unbuyable** — whether "holds fewer than listed" should hide the
listing is product question 9; today the three repair paths say yes and the poller
says nothing.
*Smallest fix:* after an ERC-1155 balance refresh, call the existing
`disableOrderByAssets` for that token — but see F7 for the comparison it must use.

### F7 — opening the asset page delists a partially filled ERC-1155 listing

**Status (2026-12-07, after the fix pass):** REPRODUCED yes (e2e: a page view delisted the partially filled listing). FIXED at `api/v3/asset/asset.service.ts:979` (`checkAssetOrderStatus` → `revalidateThrottled`, compares with Seaport's remaining quantity and recomputes the best listing instead of writing NULL). Regression test: `e2e/tests/12-findings.test.ts:347` "F7: opening the asset page keeps a partially filled ERC-1155 listing".

*Property:* S9 (scenarios erc1155, erc1155x). *Switch:* `view`.

1. Maker holds 2 units, lists both; 1 is bought. Maker holds 1; 1 remains listed.
2. Someone opens the asset page.
3. `checkAssetOrderStatus` compares the maker's balance (1) with the order's
   `startAmount` (2) → sets `is_fillable=false` and `best_listing_order_id=NULL`.

*Code:* `api/v3/asset/asset.service.ts:1025-1047`: `startAmount` of
`findOne({ where: { seaportOrderId } })` — the first item of the order, whichever
that is — instead of the remaining quantity.
*Confirmed:* **CONFIRMED IN CODE.**
*Severity:* **unbuyable** (valid listing hidden by a page view).
*Smallest fix:* compare with Seaport's remaining quantity (`getOrderStatus`), not
with a stored amount. The model rejected the obvious variant — comparing with
`available_amount` — because that column lags the chain (it produced the same
violation between the fill and its handler). The same applies to
`order-dao.ts:455` and to the fix for F6. For ERC-721 the function also writes
NULL without promoting the next listing (`:1003`); recompute instead.

### F8 — best-listing recompute is a read followed by a write

**Status (2026-12-07, after the fix pass):** REPRODUCED yes — not e2e (the window is milliseconds): a database-backed test forces the interleaving with a row lock; run against the DAO as committed (`git show HEAD:…/asset-extra-dao.ts`) it left the asset without a best listing (`evidence/2026-12-07-post-fix/red-F8-asset-extra-dao.as-found.txt`). FIXED at `core/dao/asset-extra-dao.ts:113` (`refreshBestOrders`: `SELECT … FOR UPDATE` on the `asset_extra` row, `:119`, then one statement that selects and writes). Regression test: `core/dao/asset-extra-dao.dbtest.ts` "a recompute overlapping a new listing does not leave the asset without a best listing" (`pnpm test:db`, part of `pnpm test:e2e`).

*Property:* S5c (scenarios best, writers, transfer, replay). *Switch:* `bestAtomic`.

1. The only listing of an asset is filled; a recompute starts and SELECTs "no
   fillable listing".
2. A new listing is created; its fast path sets it as best.
3. The recompute from step 1 writes its result: `best_listing_order_id = NULL`.
4. The asset shows no listing although one is Active. The repair cron only looks
   at assets whose best order is dead, so it does not notice.

*Code:* `core/dao/asset-extra-dao.ts:147-184` (SELECT at `:147`, UPDATE through
`_updateBestByOrder` at `:171` / `:179`), called without `await` from
`order.service.ts:611`, `:2749`, `:4088`, `:4517`.
*Confirmed:* **CONFIRMED IN CODE**; the window is milliseconds and needs two
changes to the same asset at once.
*Severity:* **price / cosmetic** — a listing missing from asset cards and floor
until the next change of that asset.
*Smallest fix:* one statement —
`UPDATE asset_extra SET best_listing_order_id = (SELECT … ORDER BY … LIMIT 1) WHERE asset_id = …`.

### F9 — the Redis event key is set before the work it stands for

**Status (2026-12-07, after the fix pass):** REPRODUCED yes (e2e: poller killed in the middle of the handler and restarted; it logged "have been handled" and skipped the cancel). FIXED at `microservice/event-poller/event-poller.service.ts:388` (the key is set after the handler succeeded). Regression test: `e2e/tests/12-findings.test.ts:369` "F9: an event whose handling was cut off by a restart is handled afterwards".

*Properties:* S7, `L_EveryEventApplied` (PollerProgress). *Switch:* `keyAfterHandle`.

1. The poller picks up an event and sets `event:<chain>:<tx>:<logIndex>` (30 s).
2. The handler fails or the process dies.
3. The block is polled again within 30 s (after a restart; or, once F4 is fixed,
   by the retry).
4. The key is found: "have been handled" → skipped → progress saved.

*Code:* `event-poller.service.ts:357-365`.
*Confirmed:* **CONFIRMED IN CODE** for a restart within 30 s. With the code as
found a failed handler is not re-polled at all (F4), so today the key only bites
on restarts — but it would silently defeat a retry added for F4.
*Severity:* **unbuyable** (same effect as F4), rare today.
*Smallest fix:* set the key after the handler succeeded, or drop it — the history
unique index and the idempotent handlers already cover duplicates (S2 held with
the key not modelled at all).

### F10 — a challenge can be consumed by two concurrent sign-ins

**Status (2026-12-07, after the fix pass):** REPRODUCED yes (e2e with a contract wallet, whose signature check is an RPC call: 6 of 6 concurrent requests signed in; with an EOA the window could not be hit over HTTP). FIXED at `api/v3/auth/auth.service.ts:187` (`takeCache`: GET + DEL in one MULTI, `common/cache/cache.service.ts:71`; only the request that gets the challenge back signs in). Regression tests: `e2e/tests/12-findings.test.ts:396` "F10: one signature signs in once, however many requests carry it"; `api/v3/auth/auth.service.spec.ts` "lets one of several concurrent requests with the same signature sign in".

*Property:* S10 (AuthChallenge). *Switch:* `atomicConsume`.

1. Two requests with the same address and signature arrive together.
2. Both read the challenge from Redis.
3. Both verify the signature.
4. Both delete the key; both get a JWT.

*Code:* `api/v3/auth/auth.service.ts:167` (GET), `:173-177` (verify, an RPC call
for ERC-1271 wallets), `:182` (DEL).
*Confirmed:* **CONFIRMED IN CODE.**
*Severity:* **cosmetic / low** — both tokens are for the wallet that signed; it
matters only as far as "one-time" is relied on against someone who can observe a
signature in transit and race it.
*Smallest fix:* consume atomically (`GETDEL`, or `DEL` first and proceed only if
it returned 1) before verifying.

### Not a bug: properties violated by design

* `S5_BestListingValid_Strict` — in the state right after an on-chain cancel and
  before any process has seen it, the best listing is invalid. No fix can change
  that; the requirement is the quiescence form (S5b). Kept in
  `OrderLifecycle.strict.cfg` so nobody re-adds it as an invariant.
* `P1_DisabledStaysDisabled`, `P2_OnceDeadStaysDead_Quiescent` — violated with
  and without the fixes, by `GET orders/sync` re-activating an order that is valid
  on chain. Whether that is wrong is product questions 1 and 2.

### MODEL-ONLY

Nothing in the final run is classified MODEL-ONLY. Two things were, on the way,
and were corrected in the model rather than reported:

* an early S3 "violation" in which re-writing the *same* owner after an unrelated
  cancel event counted as stale — the ghost version counter was too coarse; it now
  counts ownership-changing events only;
* with the first version of the `nftInvalidates` and `view` switches TLC found a
  false delisting *caused by the proposed fix* (see F7). That is a finding about
  the fix, recorded there.

## 3. Properties that held, and proof that they can fail

State counts are for the last, complete exploration of each scenario (TLC BFS,
`-workers auto`, inside Docker on the development machine).

| scenario | distinct states (as found) | time | distinct states (all fixes) | time |
|---|---|---|---|---|
| writers (`OrderLifecycle.cfg`) | 291,554 | 3 s | 51,498 | < 1 s |
| sync | 83,022 | 1 s | 28,089 | < 1 s |
| transfer | 18,586 | < 1 s | 5,778 | < 1 s |
| replay | 101,651 | 1 s | 28,709 | < 1 s |
| forge | 6,086 | < 1 s | 56 | < 1 s |
| best | 16,530 | < 1 s | 1,602 | < 1 s |
| erc1155 | 3,483,305 | 30 s | 426,641 | 4 s |
| erc1155x | 7,966 | < 1 s | 2,988 | < 1 s |
| live (temporal) | violated before completion | — | 1,130 | < 1 s |
| PollerProgress | 165 | < 1 s | 82 | < 1 s |
| AuthChallenge | 11 | < 1 s | 9 | < 1 s |
| **whole suite, wall clock** | | **60 s** | | **11 s** |

Held on the code as found, in every scenario:

| property | why it holds | sanity check (guard broken → TLC result) |
|---|---|---|
| `TypeOK` | — | — |
| S2 no double fill record | the unique index on `seaport_order_history`, not the `findOne` before the insert | `--set 'HasUniqueIndex = FALSE'` → **violated** in 9 steps: poller and client both pass the existence check, both insert |
| S4 filled ≤ amount | the handler reads Seaport's absolute `totalFilled`, never applies a delta | `--set 'AbsoluteFill = FALSE'` (decrement per event) → **violated**: `GET orders/sync` and the handler both subtract |

Held only in some scenarios as found (S1, S3, S5b, S5c, S6, S7, S8, S9, L1, L2
hold where the fault they are sensitive to is not enabled): the violations in
section 2 are their sanity check — each was seen to fail.

Held with all fix switches on: every property of section A, in every scenario
(111 pairs, 0 errors, no deadlock). Each switch is load-bearing — removing any one
of the ten makes at least one property fail again
(`evidence/…/tlc-minus-one-matrix.txt`). One more mutation:
`--fixed --set 'CreateChecksOwner = FALSE'` → S5b and S6 **violated** (a listing by
a non-owner becomes the best listing), which is what the ownership check added to
`createOrder` today prevents.

## 4. What the model cannot tell you

* It has one token, two makers, listings only. Offers, collection offers, bundles
  and anything that depends on more than two orders are outside it.
* Faults are bounded (one handler error, one crash, one or two public-endpoint
  calls per run). A violation needing three faults would not be found.
* Scenarios are checked separately; an interleaving that needs actors from two
  scenarios is not explored.
* Time is a flag. Anything quantitative (the 30 s cron, the 30 s Redis TTL, the
  15 s cache, poll intervals) is "may or may not have happened yet".
* Reorgs, RPC nodes that answer with stale state, and Redis loss are not modelled.
* "With all fixes it holds" is a statement about the fix **switches in the
  model**. The implementation of each fix has to be verified on its own — by the
  tests proposed in `trust-pyramid-plan.md`.

## 5. Found by reading, not by TLC

Listed because the same reading produced them; none has a model behind it.

| id | observation | where | severity |
|---|---|---|---|
| C1 | The repair cron picks assets whose best order is among `SELECT id FROM seaport_order WHERE is_fillable=false OR is_expired=true LIMIT 1000` — no ORDER BY, and dead orders are never deleted. Once more than 1000 dead orders exist, the cron sees an arbitrary fixed subset and stops repairing most assets (it is what S5b relies on after expiry, F1, F2). | `tasks/order-sync/order.sync.service.ts:48-75` | price / unbuyable, grows with age of the deployment |
| C2 | `GET orders/sync` takes `exchangeAddress` from the query string and uses it for `getOrderStatus` and the approval checks; a contract that answers "cancelled" marks any order cancelled (same class as F3). `assertOrderTarget` is applied to `POST orders` only. | `order.service.ts:2542`, `:2642-2721`; `api/v3/order/order.controller.ts:179-190` | unbuyable |
| C3 | Expiry sweep: `findAll(limit 200)` then `update` of **all** matching rows; rows beyond 200 never get the history label or the collection-offer refresh. | `order.service.ts:2096-2110` | cosmetic |
| C4 | `PUT orders/disable`: `ids` is never read (question 4); the recompute uses `SeaportOrderAssets[0].assetId`, which is null when the first item is the currency, so the best listing is not refreshed until the cron. | `order.service.ts:4418-4520` | unbuyable (wrong scope), cosmetic |
| C5 | `GET orders?isFulfilled=…` filters on `isFullyFilled`, which is not a column. | `order.service.ts:1507` | request fails |
| C6 | Local signature check uses EIP-712 domain version `'1.4'`; the client signs `'1.6'`. The local path can never succeed, every validation is an RPC `validate` call. | `order.service.ts:1083`; `apps/client/src/sdk/marketplace/marketplace.ts:124` | none (latency, dead code) |
| C7 | Any order item with `startAmount = 0` makes the first partial fill count as a full fill. | `order.service.ts:3939-3958` | unbuyable, only for such orders |
| C8 | `apps/server` has `eslint` installed and a `lint` script that runs `eslint --fix`, but no ESLint config file. | `apps/server/package.json:20` | process |
| C9 | Range sync advances its checkpoint past token ids that failed (ownership question 14). | `event-poller-nft-transfer.service.ts:648-703` | missing assets |

Fixed by the other worker between my first read (≈ 17:00) and the snapshot
(17:42), verified in the snapshot, and therefore **not** findings any more:

* `POST orders` accepted any `exchangeAddress` / chain → now `assertOrderTarget`
  (`order.service.ts:214`), covered by `e2e/tests/09-api-abuse.test.ts:75,140`.
* `POST orders` did not check that the offerer holds the NFT → now
  `assertOffererHoldsOfferedNfts` (`:238`), `09-api-abuse.test.ts:95`.
* The NFT poller did not invalidate listings on a plain ERC-721 transfer → now
  `disableErc721ListingsOfFormerOwners` from `syncAssetOnChain`
  (`core/dao/asset-dao.ts:285`), `08-stale-orders.test.ts:50`.
* A transfer disabled every order of the asset, offers included → now listings of
  former owners only (`asset-dao.ts:694-729`), `08-stale-orders.test.ts:88`.
* The client-sync path did not await its handlers → now awaited
  (`order.service.ts:3068`, `:3097`).

## 6. Review 8 (2026-12-08, worker W2): A2 and Z10, model first

Evidence: `verification/evidence/2026-12-08-review-fixes-8/red/` (as found)
and `.../green/W2-tlc-now-OrderLifecycle-ReadSession.txt` (now).

| finding | model | as found (guard) | property | now |
|---|---|---|---|---|
| A2 / Z11 — an infrastructure failure on a read path nulls a derived pointer | `OrderLifecycle.tla` `InfraFault`; `OrderLifecycle.infra.cfg`, `.infra.step.cfg` | `infraNoVerdict` | `S10_InfraErrorChangesNothing` (step property: a step that spends a fail budget leaves the order rows and the best pointer unchanged) VIOLATED (TLC: "Action property … is violated", state 4: CreateOrder, JobRead, InfraFault); `S5c_BestListingIsCheapest_Quiescent` VIOLATED (quiescent with no best listing although a valid one exists) | both hold |
| Z10 — the progress-ahead clamp survives idle periods | `ReadSession.tla` `StuckStart` / `StuckEnd` (a brief lag of the whole endpoint), `Gap` (an idle period); `ReadSession.lag.cfg` | `continuousLag` | `R6_NoClampOnBriefLag` VIOLATED: lag, recovery, idle gap, a brief second lag, and a read is accepted at block 3 below the saved progress 4 | holds |
| Z10 — the clamp applies to POST orders / GET orders/sync | `ReadSession.tla` `strict` derivations (chosen at random) | `strictNoClamp` | `R7_StrictNeverBelowObserved` VIOLATED in `ReadSession.stale.cfg` | holds (a strict derivation ends "transient": 503) |

`R5_StaleProgressRecovers` now speaks of read-path derivations only (a strict
one answers 503 by design, R7); it still fails with `clampStale` as found.
The default run of every `OrderLifecycle*` and `ReadSession*` config: only the
two documented violations (`expected-violations.txt` unchanged).

Not done by W2 (files of the coordinator): `specs/run-tlc.sh` does not yet list
the new configs in its default set nor the three new guards in `ALL_GUARDS`, and
does not recognise TLC's "Action property X is violated" (a violated step
property becomes an ERROR line); see the W2 handoff.
