# W3 handoffs (for the coordinator)

## H1 — specs/run-tlc.sh

Add to `CFGS`: `SignedOrderRepair.cfg SignedOrderRepair.share.cfg SignedOrderRepair.live.cfg`
(12 properties, all HELD now; ~1 s). Add to `ALL_GUARDS`: `"logDriven", "offerNeedsIndex", "serveNeedsIndex", "conflictSafe"`
(with `--as-found` they give 7 VIOLATED lines on these cfgs, `red/Y2-tlc-asfound-all/summary.txt`).
`expected-violations.txt`: no change. `specs/README.md` table row:

| `SignedOrderRepair.cfg` / `.share.cfg` / `.live.cfg` | repair | review 7 Y2 / Y5: start-up signed item order repair on two replicas, one crash anywhere, share-abort; R1–R4, L1, L2 |

## H2 — apps/server/src/api/v3/order/order.service.ts (`parseOrderResponse`, ~line 1046)

```ts
import { fulfilmentItems } from '@/core/order-shape/signed-items';   // next to the signedItems import
...
  async parseOrderResponse(orderAsset: SeaportOrder): Promise<OrderResponse> {
    // review 7 Y2: an order is served for filling only in the item order its
    // maker signed; one with an item without item_index (not, or not yet,
    // repaired: core/order-shape/signed-order-repair.ts) carries no Seaport
    // parameters (the client's getOrderShape refuses it: "has no Seaport
    // parameters") and is not fillable. Not a 409: list answers would fail a
    // whole page for one closed legacy row kept for its history.
    const items = fulfilmentItems(orderAsset.SeaportOrderAssets);
    const seaportOrder = items
      ? {
          parameters: {
            offerer: orderAsset.offerer,
            offer: items.offer,
            consideration: items.consideration,
            zone: orderAsset.zone,
            ... (unchanged fields)
          },
          signature: orderAsset.signature,
        }
      : null;
    ...
      isFillable: items ? orderAsset.isFillable : false,
```
`getSeaportOrderByDbOrder` and `getSeaportOrderForFulfill` (same file) have no callers; delete them or give
them the same `fulfilmentItems` guard. A unit test for parseOrderResponse with one unindexed item
(expect `seaportOrder === null`, `isFillable === false`) would be the red for this edit; I could not write it
against a file I do not own. `OrderResponse.seaportOrder` type becomes `SeaportOrder | null`
(`order.interface.ts`).

## H3 — test-support/db.ts (W4's file) `insertListing`

Add `itemIndex: 0` to its `SeaportOrderAsset.create` (an order without item_index is not offerable any more;
no current test failed on it, but a future one using it for offerable reads would).

## H4 — verification/invariants.md (proposed text)

**S51 Signed item order known before offering (review 7 Y2 / Y5).** An order with an item without
`item_index` is never offerable (`core/dao/offerable-order.ts`, `unindexedItemSql`) and its Seaport parameters
are never served for filling (`core/order-shape/signed-items.ts fulfilmentItems`). The start-up repair's
invalidation candidates are the open orders whose `order_signed_item_repair` outcome is not `matched`, read on
every start (restart-safe); log rows are written `ON CONFLICT DO NOTHING` and the step runs under a job lock
(two replicas never abort each other). Model `specs/SignedOrderRepair.tla` R1–R4, L1, L2 (as found:
`logDriven`, `offerNeedsIndex`, `serveNeedsIndex`, `conflictSafe`). Tests: `signed-order-repair.dbtest.ts` (Y2 / Y5),
`offerable-order.spec.ts`, `signed-items.spec.ts`, `order-shape-sweep.bootstrap.spec.ts`.

## H5 — verification/statechart-order.md, T13 row family (proposed addition, no new transition)

T13e (or as a note on the X7 repair): "Start-up signed item order repair (review 6 X7, review 7 Y2 / Y5):
open → invalidated for an order whose log outcome is `no-match` / `unhashable`, every start until done
(log-driven; was: only in the start that found it); skipped (with the hash check and the shape sweep) on a
replica that finds the repair's job lock held. Same edge as T13; not offerable while any item has no
`item_index` (not a state: the offerable definition)."

## H6 — decisions.md "Review 7 engineering choices" (implementer's choices, not product questions)

1. An order with an item without `item_index` is not offered and not served for filling, also during the
   first-boot repair window (recoverable legacy listings reappear when the repair reaches them; on a
   large legacy DB that is minutes).
2. A repair search over its 30 s time box is `deferred` (no log row, never invalidated, not offered, looked
   at again at every start) rather than treated as no-match.
3. A replica that finds the repair's lock held skips the hash check and the shape sweep at that start.

## H7 — README text (operator notes; place next to the upgrade section)

### English

**First start after an upgrade: the signed item order repair.** Orders stored by versions before
202612070004 have items without a signed position (`item_index`). At every start the API recovers it in the
background from each order's hash (`OrderShapeSweepService`, one replica at a time). Until an order is
repaired it is **not shown as buyable and its parameters are not handed out for filling**; a recoverable
listing reappears as soon as the repair reaches it. Read the API log line

```
signed item order repair: N order(s) without item_index looked at, M recovered from the order hash (R not in the order read),
P not recoverable (Q open), D deferred to the next start; C open unrecoverable order(s) in the log, I invalidated
```

- `M recovered`: fixed, offered again. `R not in the order read`: their items were stored in another order
  than signed (these were unfillable before).
- `P not recoverable`: no order of the items hashes to the stored hash; open ones are invalidated (`I`). If the
  line says **ABORTED (share limit)**, more than `ORDER_SHAPE_SWEEP_MAX_SHARE` of the open orders would have
  been invalidated: nothing was changed, those orders stay open but hidden; look at them before raising the
  limit.
- `C open unrecoverable order(s) in the log`: includes orders a previous start found but did not get to
  invalidate (it stopped, or aborted); they are invalidated now.
- `D deferred`: an order whose search hit its 30 s time box; it stays hidden and is searched again at the next
  start.
- `signed item order repair: running on another replica (job lock held); skipped here`: normal with
  several API replicas.

Details: `SELECT outcome, count(*) FROM order_signed_item_repair GROUP BY 1;` and
`SELECT r.*, o.status FROM order_signed_item_repair r JOIN seaport_order o ON o.id = r.order_id WHERE r.outcome <> 'matched';`

### 中文

**升級後第一次啟動：簽名項目順序修復。** 202612070004 之前版本存下的訂單，其項目沒有簽名位置（`item_index`）。API
每次啟動時會在背景依每筆訂單的 hash 把它找回來（`OrderShapeSweepService`，同一時間只有一個副本在做）。訂單修好之前
**不會顯示為可購買，也不會把成交參數交給買家**；可修復的掛單在修復到它時就會重新出現。請看 API 日誌這一行：

```
signed item order repair: N order(s) without item_index looked at, M recovered from the order hash (R not in the order read),
P not recoverable (Q open), D deferred to the next start; C open unrecoverable order(s) in the log, I invalidated
```

- `M recovered`：已修好，重新上架。`R not in the order read`：資料庫中的項目順序與簽名時不同（這些訂單之前其實無法成交）。
- `P not recoverable`：任何項目順序都算不出存下的 hash；其中仍開放的會被作廢（`I`）。若出現 **ABORTED (share limit)**，
  代表會被作廢的開放訂單超過 `ORDER_SHAPE_SWEEP_MAX_SHARE`：什麼都沒改，這些訂單保持開放但不顯示；請先查明原因再調高上限。
- `C open unrecoverable order(s) in the log`：包含先前某次啟動已發現、但還沒來得及作廢（中途停止或中止）的訂單，這次會作廢。
- `D deferred`：搜尋超過每筆 30 秒上限的訂單；保持隱藏，下次啟動再找。
- `signed item order repair: running on another replica (job lock held); skipped here`：多個 API 副本時屬正常。

明細：`SELECT outcome, count(*) FROM order_signed_item_repair GROUP BY 1;` 以及
`SELECT r.*, o.status FROM order_signed_item_repair r JOIN seaport_order o ON o.id = r.order_id WHERE r.outcome <> 'matched';`

## H8 — migration

`db/migrations/202612080090_order_asset_unindexed_idx.sql` (partial index; Up / Down; no data change). Applied
on the W3 e2e stack by `migrate` (index present). Needs applying to the normal stack's DB with the others.
