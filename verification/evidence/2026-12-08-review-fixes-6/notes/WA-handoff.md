# WA handoff requests (review-fixes-6)

## H1 (needed by X17; for WC's migration range, please forward) - new migration
WA needs two nullable columns on seaport_order to record the chain block of the
creation-time counter read (X17: settle on chain time, never created_at).
Nobody but WC/WG may add migrations, so: please add (WC range, proposed number
`202612080089`, rename if taken) `db/migrations/202612080089_order_counter_read_block.sql`:

```sql
-- +goose Up
-- X17 (review 6): the block (number, timestamp in unix seconds) at which the
-- order's counter was read and found equal when it was stored (T1). The
-- counter-ahead settle rule (core/order-state/order-state.ts
-- counterReadIsSettled) compares block timestamps with this, never
-- created_at (the API host's clock). NULL: a row stored before this column.
ALTER TABLE seaport_order
  ADD COLUMN IF NOT EXISTS counter_read_block bigint NULL,
  ADD COLUMN IF NOT EXISTS counter_read_block_time bigint NULL;

-- +goose Down
ALTER TABLE seaport_order
  DROP COLUMN IF EXISTS counter_read_block_time,
  DROP COLUMN IF EXISTS counter_read_block;
```
(Check the header style of the other migrations in db/migrations and copy it;
the SQL above is the content.) WA's code reads/writes these columns with raw SQL
only (no entity change needed). Until the migration is in the tree WA applies
the same ALTER by hand on stack A's DB for its dbtests (recorded in WA.md).

## H1b (X2; WC / coordinator) - ONE MORE column in 202612080089 (WC already added counter_read_block / counter_read_block_time - thanks)
WA's X2 fix also records on each order the block its current state was derived
from (`chain_read_block`: set by POST orders to the newest creation-time read,
raised by every revalidate write, never lowered); every later re-derivation
reads at or past it (model `db[o].rb` in specs/OrderLifecycle.tla). Please add
to the same migration (Up / Down):

```sql
ALTER TABLE seaport_order
  ADD COLUMN IF NOT EXISTS chain_read_block bigint NULL;
-- Down:
ALTER TABLE seaport_order DROP COLUMN IF EXISTS chain_read_block;
```
and in the header comment: "chain_read_block (review 6 X2): the block of the
chain read the order's current state was derived from (POST orders: its
creation-time reads; every revalidate write raises it); a re-derivation reads
at a node that has reached it (core/order-state/read-at.ts). NULL: none yet."
Without it the API's POST orders and every revalidate fail (column missing).
Until it is in the tree WA applied it by hand on stack A
(`ALTER TABLE seaport_order ADD COLUMN IF NOT EXISTS chain_read_block bigint NULL`).

## H2 (X18; coordinator - core/dao/offerable-order.ts is not WA's) - a parked side re-derivation hides its order
WA added `revalidationParkedSql(alias)` to `apps/server/src/core/dao/poller-dead-letter-dao.ts`
(EXISTS a 'order-revalidate' poller_dead_letter row of that order with status 'parked'; uses the
unique index (poller, chain_id, event_key)). Please make it part of THE offerable definition:

```ts
import { revalidationParkedSql } from './poller-dead-letter-dao';
...
export const offerableSql = (alias: string): string => {
  const a = quote(alias);
  return `(${a}."status" = 'active' AND ${a}."start_time" <= EXTRACT(EPOCH FROM now()) AND ${a}."end_time" > EXTRACT(EPOCH FROM now()) AND ${a}."shape_failing" = false AND ${a}."legacy_quarantined" = false AND NOT ${revalidationParkedSql(alias)})`;
};
```
and in the header list: "- its side re-derivation is not parked (review 6 X18: an order whose
re-derivation after a transfer / sale failed EVENT_POLLER_MAX_ATTEMPTS times is not known to match
the chain; `revalidationParkedSql`, poller-dead-letter-dao.ts; shown again once the dead letter is
resolved)". If the R7 lint complains about the call inside the template, bind it first:
`const parkedSql = revalidationParkedSql(alias);` and use `${parkedSql}`.
Check: `offerable-order.spec.ts` still green; WA's `order-state.review6.dbtest.ts` "X18 ... not
offerable" is RED until this is applied (it asserts through OFFERABLE_SO_SQL), green after.

## H3 (coordinator) decisions.md - proposed text (review 6 defaults / implementer choices of WA)
- **Every chain read that decides an order's state is pinned (X2).** The read is made at a node that
  has reached the required block (the event's block; the latest block the server has observed, i.e.
  the pollers' saved progress; the order's `chain_read_block`). A node behind it is "try again"
  (transient: recorded and retried by the pollers, 503 on POST orders, an unchanged order on GET
  orders/sync), never a verdict. Implementer's choice (not a product question): for POST orders the
  required block is the latest block the server has observed - the block the client saw is a claim
  and is not used.
- **POST orders, counter lower than the order's (X2):** refused with 503 "try again" (the node may
  not have the maker's increment yet), not 400. A higher one stays the 400 "not the current one".
- **Counter-ahead settle in chain time (X17, product default: 120 s kept, chain time):** counted from
  the timestamp of the block of the creation-time counter read (`counter_read_block_time`, migration
  202612080089). Rows stored before that column keep the `created_at` comparison (documented
  limitation; they predate the upgrade). Consequence: on a chain that mines no block for 120 s the
  settle waits for the next block (no effect on a live chain).
- **Side re-derivation retries (X16, implementer's defaults):** after the event range, at most 10
  rows and 30 s per round, 15 s per row, a contract whose row timed out skipped for 10 minutes
  (constants `REVAL_RETRY_*` in core/order-state/order-state.service.ts; not env vars).
- **Parked side re-derivation hides the order (X18, product default):** not offerable while its
  'order-revalidate' dead letter is parked; offerable again once resolved (operator re-queue + a
  successful retry). Not a state change.
- **0043-quarantined open orders (product default):** an open order flagged `legacy_quarantined`
  because an address of it is not an address (offerer, zone, Seaport, an item's token / recipient)
  is invalidated at every start (statechart T13c), like the 0042 counter / salt rows.
- **Counter-ahead-invalidated orders stay closed (product default, kept).**

## H4 (coordinator) README.md / README.CHINESE.md - proposed text
EN (section on order state / operations):
> **Chain reads are pinned to a block (review 6).** Every chain read that decides an order's state
> (ownership, balance, approval, Seaport status, counter) is made at an RPC node that has reached
> the block it must be valid for: the event's block, the latest block the pollers have saved, and
> the block the order's current state was derived from (`seaport_order.chain_read_block`). A node
> that is behind gives "try again", never a verdict: the pollers record and retry, `POST orders`
> answers 503, `GET orders/sync` leaves the order as it is. With a load-balanced RPC endpoint this
> means occasional transient retries, never a listing wrongly kept or wrongly closed.
>
> **Failed side re-derivations (operators).** A listing that could not be re-derived after a
> transfer / sale is in `poller_dead_letter` (poller `order-revalidate`), retried after each Seaport
> poller round (at most 10 rows / 30 s per round; a contract whose reads time out is skipped for 10
> minutes and logged as "circuit breaker open"). Once parked, the order is hidden (not offerable)
> until an operator re-queues the row and the retry succeeds:
> `UPDATE poller_dead_letter SET status = 'retrying', attempts = 0, next_attempt_at = now() WHERE poller = 'order-revalidate' AND event_key = '<order id>';`

中文：
> **鏈上讀取固定在區塊上（review 6）。** 凡是決定訂單狀態的鏈上讀取（持有、餘額、授權、Seaport 狀態、counter），
> 都只向已到達「該讀取必須有效的區塊」的 RPC 節點讀：事件所在區塊、poller 已存的最新進度、以及該訂單目前狀態所依據的區塊
> （`seaport_order.chain_read_block`）。落後的節點只會得到「稍後再試」，不會成為判決：poller 記錄後重試，
> `POST orders` 回 503，`GET orders/sync` 不改變訂單。使用負載均衡的 RPC 時偶爾會有暫時性重試，但不會把掛單錯留或錯關。
>
> **側面重新推導失敗（維運）。** 轉移／成交後無法重新推導的掛單記在 `poller_dead_letter`（poller `order-revalidate`），
> 每輪 Seaport poller 之後重試（每輪最多 10 筆、30 秒；讀取逾時的合約會暫停 10 分鐘，日誌記為 "circuit breaker open"）。
> 一旦 parked，該訂單即隱藏（不可成交顯示），直到維運人員重新排入且重試成功：
> `UPDATE poller_dead_letter SET status = 'retrying', attempts = 0, next_attempt_at = now() WHERE poller = 'order-revalidate' AND event_key = '<order id>';`

## H5 (for WE, scripts/prove-gates.sh) - how to break the TLC gate (X22)
`specs/run-tlc.sh` now exits non-zero on: a missing / unreadable cfg (3), a cfg with no
INVARIANTS / PROPERTIES (3), a TLC parse / deadlock error (3), zero configs run (4), a summary
without any HELD / VIOLATED line (5). The env var `TLC_EXTRA_CFGS` (space separated, passed into
the container) appends configs to whatever list runs. Cheapest red checks for prove-gates:
- `TLC_EXTRA_CFGS=Nope.cfg specs/run-tlc.sh JobLock.cfg` -> exit 3 (MISSING line);
- `specs/run-tlc.sh Nope.cfg` -> exit 4;
- a cfg listing no property (e.g. write `SPECIFICATION Spec` to a temp `specs/Empty-<pid>.cfg`,
  run it, delete it) -> exit 5.
Green control: `specs/run-tlc.sh JobLock.cfg` -> exit 0. Evidence of these runs:
red/X22-tlc-red.txt (old script: exit 0 on a missing cfg), red/X22-tlc-green.txt.
