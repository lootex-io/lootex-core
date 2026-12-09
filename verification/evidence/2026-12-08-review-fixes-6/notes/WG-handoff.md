# WG handoff requests (review-fixes-6)

The class X8 is closed by `apps/server/src/core/dao/castable.ts` (helpers) and
guarded by `apps/server/src/core/dao/castable.spec.ts`. The guard is RED until
H1-H6 below are applied (it lists every remaining site; first run:
`red/X8-guard-first-run.txt`). Every replacement imports from
`@/core/dao/castable`. Rules (castable.ts header): `byteaTextSql(col)` for a
bytea column read as text (never raises), `addressOfSql(col)` for a canonical
address or NULL, `addressIsSql(col, ':param')` / `addressInSql(col, ':list')` for
comparisons, `uintOfTextSql(col)` / `uintOfByteaSql(col)` / `decimalOfTextSql(col, ...)`
for numbers. The argument of the number helpers must be a COLUMN (a
replacement is written as a literal and the planner folds it; proved in
castable.dbtest.ts).

## H1 (WA) apps/server/src/core/order-state/order-state.service.ts — X8 `cancelAllOf` and the other decodes

Proof: `castable.dbtest.ts` "CounterIncremented: a quarantined order whose
counter is 'abc'": the former statement raises (`invalid input syntax for type
numeric: "abc"`) for an OPEN quarantined row, and the event then fails before
any of the maker's valid orders are cancelled; the test "cancelAllOf cancels
the maker's valid orders and leaves the junk row to the start sweep" is RED
until this is applied (`red/X8-red.txt`). For a CLOSED quarantined row the plan
Postgres chose tested `status` first (no error, recorded) - not promised by
Postgres, hence the CASE.

Add `import { addressInSql, addressIsSql, byteaTextSql, uintOfByteaSql, uintOfTextSql } from '@/core/dao/castable';`

1. `cancelAllOf` statement, replace
```
        WHERE offerer = convert_to(:offerer, 'utf8') AND chain_id = :chainId
          AND lower(convert_from(exchange_address, 'utf8')) = :exchangeAddress
          AND CAST(trim(counter) AS numeric) < CAST(:newCounter AS numeric)
          AND status IN (:sources)`,
```
with
```
        WHERE offerer = convert_to(:offerer, 'utf8') AND chain_id = :chainId
          AND ${addressIsSql('exchange_address', ':exchangeAddress')}
          AND ${uintOfTextSql('counter')} < CAST(:newCounter AS numeric)
          AND status IN (:sources)`,
```
(a counter that is not a uint - only a quarantined row can hold one, CHECK
seaport_order_counter_canonical - is NULL: not cancelled, left to
`invalidateQuarantinedOrders`; `trim` is dropped: a stored counter is
canonical. Update the doc comment's last sentence: "a stored counter that is
not a uint (a quarantined legacy row) is skipped, never an error: the start
sweep invalidates it (decision 45 / 56)".)
2. transition `RETURNING id, convert_from(hash, 'utf8') AS hash, ...` -> `RETURNING id, ${byteaTextSql('hash')} AS hash, ...`
3. refreshDerived: `lower(convert_from(soa.token, 'utf8')) AS token,` -> `lower(${byteaTextSql('soa.token')}) AS token,`
4. writeRemaining: `SELECT id, convert_from(start_amount, 'utf8') AS "startAmount"` -> `SELECT id, ${byteaTextSql('start_amount')} AS "startAmount"`;
   and
```
            AND (available_amount IS NULL
                 OR convert_from(available_amount, 'utf8')::numeric > :remaining::numeric)`,
```
   ->
```
            AND (available_amount IS NULL
                 OR ${uintOfByteaSql('available_amount')} IS NULL
                 OR ${uintOfByteaSql('available_amount')} > CAST(:remaining AS numeric))`,
```
   (a stored amount that is not a uint is overwritten by the canonical remaining instead of failing the event)
5. nftContractsOf: `lower(convert_from(soa.token, 'utf8')) AS token` -> `lower(${byteaTextSql('soa.token')}) AS token`
6. invalidateCounterAhead: `SELECT id, convert_from(offerer, 'utf8') AS offerer,` / `convert_from(exchange_address, 'utf8') AS "exchangeAddress",` -> `${byteaTextSql('offerer')}` / `${byteaTextSql('exchange_address')}` (that statement already has `NOT legacy_quarantined`).
7. the offerer filter: ``AND convert_from(so.offerer, 'utf8') IN (:offerers)`` -> ``AND ${addressInSql('so.offerer', ':offerers')}`` (offerers are lower-cased at the call already).

## H2 (WA) apps/server/src/api/v3/order/order.service.ts — X8 / X23 (~1994 `getAccountOrderReceived`, ~2183 history perPrice)

1. received offers by username: the account's wallets must not include a
   quarantined wallet row (a duplicate of another account's address,
   migration 202612080043):
```
          include: {
            attributes: ['address'],
            model: Wallet,
            where: { legacyQuarantined: false },
            required: false,
          },
```
   and the two best-order includes must be offerable (the stored pointers may
   name an order closed / quarantined since) - add `import { offerableWhere } from '@/core/dao/offerable-order';`:
```
        {
          required: true,
          model: SeaportOrder,
          as: 'bestOfferOrder',
          where: offerableWhere({}, 'bestOfferOrder'),
          include: [ ...unchanged... ],
        },
        {
          required: false,
          model: SeaportOrder,
          as: 'bestListingOrder',
          where: offerableWhere({}, 'bestListingOrder'),
          include: [ ...unchanged... ],
        },
```
   (with `required: false` and a `where`, Sequelize puts the condition in the
   LEFT JOIN's ON: the asset stays, without a dead listing). Check the alias
   Sequelize generates in the SQL (`"bestOfferOrder"`); offerable-includes.dbtest.ts has the pattern.
2. history `perPrice`:
```
                (seaport_order_history.price::NUMERIC(78, 17) / seaport_order_history.amount::NUMERIC(78, 17))::TEXT
```
   ->
```
                (seaport_order_history.price::NUMERIC(78, 17) / NULLIF(${uintOfTextSql('seaport_order_history.amount')}, 0))::TEXT
```
   (`amount` is varchar: a non-uint raised, `0` was a division by zero; now
   NULL -> REGEXP_REPLACE of NULL is NULL: perPrice null for such a row.
   `price` is `real`: its cast is exempt in the guard.) Import `uintOfTextSql`.

## H3 (WF, owner of X9) apps/server/src/tasks/order-sync/order.sync.service.ts

`convert_from(soa.token, 'utf8') AS token,` -> `${byteaTextSql('soa.token')} AS token,` (import `byteaTextSql` from `@/core/dao/castable`). No behaviour change for canonical rows.

## H4 (coordinator; unowned) DAO / order-shape files

- `apps/server/src/core/dao/asset-extra-dao.ts` findCollectionBestOfferId:
  `AND lower(convert_from(soa.token, 'utf8')) = :contractAddress` -> `AND ${addressIsSql('soa.token', ':contractAddress')}` (import `addressIsSql` from `./castable`).
- `apps/server/src/core/dao/seaport-order-history-dao.ts` deleteSupersededEventRows:
```
          AND lower(convert_from(hash, 'utf8')) IN (:hashes)
          AND (log_index::text || ':' || lower(convert_from(hash, 'utf8'))) NOT IN (:keep)
```
  ->
```
          AND lower(${byteaTextSql('hash')}) IN (:hashes)
          AND (log_index::text || ':' || lower(${byteaTextSql('hash')})) NOT IN (:keep)
```
  (import `byteaTextSql` from `./castable`).
- `apps/server/src/core/order-shape/net-price.ts` OFFER_NET_PER_UNIT_SQL:
  `SUM(convert_from(fee.start_amount, 'utf8')::numeric)` -> `SUM(${uintOfByteaSql('fee.start_amount')})` and
  `SUM(convert_from(paid.start_amount, 'utf8')::numeric)` -> `SUM(${uintOfByteaSql('paid.start_amount')})`
  (import `uintOfByteaSql` from `@/core/dao/castable`; `so.per_price::numeric` is a `real` column: exempt in the guard).
  The CASE is the SUM's argument, as castable.ts requires. A junk amount now counts as 0 fee / no paid amount (NULLIF -> NULL net: ranked last), never an error on the collection page.
- `apps/server/src/api/v3/account/account.service.ts` ~125:
  `order: [[cast(col('quantity'), 'DECIMAL(78, 0)'), 'DESC']], // quantity is a string`
  -> `order: [[literal(uintOfTextSql('"AssetAsEthAccount"."quantity"')), 'DESC NULLS LAST']], // quantity is a string; a non-uint sorts last (X8)`
  (import `uintOfTextSql` from `@/core/dao/castable`, `literal` from sequelize; check the alias in the generated SQL - it is the findAndCountAll model's name).

## H5 (coordinator; unowned) apps/server/src/api/v3/trait/trait.service.ts — NFT metadata is user data

Real and reachable: a trait whose display_type is `number` / `date` but whose
value is not a number (token metadata, written by anybody who deploys a
contract) made the trait-range / numeric-trait queries of that collection fail
(500). `AND value::NUMERIC(78) >= :minValue` next to `AND trait_type = :traitType`
is the exact X8 shape: Postgres may cast before it filters the trait type, so
a string trait of ANOTHER type in the same collection breaks the range filter.
Import `decimalOfTextSql` from `@/core/dao/castable`; `N17 = { precision: 78, scale: 17 }`, `N0 = { precision: 78, scale: 0 }`:
- ~125/126 and ~285: `MIN(value::NUMERIC(78, 17))` -> `MIN(${decimalOfTextSql('value', N17)})`, same for MAX.
- ~434/435: `AND value::NUMERIC(78) >= :minValue` -> `AND ${decimalOfTextSql('value', N0)} >= :minValue` (same for `<= :maxValue`).
- ~598/599: `AND at.value::NUMERIC(78) >= :${minSql}` -> `AND ${decimalOfTextSql('at.value', N0)} >= :${minSql}` (same for max).
- ~818: `MAX(value::decimal) as _max_, MIN(value::decimal) AS _min_` -> `MAX(${decimalOfTextSql('value', 'numeric')}) as _max_, MIN(${decimalOfTextSql('value', 'numeric')}) AS _min_`.
- ~914/915: `MIN((attr->>'value')::numeric(78,17))::numeric(78,17) AS "valueMin"` -> `MIN(${decimalOfTextSql(`(attr->>'value')`, N17)}) AS "valueMin"` (the outer cast is redundant), same for MAX.
- ~1165: `select id, traitType, displayType, value::numeric` -> `select id, traitType, displayType, ${decimalOfTextSql('value', 'numeric')} AS value`.
A dbtest that seeds a `number` trait with value `abc` in a collection and calls the range filter would be the red; I did not write it (not my file); castable.dbtest.ts covers the helper itself.

## H6 (coordinator; api/v3/contract is not mine) apps/server/src/api/v3/contract/contract.module.ts — decision 58

Register the start-up step next to the service-fee check:
```
import {
  CreatorFeeRecipientStartupCheck,
  ServiceFeeRecipientBootCheck,
} from '@/configuration/marketplace-contracts';
...
    ServiceFeeRecipientBootCheck,
    // review 6, decision 58: a stored creator fee recipient the deny-list
    // refuses switches that collection's fee off and is reported
    CreatorFeeRecipientStartupCheck,
```
Until then `disableRefusedCreatorFeeRecipients` is only exercised by castable.dbtest.ts.

## H7 (WD) client — X23 ERC-1155 quantity coerced to 1n

Found on the client, not the server (the server DTOs take canonical uint strings):
- `apps/client/src/features/purchase/quantity.ts` `clampPurchaseQuantity`: `if (!Number.isFinite(units) || units < 1) return 1n;` silently buys 1 unit for `abc`, `0`, `-3`, `1e400`; also `Number(requested)` loses precision above 2^53 and `Math.floor(1.5)` buys 1. Proposed: return `null` for anything that is not `/^[1-9][0-9]*$/` (string) / a positive safe integer / a positive bigint, keep the clamp to `available` for a valid value, and have `purchase-modal.tsx` (~238) show "Enter a whole number of units, 1 to N" and disable Buy while it is null. Tests: `quantity.test.ts` cases `'abc'`, `'0'`, `'-1'`, `'1.5'`, `''` -> null.
- `apps/client/src/features/transfer/transfer-amounts.ts`: `const wanted = Number.isFinite(units) && units >= 1 ? BigInt(Math.floor(units)) : 1n;` transfers 1 unit for a typed `0` / `abc`. Same rule: an invalid typed quantity makes that row invalid (`null`), the modal (~112, ~290) disables Send and says why; untyped stays 1 (documented default (b) of review 5).
(`sdk/asset/batch-transfer.ts` already refuses `amount < 1n`.)

## H8 (WD, owner of the route-matrix fixture) e2e/tests/27-route-matrix fixture

`PUT orders/sync/:chainId/:txHash` now has a validated body class
(`SyncTransactionDto`: `type?` in swap|sync, `data?` {tokenIn, tokenOut,
amountIn, amountOut} strings <= 80; `ip` / `ipCountry` from the body are a
400). `PUT collections/:slug` by a non-owner answers 403 (was 400). GET
orders / received-offer: `category` / `offerType` invalid values and
`limit=abc` (any list) answer 400 (were silently dropped / 20). Please
regenerate the fixture if 27 fails on these.

## H9 (coordinator) README.md / README.CHINESE.md, decisions.md

README, section "Operator notes" (EN):

> **Creator fee recipients refused by the deny-list (decision 58).** At every
> start the API switches off the creator fee of a collection whose stored
> recipient is the Seaport contract, a currency contract of the chain or the
> collection's own contract (a fee paid there is lost). Each such collection
> is logged (`CreatorFee` warning) and listed:
> `SELECT row_id AS collection_id, old_value AS recipient, reason, created_at FROM migration_quarantine WHERE migration = 'api-start:creator-fee-recipient' ORDER BY id;`
> The fee and recipient stay stored; the owner turns the fee on again with
> another recipient (`PUT collections/:slug` refuses the stored one while the
> fee is active).
>
> **Rows a migration kept as they were (`legacy_quarantined`).** No query
> fails on them any more: every cast or decode of a stored value goes through
> `apps/server/src/core/dao/castable.ts` (a value that is not a number /
> address reads as NULL and is left out).

README (中文):

> **被拒絕清單擋下的創作者版稅收款地址（決策 58）。** API 每次啟動時，若某個 collection
> 儲存的版稅收款地址是 Seaport 合約、本鏈的任一幣種合約，或 collection 自己的合約（付到那裡的版稅會遺失），
> 就關閉該 collection 的創作者版稅，寫一筆 `CreatorFee` 警告日誌，並列入：
> `SELECT row_id AS collection_id, old_value AS recipient, reason, created_at FROM migration_quarantine WHERE migration = 'api-start:creator-fee-recipient' ORDER BY id;`
> 版稅比例與地址仍保留；擁有者改設其他收款地址後可重新開啟（版稅開啟時 `PUT collections/:slug` 會拒絕原地址）。
>
> **遷移時原樣保留的資料列（`legacy_quarantined`）。** 查詢不再因它們失敗：所有對儲存值的轉型或解碼都經過
> `apps/server/src/core/dao/castable.ts`（不是數字或地址的值讀成 NULL，被排除），而不是讓整條 SQL 出錯。

README, section "API" or "Fees, creator fees, whitelist" (EN), behaviour changes:

> `PUT collections/:slug` by a signed-in account that does not own the
> collection answers **403** (decision 60). Enum query values
> (`category`: listing/offer/auction/bundle/other; `offerType`:
> Normal/Collection/Specify; any letter case) that are not one of them, and a
> `limit` that is not a positive integer, answer **400** (they used to be
> ignored or defaulted). `PUT orders/sync/:chainId/:txHash` takes an optional
> body `{ type?: 'swap'|'sync', data?: { tokenIn, tokenOut, amountIn, amountOut } }`
> (strings, at most 80 characters); anything else is a 400.

中文：

> 非擁有者帳號呼叫 `PUT collections/:slug` 回 **403**（決策 60）。列舉型查詢參數（`category`：
> listing/offer/auction/bundle/other；`offerType`：Normal/Collection/Specify；大小寫不拘）若不是其中之一，
> 以及不是正整數的 `limit`，回 **400**（過去會被忽略或改用預設值）。`PUT orders/sync/:chainId/:txHash`
> 的 body 可省略，格式為 `{ type?: 'swap'|'sync', data?: { tokenIn, tokenOut, amountIn, amountOut } }`（字串，最多 80 字元），其他內容回 400。

decisions.md "Review 6 defaults": rows 58 and 60 are implemented as stated
(58: API start step, not a migration - the deny-list depends on
CHAIN_SEAPORT_ADDRESS and on the currency table at run time; report in
`migration_quarantine`, migration `api-start:creator-fee-recipient`, action
`disabled`. 60: 403). Implementer's choice to record (not product-owner
confirmed): with the creator fee active, ANY `PUT collections/:slug` whose
effective recipient is refused answers 400 (even a name-only edit); after the
decision-58 start step such a collection's fee is off, so this only bites a
collection whose recipient became refused after the last start (a currency
added at run time).

## API note (after the *Sql rename; no further renames)
Exported helpers of core/dao/castable.ts: byteaTextSql, addressOfSql, addressIsSql, addressInSql, uintOfTextSql, uintOfByteaSql, decimalOfTextSql, DECIMAL_TYPES.
decimalOfTextSql(expressionSql, type): type is 'N78_17' (default) | 'N78_0' | 'NUMERIC' (keys of DECIMAL_TYPES); the earlier spellings 'numeric' and { precision: 78, scale: 17 | 0 } are still accepted. Interpolate the results through UPPER_CASE / *Sql module constants (lint R7).

## H10 (coordinator; follows H5) apps/server/src/api/v3/trait/trait.service.spec.ts
The three `getTraitLiteral` tests compare the SQL text and still expect `select id, traitType, displayType, value::numeric`. After H5 the line is
`select id, traitType, displayType, (CASE WHEN length(value) <= 200 AND (value) ~ '^-?[0-9]+([.][0-9]+)?$' THEN (value)::numeric END) AS value`.
Replace the expected line in the three snapshots (or build it from `decimalOfTextSql('value', 'NUMERIC')`). Behaviour proof: core/dao/castable-traits.dbtest.ts.
