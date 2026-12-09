# W1 handoff — requests for files W1 does not own

1. **order.service.ts (W2) — quoting helper in `getOrders` (B4 sub-selects).**
   At the time of my inventory, lines ~1662-1666 and ~1700 built
   `convert_to(${this.sequelizeInstance.escape(text)}, 'utf8')` and
   `c.symbol = ${this.sequelizeInstance.escape(options.currencySymbol)}` inside
   `literal(…)`. R7 now rejects every quoting helper (`escape`, `escapeString`, …).
   On my last lint run (`npx eslint 'src/**/*.ts'`) there were no hits any more, so W2 seems to have
   changed it already; please confirm. If not: bind them, e.g.
   `convert_to(:${sqlParam('orderToken', i)}, 'utf8')`, collect the values in a
   `replacements` object, and pass `replacements` to the `findAndCountAll` / `findAll`
   (Sequelize 6.37 applies find-option `replacements` to the generated SQL, including the count query).

2. **Dependency removal (coordinator):** `pnpm --filter @lootex-core/server remove escape-sql-string`
   (apps/server/package.json line 69 and the lockfile). Nothing imports it any more. Also run a
   `grep -rn escape-sql-string apps/server/src`: only comments and a test reproduction remain.

3. **Pin `standard_conforming_strings=on` on the connection (core.module.ts, test-support/db.ts — coordinator).**
   Sequelize's value rendering (replacements, where values) assumes it is on (the PG default). A
   role-level or database-level `off` would make every bound value quoted wrongly. Suggested:
   in `SequelizeModule.forRootAsync` → `useFactory` add
   `dialectOptions: { options: '-c standard_conforming_strings=on' }` (passed to pg as a startup
   parameter), and the same in `test-support/db.ts`. `collection-keyword-search.dbtest.ts` asserts
   the setting on the test connection.

4. **model/entities/collection.entity.ts (coordinator):** `creatorFee` is `DataType.FLOAT` on a
   `numeric` column. PUT now writes the canonical text (`formatFeePercent`). Suggest
   `DataType.DECIMAL` (Sequelize then returns the exact string) and the TS type `string`; readers
   (`order.service.ts` ~386-391 `String(collection.creatorFee)`, interceptors) already stringify.

5. **Order DTOs (W2), from e2e/tests/21-hostile-input.test.ts baseline run** — 5xx / DB errors on
   `GET orders`: `hash`, `offererUsername`, `orderType`, `startTimeLt/Gt`, `endTimeLt/Gt`,
   `exchangeAddress`, `isFillable`, `isCancelled`, `isExpired`, `currencySymbol`, `priceBetween`,
   `priceNotBetween`, `page`; `GET orders/history`: `contractAddress`, `fromAddress`, `toAddress`,
   `userAddress`, `recentDays`, `startTimeLt/Gt`, `platformType`, `page`. The decorators in
   `apps/server/src/common/validators/query-fields.ts` (`QueryPage`, `QueryChainId`, `QueryText`,
   `QueryTextList`, `QueryAddress`, `QueryUintString`, `QueryUuid`) were written for that: they make
   every hostile value a 400 (unit test `query-fields.spec.ts`). Suggest the coordinator moves the
   file to `common/validators/query-fields.ts` (W1 does not own that dir) and W2 applies it. The
   e2e test 21 is green only when these are fixed too.

6. **T17 shape-failing guard (W3): `tasks/collection-trading-data/collection-trading-data.service.ts:223`**
   is still flagged by `shape-failing.spec.ts`. W1 added the condition in its own files
   (`collection.service.ts` floor query, `asset-extra-dao.ts` BEST_*_WHERE, `collection-dao.ts`
   `bestOfferPerPrice`). Note: those queries need migration 202612080021 applied (the e2e DB of
   the baseline lacks the column).

7. **verification/public-endpoints.md (owner of that file):** `public-endpoints.spec.ts`
   "every public route states its worst-case work per request" lists, among others, W1 routes
   `GET contracts/:chainId/:contractAddress`, `GET explore/assets_old`, `GET explore/collections`,
   `GET explore/assets/simple`. Changes by W1 to GET safety, for that file:
   `GET assets`, `GET assets/:id`, `GET assets/username/:username`, `GET explore/assets_old` are now
   `@ReadOnly()` (getAssetCollection no longer creates / updates collection rows);
   `GET explore/assets` is now `@Refreshes` (it re-checks best collection offers and queues a
   cache-or-queue refresh: the static checker found it). Every W1 `@Refreshes` now declares
   `refreshScope(...)` from `common/read-only/refresh-scopes.ts`; the `items` counts I chose
   (RESTRICTED_LIMIT = 30 for lists, 1 for a single collection / asset; `collections/by-collection-slugs`
   = `refreshScope(0)`, the static check finds no table write) should be confirmed by W4.

8. **Pre-existing contract rows**: rows created before this round by the `balanceOf(address)`
   probe may record an ERC-20 as `ERC721`. A one-off read-only audit for the operator (not a
   migration — it needs the chain): for each `contract` row, `supportsInterface(0x80ac58cd /
   0xd9b67a26)`; mismatches to be reviewed by hand.

## Wave 2

9. **W5 — `core/order-shape/order-shape.ts:616`** is the only hit of the error-disclosure rule
   (now wired into `.eslintrc.cjs`). It is a false positive: `error` is our own `ShapeError` here.
   Add above the line:
   `// eslint-disable-next-line no-restricted-syntax -- ShapeError messages are written by order-shape.ts, not upstream text`
   Until that is done, `eslint src` fails on this one line.

10. **W2 — `OrderStateService.revalidateListingsOfAsset` (order-state.service.ts ~647), B4.**
    It loops uncapped over every open listing of the asset. Requests:
    * `openListingsOfAsset`: add `ORDER BY so.per_price ASC, so.id ASC LIMIT :max` with
      `max = 50` (a constant, e.g. `REVALIDATE_LISTINGS_MAX`). The cheapest are the ones that matter for best-listing / floor.
    * When called from a GET path, use `revalidateThrottled`. The GET path is the asset import under
      `GET assets/:chain/:contract/:tokenId`, through `AssetDao.syncAssetOnChain` →
      `revalidateListingsOfAsset`. Pollers keep the unthrottled call, because a transfer must invalidate.
    * Simplest way to do both: an `options.throttled` flag, passed by `syncAssetOnChain` when it runs for a GET.
      `syncAssetOnChain` is W1's file; tell me (or the coordinator) the parameter name and I will thread it.

11. **W4 — `test-support/handler-writes.ts` `sqlText`, Identifier branch.**
    Use `resolveSymbol(checker, arg)` (alias-aware) instead of `checker.getSymbolAtLocation(arg)`.
    As it is, an *imported* SQL constant passed to `.query(...)` counts as unresolved, and the route is reported as writing `*`.
    W1 works around it with `collectionFloorSql()` (`core/dao/floor-price.ts`); the workaround can go once this is fixed.

12. **Owner of `verification/public-endpoints.md`.** Rows to change:
    * Remove the row `GET api/v3/explore/assets_old`. The route is removed (B4: unused by the client,
      unbounded findAlls). `public-endpoints.spec.ts` "every route in the code is listed" fails until the row is gone.
    * Worst-case column, the new bounds:
      * `GET assets` (`?ownerAddress=`): at most HOLDINGS_FILTER_MAX = 5000 holdings ids loaded; a trait filter
        loads at most TRAIT_ASSET_IDS_MAX = 5000 ids per trait group; then one page (`limit` ≤ 30).
      * `GET assets/username/:username`: at most 5000 holdings ids (non-zero balance); then one page.
      * `GET collections?holderUsername=`: one grouped query, at most HELD_CONTRACTS_MAX = 1000 distinct contracts; then one page.
      * `GET explore/assets/simple`: the count is a `count(*)` (it selected every id); no-filter
        calls work (they were a SQL syntax error); one page.
      * `PUT assets/fetch`: at most OWNER_SYNC_NFT_MAX = 500 NFTs per refresh on both the NFT-API path
        (was 20000) and the RPC path. At most 4 refreshes at once in the whole deployment (Redis slots
        `owner-assets-sync:slot:0..3`, TTL = the refresh lock TTL), was 4 per process.
      * `GET collections/order/floor-price`: query validated (`contractAddress`, `chainId` required);
        one indexed floor query (`core/dao/floor-price.ts`).
    * Not bounded by W1 (reported by W4, not in the coordinator's list): `GET assets/:chain/:contract/:tokenId`
      does not cache a miss for an unknown token id.

13. **`ActiveChainConfig` (owner of `common/utils/chain.config.ts`).** There is no wrapped-native token address.
    `floor-price.ts` therefore reads it from the `currency` table (`is_wrapped` currencies of the blockchain with
    `chain_id = ActiveChainConfig.id`), with the value bound, never a literal. If the coordinator wants it in the
    config instead: add `CHAIN_WRAPPED_NATIVE_ADDRESS` (`.env.example`), expose `ActiveChainConfig.contracts.wrappedNative`,
    and W1 switches `FLOOR_CURRENCY_SQL` to `:floorWrappedToken`.
