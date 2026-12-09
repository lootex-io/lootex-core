# WC handoff requests (review-fixes-6)

## H1 (WA, owner of verification/invariants.md) - new invariant "Signed order hash"
Please add (section next to the order-shape / quarantine invariants):

> **Signed order hash (review 6, X7).** For every order row not in a closed state, the order
> parameters reconstructed from storage (offerer, zone, items in `item_index` order, order type,
> times, zone hash, salt, conduit key, counter) hash (EIP-712 struct hash of Seaport 1.6
> `OrderComponents`, what `getOrderHash` returns) to the stored order hash. Addresses hash as 20
> bytes and numbers as uint256 values, so canonical spellings (lowercase addresses, padded hex
> salts) never change the hash; the item ORDER does. Enforced by: `OrderService.createOrder`
> (stores the hash the contract computes and the signed position of every item);
> `core/order-shape/signed-order-repair.ts` at start-up (recovers `item_index` of rows stored
> without it from the hash, invalidates open orders it cannot recover; the hash check reports
> every open order that does not reconstruct, enforce mode invalidates it); there is no guessed
> item order any more (`signed-items.ts`). Tests: `signed-order-hash.spec.ts`,
> `signed-order-repair.dbtest.ts`, `scripts/upgrade-test.sh` (both upgrade paths:
> "hash invariant ...").

## H2 (coordinator, e2e/tests/28-legacy-live-chain.test.ts - not mine)
`seedLegacy` (e2e/helpers/legacy-seed.ts, mine) now ends with what the server does at its first
start after the migrations: the signed item order repair (write half only: item_index + log, no
status change), run with the compiled module in the API container. So after the seed the real
listings A..F HAVE item_index again (recovered from their hash). One assertion of test 28 checks
the opposite and will fail; please replace (in `it('the migrations bring the legacy rows to their
post-upgrade state'`):

```ts
    expect(
      sql(`select count(*) from seaport_order_asset where seaport_order_id = ${lit(real.A.id)} and item_index is null`)[0][0],
    ).not.toBe('0');
```
with
```ts
    // review 6, X7: the start-up repair recovered the signed item order of the legacy rows from
    // their order hash (the synthetic copies carry a made-up hash: no item order matches them)
    expect(
      sql(`select count(*) from seaport_order_asset where seaport_order_id = ${lit(real.A.id)} and item_index is null`)[0][0],
    ).toBe('0');
    expect(
      sql(`select outcome from order_signed_item_repair where order_id = ${lit(real.A.id)}`)[0][0],
    ).toBe('matched');
    expect(
      sql(`select outcome from order_signed_item_repair where order_id = ${lit(synthetic.counterAheadA)}`)[0][0],
    ).toBe('no-match');
```
Requires the stack's API image to contain `dist/core/order-shape/signed-order-repair.js`
(`e2e/run.sh rebuild` after this round's server changes) and migration 202612080080 applied.
NOT run by me (stack A is WA's, test 28 needs a rebuild).
Why the helper must do this: `signedItems` no longer guesses the order of rows without
item_index (X7); without the repair the API would serve A..F's items in read order.

## H3 (coordinator) - README.md / README.CHINESE.md, section on upgrading / start-up checks

EN:
> **Signed order hash (start-up, review 6).** Orders stored before item positions were recorded
> (`item_index`, 2026-12-07) are repaired at the first start of this version: for each one the
> server tries the orders of its items until the stored parameters hash to the stored order hash,
> and records that order. Orders for which no item order matches (or whose stored values are not
> an order Seaport can carry) are reported and, when still open, invalidated - unless more than
> `ORDER_SHAPE_SWEEP_MAX_SHARE` of the open orders would be (then nothing is invalidated and an
> error is logged). Then every open order is checked: its stored parameters must hash to its
> stored hash; `ORDER_SHAPE_SWEEP=dry-run` (default) reports, `enforce` invalidates. Results:
> `SELECT outcome, count(*) FROM order_signed_item_repair GROUP BY 1;` and the log lines
> "signed item order repair" / "signed order hash check".
> **Rows attached to a quarantined duplicate.** When two contract / currency / collection rows
> are one address once lowercased, the upgrade keeps the earliest and flags the others; rows that
> refer to a flagged row by id (assets, order items, traits) stay attached to it. List them with
> `SELECT * FROM legacy_quarantine_children;` and re-point them by hand if they belong to the
> kept row.

中文:
> **已簽訂單雜湊（啟動檢查，第六輪審查）。** 在記錄項目位置（`item_index`，2026-12-07）之前存入的訂單，
> 會在此版本第一次啟動時修復：伺服器逐一嘗試該訂單項目的排列順序，直到儲存的參數雜湊值等於儲存的訂單雜湊，
> 並記錄該順序。找不到任何吻合順序（或儲存值不是 Seaport 能承載的訂單）的訂單會被列出；仍在開放狀態者會被作廢——
> 除非會被作廢的訂單超過開放訂單的 `ORDER_SHAPE_SWEEP_MAX_SHARE`（此時一筆都不作廢，並記錄錯誤）。
> 接著檢查每一筆開放訂單：儲存的參數必須雜湊為儲存的雜湊；`ORDER_SHAPE_SWEEP=dry-run`（預設）只回報，
> `enforce` 會作廢。結果：`SELECT outcome, count(*) FROM order_signed_item_repair GROUP BY 1;`，
> 以及日誌中的「signed item order repair」／「signed order hash check」。
> **仍掛在被隔離重複列上的資料列。** 兩筆 contract／currency／collection 在轉為小寫後是同一個地址時，
> 升級會保留最早建立的那筆並標記其餘各筆；以 id 參照被標記列的資料（資產、訂單項目、特徵）仍掛在被標記列上。
> 用 `SELECT * FROM legacy_quarantine_children;` 列出，若屬於保留列，請手動改指過去。

## H4 (coordinator) - decisions.md text (engineering decisions; no new product question)
- Review 6, X7: the item order of an order stored without `item_index` is never guessed. It is
  recovered from the order hash at start-up (all permutations per side, at most 8! combinations;
  a permutation of identical items gives the same hash, so any match is the signed order) and
  persisted; the repair log `order_signed_item_repair` is the "stored before the shape check"
  marker for the sweep (legacy rule set). Orders that cannot be recovered are invalidated when
  open (an order whose signed parameters are not in storage cannot be filled here) - in every
  ORDER_SHAPE_SWEEP mode, share-limited by ORDER_SHAPE_SWEEP_MAX_SHARE. Analogue of the product
  default "open orders quarantined by 0043 for junk addresses are invalidated". The start-up hash
  check of every open order follows ORDER_SHAPE_SWEEP (dry-run reports, enforce invalidates).
- Review 6, X21: rows referring by id to a row quarantined as a duplicate are not re-pointed
  automatically (two assets with one token id under one contract would collide); operator view
  `legacy_quarantine_children`. 0043's Down removes the report rows of the quarantines it undoes.

## H5 (coordinator, FYI) - lint
`pnpm --filter @lootex-core/server lint` currently fails on R7 in `api/v3/order/order.service.ts`
and `core/order-state/order-state.service.ts` (helpers like `uintOfByteaSql(...)` called inline
inside SQL template literals; R7 accepts only *Sql-named bindings there - assign
`const xSql = uintOfByteaSql('...')` first, as I did in net-price.ts) and on
`core/third-party-api/gateway/provider-fetch.ts` (raw fetch). Not my files.
