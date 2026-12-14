# SQL text inventory — apps/server/src (review 3, SQL class)

Every place where the server assembles SQL text or hands Sequelize a piece of
text it pastes into SQL: `sequelize.query`, `literal(`, `where(…)`, `fn(` /
`col(` / `cast(`, raw strings in `order` / `group` / `attributes`, quoting
helpers, and the `*Sql` / `*Clauses` fragment builders. Taken on 2026-12-08
from the tree of review-fixes-3 (line numbers of that tree). Test files
(`*.spec.ts`, `*.dbtest.ts`, `test-support/`) are not listed.

Classifications:

* **const** — the text is constant (or built only from literals, UPPER_CASE
  constants and other checked `*Sql` fragments).
* **bound** — every value is bound: `replacements` (`:name` / `?`; Sequelize
  renders them for the dialect, skipping string literals) or a Sequelize
  `where` / `fn` value.
* **ident-map** — an identifier comes from an UPPER_CASE constant map
  (`TRADING_BOARD_TABLE[timeRange]`) after the request value was checked
  against the enum.
* **sqlParam** — a placeholder *name* built by `sqlParam(prefix, i…)`
  (common/utils/sql.ts: identifier-only, tested); the value is a replacement.

How it is kept true: lint rule R7 (`apps/server/.eslintrc.cjs`) rejects any
other interpolation into SQL text, a non-constant `literal(x)` (member or
imported), a non-constant `col(x)` / `Sequelize.fn(name, …)` name / `cast(v,
type)` type, and any SQL quoting helper (`escape`, `escapeString`,
`escape-sql-string`, `sqlstring`, `pg-format`, …); R10 rejects request data
in `order` / `attributes` / `group` / `include`. `scripts/prove-rules.sh`
probes R7a–R7h. Request values that reach SQL are shaped first
(`common/validators/query-fields.ts`), and `e2e/tests/21-hostile-input.test.ts`
drives every public read with a hostile corpus (no 5xx, no database error in
the API log).

Precondition of every **bound** row: PostgreSQL `standard_conforming_strings
= on` (the default; Sequelize quotes `'` as `''` and leaves `\` alone). It is
asserted by `collection-keyword-search.dbtest.ts`; pinning it on the
connection is a handoff request (W1 handoff, item 3).

## Unsafe at the start of the round

| file:line | what | was | status |
|---|---|---|---|
| api/v3/collection/collection.service.ts ~62, ~1220-1234 (`exploreCollectionsByOpts`) | keyword ORDER BY `literal('CASE WHEN "Collection"."name" ILIKE ' + escapeString('%k%') + …)` | quoting helper (escape-sql-string, MySQL-style, correct only with standard_conforming_strings=on); empty keyword list → `CASE WHEN  THEN` 500 with the SQL in the body; NUL → protocol error 500 | **fixed**: `api/v3/collection/collection-keyword-search.ts` (Sequelize `where` / `fn` / `col` structures, no SQL text; `%`/`_`/`\` matched literally); DB test `collection-keyword-search.dbtest.ts`; dependency import removed (package removal: handoff) |
| api/v3/order/order.service.ts 1662-1666, 1700 (`getOrders`, B4 of this round) | `convert_to(${this.sequelizeInstance.escape(text)}, 'utf8')` and `c.symbol = ${…escape(options.currencySymbol)}` inside `literal(…)` | quoting helper (Sequelize's own escape: dialect-aware, same precondition as replacements), now refused by R7 | **handoff to W2** (W1 handoff item 1: bind as `:replacements` with `sqlParam` names) — R7 fails on these 2 sites until applied |

## Owned by W1 (collection, explore, trait, asset, wallet, account, contract, core/dao)

| file:line | what | classification | status |
|---|---|---|---|
| api/v3/collection/collection-keyword-search.ts 47-77 | keyword filter (`Op.iLike` / `Op.like` / `similarity()` via `Sequelize.where(fn('similarity', col(NAME), keyword))`) and ranking `COALESCE(col ILIKE ANY (ARRAY[…]), false)` | bound (where/fn values), col from constant | new, safe |
| api/v3/collection/collection.service.ts 537-546 (`getRandomAssets`) | `randomSql` CTE | const + bound | safe |
| api/v3/collection/collection.service.ts 785 | totals query | const + bound | safe |
| api/v3/collection/collection.service.ts 964 | totals query | const + bound | safe |
| api/v3/collection/collection.service.ts 1073, 1084-1089, 1134, 1145-1150 | `attributes: [[col('Asset.contract_id'), …]]`, `where(fn('LOWER', col('AssetAsEthAccount.owner_address')), walletAddress)` | const identifiers; value bound by `where` | safe |
| api/v3/collection/collection.service.ts 1704-1730, 1765 (`getTradingBoard`) | table name `${TRADING_BOARD_TABLE[timeRange]}` | ident-map (timeRange checked by `@IsIn(TimeRange)`, G1) + bound | safe |
| api/v3/collection/collection.service.ts 1901, 1930 | trading data / floor | const + bound | safe |
| api/v3/explore/explore.service.ts 313–372 | `mediaJoinSql` and image presence tie-break | fixed left join on asset id and fixed ordering fragment for the curated ascending price grid, no URL enters SQL text | safe |
| api/v3/explore/explore.service.ts 114 | `whereSql.push('(' + traitOptions.whereClauses.join(' AND ') + ')')` | fragments from `TraitService.getTraitsQueryOptions` (sqlParam names, bound values) | safe |
| api/v3/explore/explore.service.ts 126, 454 | `SELECT id FROM contract WHERE address = :address::bytea` | bound | safe |
| api/v3/explore/explore.service.ts 152-154, 468, 584-585 | `lower(name) like :keywordsLike` | bound (LIKE wildcards in the keyword act as wildcards: not injection) | safe |
| api/v3/explore/explore.service.ts 254, 274, 643, 706, 712, 783-793, 1070, 1129, 1190-1200 | `ORDER BY ae.<column> ${cond ? 'DESC' : 'ASC'}` | const (conditional of literals; sortBy only selects) | safe |
| api/v3/explore/explore.service.ts 292-298, 320, 545-569, 978-1003 | `cteSql` / `sql` / `countSql` / `createSql(…)` assembled from `*Sql` arrays | const fragments + bound | safe |
| api/v3/explore/explore.service.ts 305, 321, 812, 852, 872, 884, 892, 1109, 1114, 1170, 1175, 1219, 1228 | `.query(sql, sqlOption)` | bound (`sqlOption.replacements`) | safe |
| api/v3/explore/explore-quest.service.ts 45-56, 64-75 | `cIdsSql`, `assetIdSql` | const + bound | safe |
| api/v3/trait/trait.service.ts 138, 166, 287, 319, 444, 464, 568, 599, 908, 953, 1018, 1046 | trait list / counts / display type | const + bound | safe |
| api/v3/trait/trait.service.ts 505-526 (`getAssetIdsByTraits`) | `"Asset"."traits" @> :${paramSql}` | sqlParam | safe |
| api/v3/trait/trait.service.ts 616-660 (`getTraitsQueryOptions`) | range / exact trait clauses `:${traitTypeSql}` … | sqlParam | safe |
| api/v3/trait/trait.service.ts 790-835 (`getAssetIdsByTraitsTF`, "no longer use") | `UNION` / `INTERSECT` of constant selects, `?` placeholders | const + bound (note: the positional parameters are pushed in request order while the SQL is built per trait group — wrong results possible, not injection; the method has no caller) | safe (dead code) |
| api/v3/trait/trait.service.ts 854 | owner collection slugs | const + bound | safe |
| api/v3/trait/trait.service.ts 1264, 1278-1309 | `literal('')`; `literal(… traitType = :${sqlParam('stringTraitKey', n)} …)` | const / sqlParam | safe |
| api/v3/account/account.service.ts 111 | `order: [[cast(col('quantity'), 'DECIMAL(78, 0)'), 'DESC']]` | const | safe |
| core/dao/collection-dao.ts 421-440 (`bestOfferPerPrice`, new) | best offer by `${OFFER_NET_PER_UNIT_SQL}` | const + bound | new, safe |
| core/dao/collection-dao.ts 452-462 (`updateCollectionTotalByAssets`) | `collectionByAssetSql` | const + bound | safe |
| core/dao/asset-extra-dao.ts 119, 123, 163, 187, 255-268 | best listing / offer with `${BEST_ORDER_SELECT}` / `${BEST_*_WHERE}` / `${BEST_*_ORDER}` | const + bound | safe |
| core/dao/poller-dead-letter-dao.ts 90, 114, 164, 199, 217-236 | dead letters, `SELECT ${COLUMNS}` | const + bound | safe (file owned by W3) |

## Not owned by W1 (reviewed, no change needed unless noted)

| file:line | what | classification | status |
|---|---|---|---|
| api/v3/order/order.service.ts 1652 | `literal(NOT_SHAPE_FAILING_MODEL_SQL)` | const | safe |
| api/v3/order/order.service.ts 1679-1691 | `sameTokenSql` / `conditionSql` / `literal('(SELECT … WHERE ${conditionSql})')` | const fragments around `bytesSql(…)` = quoting helper | **handoff W2** (see above) |
| api/v3/order/order.service.ts 2087-2184, 2228-2272 (history) | `${options.x ? 'AND … = :x' : ''}` | const (conditional of literals) + bound | safe |
| core/dao/order-dao.ts 509-523 | best collection offer `${NOT_SHAPE_FAILING_SQL}`, `${OFFER_NET_PER_UNIT_SQL}`, `${skip.length ? 'AND so.id NOT IN (:skip)' : ''}` | const + bound | safe |
| core/dao/event-poller.dao.ts 29-63 | poller progress | const + bound | safe |
| core/order-state/order-state.service.ts 120, 179, 213, 248-262, 330, 364, 370, 385, 462, 502, 537, 599, 657-663 | order state writes / reads; conditional `AND version = :version`, `NOT IN (:keep)`, `IN (:offerers)`; `${NOT_SHAPE_FAILING_SQL}`, `${OFFER_NET_PER_UNIT_SQL}` | const + bound | safe |
| core/order-shape/net-price.ts | `OFFER_NET_PER_UNIT_SQL` | const | safe |
| core/order-state/shape-failing.ts | `NOT_SHAPE_FAILING_SQL` / `_MODEL_SQL` | const | safe |
| tasks/order-sync/order.sync.service.ts 63-75 | `deadSql` | const + bound | safe |
| tasks/collection-trading-data/collection-trading-data.service.ts 102 | `REFRESH MATERIALIZED VIEW ${TRADING_BOARD_TABLE[range]}` | ident-map (range iterates the enum) | safe |
| tasks/collection-trading-data/collection-trading-data.service.ts 174, 204 | trading data | const + bound | safe |
| common/utils/poller-retry.ts 354 | `UPDATE poller_dead_letter … WHERE id = ${recorded.id}` | a log message for the operator, never executed | n/a |
| scripts/backfill_smart.ts | no SQL text (log strings only) | — | n/a |
| migrations | `db/migrations/*.sql` run by goose (constant files); there is no migration runner in apps/server/src | const | n/a |

## Quoting helpers

| helper | where | status |
|---|---|---|
| `escape-sql-string` (default export `escapeString`) | collection.service.ts import | import removed; dependency removal requested (handoff: `pnpm --filter @lootex-core/server remove escape-sql-string`) |
| `sequelize.escape` | order.service.ts 1664, 1700 | handoff W2 |
| R7 `SQL_HELPER` allow-list | `.eslintrc.cjs` | now only `sqlParam`; `escape` / `escapeString` removed and any quoting helper call or import is an error |

## Address columns (review 4, B4 / U13; W4)

One stored form for every EVM address: `'0x' + 40 lowercase hex digits`.
Enforced by a CHECK per column (`<table>_<column>_canonical`, migration
`db/migrations/202612080043_address_canonical.sql`); a bytea column holds the
text of the address and is checked through `lootex_bytea_text()` (never raises
on non-UTF-8 bytes). Rows that could not be made canonical on upgrade are kept
with `legacy_quarantined = true` (exempt from the CHECK; only a migration may
set the flag, trigger `<table>_legacy_quarantine_guard`) and listed in
`migration_quarantine`. Model writes are lowercased by
`apps/server/src/model/entities/canonical-address.ts` (`addressHooks`:
beforeValidate / beforeSave / beforeBulkCreate / beforeBulkUpdate; test
`canonical-address.spec.ts`). Readers compare with `= lower(:address)` (bytea:
`= convert_to(lower(:address), 'UTF8')`).

| table.column | type | null | canonical form / exemption | CHECK | writers (model API unless noted) |
|---|---|---|---|---|---|
| contract.address | bytea (text) | no | lowercase; `legacy_quarantined` | contract_address_canonical | core/dao/collection-dao.ts (findOrCreate / create), Contract hooks |
| currency.address | bytea (text) | no | lowercase; `legacy_quarantined` | currency_address_canonical | seed migration 202512180081 only |
| collections.contract_address | varchar | no | lowercase; `legacy_quarantined` | collections_contract_address_canonical | collection-dao.ts, collection.service.ts |
| collections.owner_address | varchar | yes (default `'eth'` dropped) | lowercase or NULL | collections_owner_address_canonical | none found in src (legacy default only) |
| collections.official_address | varchar | yes | lowercase or NULL | collections_official_address_canonical | none found in src |
| collections.creator_fee_address | varchar | yes | lowercase or NULL, never the zero address | collections_creator_fee_address_canonical, collections_creator_fee_address_not_zero | collection.controller.ts PUT collections/:slug (DTO lowercases, `''` -> NULL) |
| user_wallets.address | varchar | no | lowercase when `chain_family = 'ETH'` (other families untouched); `legacy_quarantined` | user_wallets_address_canonical | auth.service.ts createAccountAndWallet, wallet.service.ts |
| asset_as_eth_account.owner_address | text | no | lowercase (non-canonical cache rows were deleted, not flagged) | asset_as_eth_account_owner_address_canonical | asset-dao.ts (instance save), contract.service.ts ~476 (bulkCreate: checksummed RPC value, lowercased by the hook) |
| collection_trading_data.contract_address | varchar | no | lowercase (junk rows deleted) | collection_trading_data_contract_address_canonical | tasks/collection-trading-data (from lowercased SQL) |
| seaport_order.offerer | bytea (text) | no | lowercase; `legacy_quarantined` (+ shape_failing) | seaport_order_offerer_canonical | order.service.ts createOrder |
| seaport_order.zone | bytea (text) | no | lowercase; `legacy_quarantined` | seaport_order_zone_canonical | order.service.ts createOrder |
| seaport_order.exchange_address | bytea (text) | no | lowercase; `legacy_quarantined` | seaport_order_exchange_address_canonical | order.service.ts createOrder |
| seaport_order_asset.token | bytea (text) | no | lowercase; `legacy_quarantined` | seaport_order_asset_token_canonical | order.service.ts createOrder bulkCreate (DTO checksums via getAddress; the hook lowercases) |
| seaport_order_asset.recipient | bytea (text) | yes | lowercase or NULL; `legacy_quarantined` | seaport_order_asset_recipient_canonical | same |
| seaport_order_history.contract_address | bytea (text) | no | lowercase; `legacy_quarantined` | seaport_order_history_contract_address_canonical | order.service.ts history rows, order-state.service.ts applyFill bulkCreate |
| seaport_order_history.from_address | bytea (text) | no | lowercase; `legacy_quarantined` | seaport_order_history_from_address_canonical | same |
| seaport_order_history.to_address | bytea (text) | yes | lowercase or NULL; `legacy_quarantined` | seaport_order_history_to_address_canonical | same |
| seaport_order_history.exchange_address | bytea (text) | yes | lowercase or NULL; `legacy_quarantined` | seaport_order_history_exchange_address_canonical | same |

Not address columns (not constrained here): `seaport_order.hash`,
`zone_hash`, `conduit_key`, `signature`, `tx_hash` (hex but not addresses;
their case is not normalised -- known limitation), `poller_dead_letter.event_key`
(contains addresses as written by the poller, lowercase), the
`collection_trading_board_*` materialized views (derived from the tables above).

Raw-SQL writers of these columns: none found in apps/server/src at the time of
writing (survey 2026-12-08; every write goes through a model API, so the hooks
apply). Readers that compared with the checksummed form at the time: see
`notes/W4-handoff.md`.

Other constraints added by W4 this round: `collections_creator_fee_range`
(0-10), `collections_creator_fee_two_decimals` (validated),
`seaport_order_counter_canonical` / `seaport_order_salt_uint256` (validated,
`legacy_quarantined` exempt).

## 2026-12-13 addition

`core/dao/asset-dao.ts` method `replaceErc1155Balance` uses three fixed SQL
statements in one transaction. The observation upsert conditionally accepts a
read block. A zero deletes the holding, otherwise the holding is upserted.
All values use Sequelize named replacements. Table names, columns, ordering
and predicates are fixed. The migration creates the observation primary key
on asset and lowercase owner and cascades deletions from the asset.

The curated board counts assets with a fixed `byteaTextSql('c.address')`
expression and named replacements for chain and addresses. Progress reads
are restricted by chain and the fixed NFT prefix. Neither OpenSea responses
nor visitor-supplied identifiers enter SQL text. The trading board retains
the existing allowlisted table lookup. The observed block excludes both
range and scan progress by literal project prefix.
