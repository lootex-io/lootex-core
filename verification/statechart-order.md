# Order lifecycle — as implemented

Derived from the code. This is the lifecycle **after the fix pass of
2026-12-07**; the lifecycle as found (four independent flags, eleven writers) is
in git history and is what `tlc-findings.md` sections 1–4 analyse. Paths are
relative to `apps/server/src/`.

## 1. What an order row can be

`seaport_order.status` (`db/migrations/202612070001_order_status.sql:14`) is the
order's state. The statechart is `core/order-state/order-state.ts`; the only code
that writes the column is `OrderStateService` (`core/order-state/order-state.service.ts`);
the database trigger `seaport_order_status_guard` (`…order_status.sql:55`) refuses
any change the statechart does not allow, whoever attempts it.

| tier | state | meaning | `is_fillable` | `is_cancelled` | `is_expired` |
|---|---|---|---|---|---|
| open | `active` | offered; Seaport would execute it as far as the server knows | T | F | F |
| open | `unfunded` | valid, but right now the maker lacks the units (ERC-1155), the currency (offer) or an approval; becomes `active` again when that is repaired | F | F | F |
| closed | `expired` | end time passed | F | F | T |
| closed | `disabled` | withdrawn off chain by its maker | F | F | F |
| closed | `invalidated` | the ERC-721 left its maker (or the token was burned); the stored order fails the shape check (T13, enforce) or names no NFT target (T13b); it carries a counter or salt Seaport can not have signed (T13c) or a counter above its maker's on chain (T9 / T13d, review 5) | F | F | F |
| final | `filled` | Seaport reports it completely filled | F | F | F |
| final | `cancelled` | cancelled on chain (`OrderCancelled`, or the maker's counter was incremented) | F | T | F |

The three flag columns remain because every read path uses them; they are
derived, and a CHECK constraint (`…order_status.sql:48`) makes it impossible to
store a combination that disagrees with the status. `is_validated` is orthogonal.
`seaport_order.version` is incremented by every write that came from a chain read
(section 3, "stale reads").

The remaining quantity of a partially filled ERC-1155 order is
`seaport_order_asset.available_amount` (one value per item); a partially filled
order is `active`.

Buyable ("offerable"), for every read path, means `status = 'active'` **and**
`start_time <= now` **and** `end_time > now` **and** not `shape_failing`
(`core/dao/offerable-order.ts`, the one definition). The start time (review 4,
**orchestrator default, NOT yet confirmed by the product owner**) is not a
state: an order whose start time has not come is `active` (open) — Seaport
refuses to fill it until then, so it is simply not offered yet; nothing
announces the start, so a stored best value that left it out is recomputed by
the cron once it starts (handoff W7 H5). "now" in both time conditions is the
database clock, and the expiry cron (T10) compares with the server clock; both
differ from the chain's block timestamp, which is what Seaport checks, by up
to the clock skew plus one block (review 4, documented, not handled: an order
may be shown a few seconds after its last fillable block, or hidden a few
seconds before; a fill in that gap is still recorded from its event).

Rules (`order-state.ts:41`, `canTransition`):

* open ↔ open: `active` ↔ `unfunded`;
* open → closed, open → final, closed → final;
* nothing leaves a final state; nothing returns from closed to open; a closed
  state does not change into another closed state (the first reason stays).

## 2. Diagram

```mermaid
stateDiagram-v2
    [*] --> active: T1 POST orders

    active --> active: T2 OrderFulfilled, remaining > 0
    active --> unfunded: T9 maker lacks units / currency / approval
    unfunded --> active: T9 repaired

    active --> expired: T10 sweep / T11
    unfunded --> expired: T10 / T11
    active --> disabled: T6 PUT orders/disable
    unfunded --> disabled: T6
    active --> invalidated: T7 ERC-721 left its maker / T9 counter ahead / T13 shape / T13b offer target / T13c quarantined / T13d counter ahead
    unfunded --> invalidated: T7 / T9 / T13 / T13b / T13c / T13d

    active --> filled: T3 nothing remains
    unfunded --> filled: T3
    expired --> filled: T3
    disabled --> filled: T3
    invalidated --> filled: T3

    active --> cancelled: T4 OrderCancelled / T5 CounterIncremented
    unfunded --> cancelled: T4 / T5
    expired --> cancelled: T4 / T5
    disabled --> cancelled: T4 / T5
    invalidated --> cancelled: T4 / T5

    filled --> [*]
    cancelled --> [*]
```

A closed order can still be filled or cancelled on chain (its signature is still
valid there), which is why closed → final exists: the chain fact is recorded on
top of the off-chain judgement.

## 3. Transition table

Writer processes: **api** = `backend-api` (also runs the crons), **poller** =
`event-poller`, **nft** = `event-poller-nft-transfer`. Every row ends in
`OrderStateService.transition` (`order-state.service.ts:98`): one
`UPDATE … WHERE id IN (…) AND status IN (<states that may enter the target>)`.

| # | transition | trigger | writer | guard | where |
|---|---|---|---|---|---|
| T1 | — → active, or — → active → unfunded in the insert's transaction (review 7 Y3: when the creation-time read says the maker can not pay / deliver) | `POST api/v3/orders`, `POST orders/bulk` | api | configured chain and Seaport, one Seaport per bulk request; **shape**: exactly a shape the client creates (`core/order-shape/order-shape.ts`, S19: one NFT for one currency, fixed amounts, fees exact and to the configured recipients, no zone / conduit, open partial order type, sane times, non-zero maker, category = shape, `counter` and `salt` canonical unsigned decimals below 2^256 — T8), checked for every element of a bulk request before anything is stored; order hash; signature (local EIP-712 with the configured domain version; Seaport `validate` as fallback, called from Seaport's own address); not past its end time; offerer holds every offered ERC-721 / enough ERC-1155; not cancelled, not completely filled, counter current on chain; hash not stored yet (+ unique index); every NFT item has an asset row (imported on demand, whitelisted contracts only). **Review 7 Y3 / Y4:** the state is derived BEFORE the insert from one read session (one head at or past the latest observed block, every read - Seaport status and counter, owner / balance, approval / allowance - pinned to it; `OrderService.readChainForCreation` → `OrderStateService.readChainIn`) and the row is stored with it in the insert's transaction (`active`, or `unfunded` through T9's transition in the same transaction: nobody sees it `active`); there is no re-derivation after the insert any more (as found it ran after the commit and a failure was only logged: the order stayed `active`; `OrderLifecycle.create.cfg`, as found `deriveAtCreate`). A refusal or an `unfunded` verdict is confirmed once at a newer block when a node has one (implementer's choice; only ever a newer read). **Review 8 Z6:** one read session and at most one such confirmation per REQUEST (all orders of a bulk share them), at most `MAX_OPEN_UNFUNDED_PER_MAKER` (20) open `unfunded` orders per maker (400, nothing stored), and an order stored `unfunded` writes no LIST / OFFER activity row. **Review 9 R1 (orchestrator default, NOT yet confirmed):** its first T9 `unfunded → active` writes that row in the transition's transaction (once: not when the order has a list / offer / collection_offer row; `OrderStateService.writeFirstActiveActivity`). **Review 9 S1:** at most `MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE` (20) open orders per (maker, NFT, side) (400, nothing stored). **Review 8 Z10:** these reads are `strictly` (read-at.ts): the progress-ahead clamp is never applied to them (503 instead). **Review 8 A2:** an infrastructure failure on the way (state store, RPC, Postgres) is a 503 with Retry-After, never a 400 verdict (`OrderLifecycle!S10`). An unpayable offer is `unfunded` from the start (R11). **Review 6 X2 / X17 (decided here, implementer's choice):** the creation-time chain checks (ownership / balance, Seaport status, counter) read at a node at or past **the latest block the server has observed** (the pollers' saved progress; the client's block is a claim and is not used), through `OrderStateService` (no unpinned gateway read). A node behind it answers **503 "try again"**, never a 400 verdict; a counter read LOWER than the order's is also 503 (the node may not have the maker's increment yet, decision 37), only a HIGHER one is the 400 "not the current one". The row records the blocks of these reads (`chain_read_block`: the newest; `counter_read_block` / `counter_read_block_time`: the counter read's block and timestamp), and every later re-derivation reads at or past `chain_read_block` - a buyer who lists right after buying is never invalidated by a node that has not seen the purchase (`OrderLifecycle!S9`, `OrderLifecycle.lag.cfg`, as found `pinnedReads`) | `api/v3/order/order.service.ts` `createOrder` |
| T2 | active → active (quantity) | `OrderFulfilled` of the order's own Seaport | poller (`microservice/event-poller/event-poller.service.ts:391`) or api via `PUT orders/sync/:chainId/:txHash` (`order.service.ts:2513`) | emitter is the configured Seaport (poller: by query; api: `:2595`) and the order's `exchange_address` (`:3153`). One transaction: sale rows (unique per chain log), `available_amount := Seaport's remaining` only if smaller | `order.service.ts:3153` → `order-state.service.ts:242` |
| T3 | any but final → filled | same, Seaport reports `totalFilled = totalSize` | same | same transaction as T2 | `order-state.service.ts:242` |
| T4 | any but final → cancelled | `OrderCancelled` | poller or api (as T2) | Seaport confirms `isCancelled`, read from a node that has reached the log's block (`atLeastBlock`; a node behind throws a transient error and the event is retried, never dropped — R12/G14); if it reports the order completely filled the result is `filled` instead (decision 6); Seaport not reporting the cancel at or after that block also throws (counts toward the attempt limit: the log was replaced by a reorg). The CANCEL row of the activity feed is written **after** applyCancel and only from its result (`cancelled`, or `filled` per decision 6); when applyCancel throws nothing is recorded (review 2 S20) | `order.service.ts` handleOrderCancelledEvent → `order-state.service.ts` applyCancel, then `createCancelledOrderHistory` |
| T5 | any but final → cancelled | `CounterIncremented(newCounter, offerer)` | poller only | orders of that offerer on the chain **signed with a counter below `newCounter`** (`counter::numeric < newCounter`) **and stored for the emitting Seaport** (`exchange_address` = log address); an order signed with the new counter stays (G12; `OrderLifecycle!S8b_CounterCancelsOnlyOlder`, `OrderLifecycle.counter.cfg`). The comparison is numeric on a value that T1 admits only as a **canonical unsigned decimal** (`/^(0|[1-9][0-9]*)$/`, < 2^256; no sign, no leading zero, no hex), so no stored order can escape the filter through a second spelling of the same number such as `"-0"` (T8; `OrderLifecycle!S8c_CounterCancelsAllOlder_Quiescent`, as found `counterCanonical`) | `event-poller.service.ts` applyEvent → `order-state.service.ts` cancelAllOf |
| T6 | open → disabled | `PUT orders/disable` (JWT) | api | offerer ∈ wallets of the account; `ids` (exactly those) / `chainId` / `contractAddress` filters | `order.service.ts:3690` → `order-state.service.ts:398` |
| T7 | open → invalidated | the ERC-721 is no longer the maker's (seen by T9's chain read), or the NFT poller read a burn | nft / poller / api | see T9; burn: `core/dao/asset-dao.ts:776` → `order-state.service.ts:434` | `core/order-state/order-state.ts:121` |
| T9 | active ↔ unfunded, → invalidated, → expired, → filled, → cancelled | `OrderStateService.revalidate`: the state of an **open** order is re-derived from one chain read (Seaport status and counter, owner / balance, approval or allowance) | (a) nft: every transfer of the token → all open listings of the asset, ERC-1155: those of the two parties (`asset-dao.ts:307`, `:825`); (b) poller / api: after a fill, the same through the ownership step (`order.service.ts:3204`); (c) api: `GET orders/sync` (`:2268`), the asset page for the asset's best listing and best offer (`api/v3/asset/asset.service.ts:979`), reading the offers of one token (`order.service.ts:1702`) — (c) at most once per 15 s per order except `GET orders/sync` | closed and final orders are not touched; the write happens only if `version` is unchanged since the row was read, otherwise the whole step is redone (3 attempts). **Counter guard (review 4):** → cancelled only if Seaport's counter is **higher** than the one the order was signed with; a **lower** counter comes from a node that is behind (counters only grow; T1 stores an order only with the current counter): nothing is written, a transient error is thrown and the read is retried — never cancelled from it (`decideOpenState` returns no decision; `OrderLifecycle!S8b`, `S9`, as found `counterLag`). **One read session (review 7 Y4 / Y9):** the head is read once per derivation (retried with jittered backoff) and every read of the derivation is pinned to that block, one after another; a backend that has not got the block is retried at it; a revert is the contract's answer at once (`specs/ReadSession.tla` R1–R4, as found `oneHead`, `revertFinal`); a saved poller progress above every head for `OBSERVED_AHEAD_CLAMP_MS` clamps only the observed part of the required block (R5, as found `clampStale`) - review 8 Z10: only a CONTINUOUS lag (seen again within `OBSERVED_AHEAD_CONTINUITY_MS` each time; R6, as found `continuousLag`), and never for `GET orders/sync` or T1 (R7, as found `strictNoClamp`). **Review 8 A2:** an infrastructure error during T9 (state store, RPC, Postgres) writes nothing and is not a verdict; a read path that re-checks a stored best order on it (the best collection offer) neither nulls the pointer nor caches `none` (`OrderLifecycle!S10`, as found `infraNoVerdict`). **Every read is pinned (review 6 X2):** each chain read of T9 is made at the head of a node that has reached the required block - the largest of the block the caller names (the event's block for (a) / (b) and for the retries of failed side re-derivations; none for (c)), the latest block the server has observed, and the order's `chain_read_block` (the block its current state was derived from; every T9 write raises it) - pinned to that head; a node behind it is a transient error (recorded / retried; never a verdict): "not owner / not approved / counter lower / insufficient balance" are never decided from an older state than the one the caller needs (`core/order-state/read-at.ts`, type `DecisionReadAt`, required; `OrderLifecycle!S6`, `S9`, `L_EventuallyConsistent`, `OrderLifecycle.lag*.cfg`, as found `pinnedReads`). **Counter ahead (review 5 V1, orchestrator default, NOT yet confirmed by the product owner; review 6 X17: chain time):** a lower counter is read again at the head of a node at or past the required block, with that block's timestamp (`getCounterAt`); if that timestamp is at least `COUNTER_SETTLE_SECONDS` (120 s) after the timestamp of the block of the order's creation-time counter read (`counter_read_block_time`; for a row stored before that column: its `created_at`), the answer is final — the order was stored with a counter Seaport never had (legacy rows: the code before review 4 did not check it) — and the order is → **invalidated**; an earlier block is still "node behind" (decision 37: transient, retried). This converges: the head of a working node passes that time. A stored counter that is not a canonical uint256 (quarantined "1.5", "-1") is → invalidated without a chain read. Note: Seaport would accept such an order again if the maker incremented to exactly its counter; it stays closed (decision 2). (`OrderLifecycle!S6b`, `L_PollersReachHead`, `OrderLifecycle.ahead*.cfg`, as found `counterAhead`). **Side re-derivations are isolated (review 5 V1, orchestrator default):** (a) and (b) re-derive listings the event itself does not change; each is re-derived on its own, a failure is recorded in `poller_dead_letter` (poller `order-revalidate`) and retried by the next Seaport poller rounds (STALLED / parked as any event), and the event is applied — one order that can not be re-derived never holds a poller (`PollerProgress!S7h`, `L_SideStuckDoesNotStall`, as found `isolateReval`). **Review 6 X16:** those retries run after the Seaport poller round's event range (never in front of it), at most `REVAL_RETRY_MAX_ROWS` rows / `REVAL_RETRY_BUDGET_MS` per round, each cut off after `REVAL_RETRY_ROW_TIMEOUT_MS` (transient, retried later), and a contract whose re-derivation timed out is skipped for `REVAL_RETRY_BREAKER_OPEN_MS` (circuit breaker) (`PollerProgress!L_PollerReachesHead`, `L_SideRetriesSettle`, `PollerProgress.sideretry.live.cfg`, as found `retryAfterRange`). **Review 6 X18:** while such a dead letter is **parked**, the order is not offerable (not a state change: the offerable definition excludes it, `revalidationParkedSql`), and it is offerable again (if its state says so) once the row is resolved (`PollerProgress!S7i`, `S7j`, `PollerProgress.sideretry.cfg`, as found `hideParkedSide`). **No-op read (review 4, W8 H2.3, orchestrator default, NOT yet confirmed by the product owner):** when the read gives the state the order is in and no item's stored remaining quantity would be lowered, nothing is written — no version bump, no transaction, nothing recomputed (a self-loop; the model's `Decide` already returns the row unchanged there, so the TLA+ model is unchanged) | `order-state.service.ts:451`, `order-state.ts:121` |
| T10 | open → expired | cron every 30 s | api | `end_time < now` (the server clock, not the block timestamp — see "Buyable" above), all due orders in batches of 200 until none is left; a row that can not be written is skipped and reported (review 4 U8) | `tasks/order-sync/order.sync.service.ts:34` → `order-state.service.ts:406` |
| T13 | open → invalidated | start of the API (`OrderShapeSweepService`, once per start, idempotent), **only with `ORDER_SHAPE_SWEEP=enforce`** (default `dry-run`: counts and logs, no transition) | api | the stored order fails the shape check of T1 (fee amounts / recipients not re-checked; a row stored before the check — no `item_index` — only by the fulfiller-protecting rules, `checkOrderShape(.., { legacy: true })`); and the sweep is not aborted: the chain has a supported currency, and at most `ORDER_SHAPE_SWEEP_MAX_SHARE` (0.05) of the open orders fail. Same edge as T7, another reason (decisions.md "Orders stored before the shape check", review 2 S7) | `core/order-shape/order-shape-sweep.service.ts` → `order-state.service.ts` `transition` |
| T13b | open → invalidated | start of the API, every start, independent of `ORDER_SHAPE_SWEEP` (`OrderShapeSweepService.invalidateCollectionOffersWithoutNftTarget`) | api | an open **collection offer** (category `offer`, a criteria item 4/5) stored before S18 whose target is not an NFT collection this marketplace imports: not importable (NFT whitelist), or neither a known collection nor a contract that declares the offer's standard through ERC-165 on the configured chain — the check POST orders makes. A target the chain can not be asked about now is kept and checked at the next start. Idempotent (only open offers; new ones with such a target can not be stored). Same edge as T7 / T13, another reason; decision confirmed by the product owner 2026-12-08. Not in `OrderLifecycle.tla` (offers are left out of the model; the edge open → closed is the one S1b / P2b already cover) | `core/order-shape/order-shape-sweep.service.ts` → `order-state.service.ts` `transition(…, INVALIDATED)` |
| T13c | open → invalidated | start of the API, every start, independent of `ORDER_SHAPE_SWEEP` (`OrderShapeSweepService` → `OrderStateService.invalidateQuarantinedOrders`) | api | review 5, **orchestrator default, NOT yet confirmed by the product owner**: an open order that migration 202612080042 flagged `legacy_quarantined` because its counter or salt is not a uint256 Seaport could have signed (it can never be filled); **review 6 (product default): also one that migration 202612080043 flagged because an address of it is not an address (offerer, zone, Seaport, an item's token or recipient)** - Seaport can not execute it either. Idempotent (only open rows). A row quarantined for another reason keeps its state and stays hidden: the shape sweep never unmarks a quarantined row's `shape_failing` (V10). Same edge as T7 / T13 / T13b | `core/order-state/order-state.service.ts` `invalidateQuarantinedOrders` → `transitionEach(…, INVALIDATED)` |
| T13d | open → invalidated | start of the API, every start (`OrderStateService.invalidateCounterAhead`) | api | review 5 V1, **orchestrator default**: an open order (not quarantined, counter ≠ 0) whose counter is above its maker's counter read once per maker and Seaport at the head, the head block settled for that order (T9's rule: chain time, review 6 X17), read at or past the latest observed block and every such order's `chain_read_block` (X2). Aborts, changing nothing, when more than `ORDER_SHAPE_SWEEP_MAX_SHARE` of the open orders would be invalidated; a maker whose counter can not be read is checked at the next start. `OrderLifecycle` `AheadSweep` | `order-state.service.ts` `invalidateCounterAhead` |
| T13e | open → invalidated | start of the API, every start until done (`OrderShapeSweepService` → `SignedOrderRepair.repair`, under the job lock `signed-item-order-repair`) | api | review 6 X7 / review 7 Y2 / Y5: an open order whose `order_signed_item_repair` outcome is `no-match` / `unhashable` (its signed item order can not be recovered from the hash), read from that log at every start (restart-safe; as found only the start that found it invalidated it); not when more than `ORDER_SHAPE_SWEEP_MAX_SHARE` of the open orders would be (nothing changed, logged). A replica that finds the lock held (or can not take it: Redis error) retries every 30 s until a run that started after its own start has completed (review 8 Z5, class rule A4: core/startup-jobs); the hash check and the shape sweep run after the repair. Not offerable and not served for filling while any item has no `item_index` (not a state: the offerable definition, S51). Same edge as T13 (`specs/SignedOrderRepair.tla`) | `core/order-shape/signed-order-repair.ts` → `order-state.service.ts` `transitionEach(…, INVALIDATED)` |
| T11 | — | `GET api/v3/orders/sync?hash&chainId` (no auth) | api | is T9 for one order. The `exchangeAddress` parameter is ignored | `order.service.ts:2268` |
| T12 | (flag) `is_validated := true` | `OrderValidated` | poller | none | `event-poller.service.ts:467` |

(T8 of the earlier version of this document — the asset page delisting — is now
case (c) of T9.)

### Stale reads

Several writers decide from a chain read that takes time. Two rules make the
order of their writes irrelevant:

* entering a state is one conditional statement, so a closed or final state is
  never left whatever was read before (and the trigger enforces it);
* `revalidate` reads the row and its `version`, then the chain, then writes only
  if the version is still the same (`order-state.service.ts:473`); every
  chain-derived write increments the version (`applyFill`, `transition`,
  `revalidate` itself). A write based on an older chain read than one already
  applied is therefore dropped and redone with a fresh read.

### Partial fills (ERC-1155)

* Seaport is asked for `totalFilled / totalSize` each time; nothing is
  accumulated locally. `remainingAmount` (`order-state.ts:76`) is applied to
  every item and only ever lowers `available_amount`.
* "Completely filled" is `totalFilled = totalSize`, not "an item reached 0".
* One SALE history row per chain log and token: two partial fills are two rows,
  also within one transaction.
* `per_price` is fixed at creation.

### The pollers

* Seaport poller: logs of the configured Seaport contract(s) only. An event
  whose handler throws is handled again on the next poll: progress
  (`poller_progress.last_polled_block`) stops in front of the first block with a
  failure (`event-poller.service.ts:330`–`:347`). The Redis key
  `event:<chain>:<tx>:<logIndex>` (30 s) is written after the handler succeeded
  and only saves repeating work. `EVENT_POLLER_CONFIRMATIONS` (default 5;
  an explicit 0 follows the head) keeps both pollers that many blocks behind
  the head. Since review 3 (T12) every range is read a second time once it
  is that many blocks deeper; a second answer that differs sends the read
  checkpoint back and the range is applied again. **What a re-read after a
  reorg inside that window does and does not undo (review 4 U9, decision
  11):** it re-applies what the chain has now; it does NOT retract a
  `filled` / `cancelled` state already entered (final states are never
  left), the remaining quantity already lowered, or a sale / cancel row of
  an order the new answer no longer names. It DOES keep the history from
  growing: once every Seaport event of a re-mined transaction is applied,
  that transaction's sale / cancel rows of the orders it names that carry a
  log index the new answer does not have are deleted (one row per log the
  chain has; `PollerProgress!S9`, invariants S33). A re-mined cancel moves
  its CANCEL row to the new log index in place (review 5 V5: as found it
  wrote nothing because a row of the order and transaction existed, and the
  clean-up then deleted that row; `PollerProgress.reorgcancel*.cfg`, as
  found `cancelLogIndex`). Reorgs deeper than the
  window are not handled at all. A block range is
  done only when the node that served its logs had reached `toBlock`: the
  logs and the header of `toBlock` come from one JSON-RPC batch, header first;
  a missing header is an RPC error and nothing is saved (review 2 S11,
  `common/utils/poller-logs.ts`, `PollerProgress!PollLagging`). Transient
  vs deterministic failures are told apart by error type at the RPC /
  database boundary, never by message text (S17); a transient failure never
  parks, and after `EVENT_POLLER_STALL_ALERT_AFTER` of them the event is
  reported `STALLED` (`S7d_TransientStallIsReported`).
* NFT poller: a transfer log of a whitelisted contract that does not decode
  is a failing event (retried, then parked), not "no transfer" (S20).
* NFT poller (whitelisted contracts): per transferred token it refreshes
  metadata best-effort, then owner / balances from chain and the token's open
  listings (`event-poller-nft-transfer.service.ts:492`, `asset-dao.ts:722`); a
  failure keeps the checkpoint in front of the block (`:355`).

## 4. What is recomputed, and when

Everything derived from "the set of active orders" is recomputed by
`OrderStateService.afterTransition` / `refreshDerived`
(`order-state.service.ts:141`, `:163`), which every state change and order
creation (`order.service.ts:729`) runs and awaits.

| derived value | definition | recomputed |
|---|---|---|
| asset best listing / best offer (`asset_extra.best_*`) | cheapest (highest) order with `status = 'active'` and `end_time > now`; earlier end time, then older order, on a tie (`asset-extra-dao.ts:258`) | `AssetExtraDao.refreshBestOrders` (`:113`): row lock, then one statement. Also by the cron for assets whose stored best order is no longer active or is past its end time (`order.sync.service.ts:48`) |
| collection floor / highest offer | the same predicate and ordering over the whole contract (`asset-extra-dao.ts:158`) | computed on read, cached 60 s (`core/dao/order-dao.ts:347`); the cache entry is deleted by `refreshDerived` |
| best collection offer (`collections.best_collection_offer_order_id`, Redis `collection:best:collection_offer:<slug>`) | highest active, unexpired collection offer | one statement (`order-state.service.ts:201`) when a collection offer changes state or is created; the Redis entry is deleted |
| history label of the order's list / offer row (`seaport_order_history.order_status`) | `Fulfilled` / `Canceled` / `Expired` follow the state | `afterTransition`; `Fulfilled` is never relabelled `Canceled` |
| collection totals (`total_listing`, `total_offer`) | counters | create only (unchanged) |
| trading boards / volume | crons over SALE rows | time (unchanged) |

## 5. Open questions

Questions 1–12 of the earlier version of this document are answered in
`decisions.md` (confirmed by the product owner on 2026-12-07) and implemented as
described above. What is still open:

* offers nobody looks at are not re-checked (there is no event for a bidder
  spending the currency); a periodic sweep over active offers would close that;
* a poller event that fails every time is parked after
  `EVENT_POLLER_MAX_ATTEMPTS` attempts and waits for an operator (its order
  state stays as it was until then) — see `decisions.md`, "Other choices";
* reorgs are not handled beyond `EVENT_POLLER_CONFIRMATIONS`; inside the
  window a re-read does not retract a final state (see §3, review 4 U9).
* `expireDue` (and `cancelAllOf`, `markShapeFailing`) skip a row that can not
  be written and report it at error level with its id (review 4 U8); such a
  row stays in its state until an operator fixes it (W4's migration
  202612080042 normalises the known legacy values; what it quarantined for an
  impossible counter / salt is invalidated at start, T13c).
* A poller or job run that was told to stop (lock lost, watchdog) writes
  nothing more: every handler write checks the run's signal
  (`assertRunActive`, review 5 V9; `JobLock!L5b`).

The Ethereum preset adds a precondition before order creation. An exact NFT
must be inside its configured project bounds. Contract-wide criteria are
ineligible on scoped addresses (see `specs/CollectionScope.tla`).
