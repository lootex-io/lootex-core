# W7 handoff requests

## H1 → W4 (db/migrations): table poller_range_target (U19) — NEEDED, code depends on it

(Supersedes an earlier version of this note that asked for a `targets` column on
poller_range_read: TLC refuted that design, see W7.md U19.)

U19: after a second read differs, the NFT poller re-reads the range but synced only
the assets / holders named in the NEW logs; an ERC-1155 holder (or an ERC-721 token)
named only in the vanished log kept a stale balance / owner. Fix (model:
specs/PollerProgress.tla `tg`, PollerProgress.reorg*.cfg): every target a read
names is stored BEFORE it is applied and kept until its block is final; every read
of a block syncs all stored targets of that block.

Request: a NEW migration, ready to copy:
`verification/evidence/2026-12-08-review-fixes-4.parts/notes/W7-202612080050_poller_range_target.sql`
→ `db/migrations/202612080050_poller_range_target.sql` (W4 owns db/migrations; I did
NOT create it there since W4 has not answered). **Blocking for the NFT poller:**
without the table every NFT poller round fails at `rangeTargets().inRange` (it
throws, nothing is saved, the round is retried — no data is lost, but the NFT
poller does not move). The DAO's DB test
(`core/dao/event-poller.range-target.dbtest.ts`) uses the real table when it exists,
else a temporary copy of this definition. Content:

```sql
CREATE TABLE IF NOT EXISTS poller_range_target
(
  poller     varchar(32) NOT NULL,   -- 'nft-transfer'
  scope      text        NOT NULL,   -- project name
  block      bigint      NOT NULL,   -- block of the log that named the target
  target_key text        NOT NULL,   -- contract:tokenId:from:to
  target     jsonb       NOT NULL,   -- {contractAddress, tokenId, chainId, fromAddress?, toAddress?, isErc721Burn?, blockNumber}
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (poller, scope, block, target_key)
);
-- Down: DROP TABLE IF EXISTS poller_range_target;
```

New table, no backfill, `IF NOT EXISTS`: safe on upgrade, idempotent. Rows are
deleted once their block is final (bounded by the confirmation window ×
transfers per block). Code: `apps/server/src/core/dao/event-poller.dao.ts`
(W7).

No migration needed for U9 (SALE history de-dup is done in code: see W7.md).

## H2 → W2 (order-shape sweep): per-row failure in `markShapeFailing`

`OrderStateService.markShapeFailing` (W7) now applies a batch that fails (e.g. a
legacy row that violates a NOT VALID CHECK) row by row and returns only the ids
whose mark changed; ids that could not be written are logged at error level
(`markShapeFailing: order <id> could not be marked ...`) and skipped, never
retried in a loop. The sweep (W2) needs no change for that; if the sweep has its
own batch loop over seaport_order UPDATEs, it should follow the same rule
(skip-and-report, bounded). Please check `order-shape-sweep.service.ts` for any
`for(;;)`/while loop that re-selects rows it failed to update.

## H3 → coordinator (verification/decisions.md, not W7's): decision 11 text (U9)

Append to decision 11's **Limitation** sentence: "Inside the confirmation window
the second read re-applies what the chain has now and does not make the record
worse: a fill / cancel re-mined at another log index leaves one history row (the
superseded row of the same transaction and order is deleted once the new one is
written, invariants S33); a holder named only by a vanished transfer is synced
again (S34). Not retracted: a final state already entered, a lowered remaining
quantity, a row of an order the new answer no longer names, anything older than
the window." And in its test column add: `reorg-review4.spec.ts`, TLC
`PollerProgress.reorg*.cfg` (`S9`, `S9a`, `S10`).

## H4 → coordinator, FYI (not W7's files)

* `SeaportOrderHistory` entity now maps a column `seller_inferred` that the e2e
  database does not have yet (migration not applied there): every
  `SeaportOrderHistory.create` / `bulkCreate` fails with `column
  "seller_inferred" of relation "seaport_order_history" does not exist`
  (probed directly). Three existing
  tests of `core/order-state/order-state.service.dbtest.ts` fail at a history
  insert (stack at `SeaportOrderHistory.create` / `bulkCreate`); I have NOT seen
  them pass after my changes. Re-run after the migration is applied.
* `src/model/entities/*.entity.ts` (`hooks: addressHooks(...)`) do not type-check
  (TS2769), so `pnpm --filter @lootex-core/server test` fails to compile every
  suite that imports an entity. I ran the unit / DB tests with ts-jest
  diagnostics off (`check-types` separately: no error in my files).

## H5 → owner of tasks/order-sync/order.sync.service.ts (W2 / coordinator): recompute when a start time passes

Since review 4 the offerable definition (`core/dao/offerable-order.ts`, edited by W7
on the coordinator's instruction) requires `start_time <= now` (orchestrator default,
NOT yet confirmed by the product owner). Stored best values computed while an order
had not started leave it out, and nothing announces the start. Request, in
`_checkExtraOrder` (every 30 s): also recompute
(a) every asset that has an `active`, not shape-failing order whose `start_time` is
in `(since, now]` — `since` = the previous run's `now` (in memory; first run after a
start: `now - 3600`) — via `orderQueueService.updateAssetBestOrder(assetId, null,
ListingAndOffer)`; and (b) for collection offers (`offer_type = 'Collection'`) in the
same window, `OrderStateService.refreshBestCollectionOffer(token, chainId)`.
Test: a listing with `start_time = now + 1` that is cheaper than the stored best
listing becomes the stored best listing on the first run after its start.
Limitation to note if not done: until then a cheaper not-yet-started order is
missing from the stored best listing / best collection offer after it starts, until
another change of that asset recomputes it.

## H6 → coordinator (verification/decisions.md): clocks (decideOpenState review C)

Add under decision 8 (or "Other choices"): "Time conditions use the server /
database clock: reads compare `start_time` / `end_time` with Postgres `now()`, the
expiry cron (T10) with the API server's clock. Seaport compares with the block
timestamp. With synchronised clocks the gap is the skew plus one block (about 2 s):
an order may be offered for a moment after its last fillable block or hidden a
moment before. Not handled; a fill in that gap is still recorded from its event."
