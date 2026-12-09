# W2 handoff: requests for files W2 does not own

Each item: file, function, what and why, suggested code. IDs W2-H1 … for reference.

## W2-H0 (to W5 and W3, read first): `salt` is 0x-hex in the client

The coordinator's statement "a stored order's counter **and salt** are canonical uint256 decimal strings" would break every
order the client posts: `apps/client/src/sdk/seaport/format-order.ts` sends `salt` as `0x` + 64 hex digits
(`generateRandomSalt`, or `toBeHex(salt)` padded), and the API returns it as stored (the client hashes it with
`pad(salt as 0x…)` in `get-order-hash.ts`). What W2 implemented:

* `counter`: canonical unsigned decimal, `^(0|[1-9][0-9]{0,77})$` and ≤ 2^256−1 (DTO `IsCanonicalUint256`, DB CHECK
  `seaport_order_counter_canonical`, helper `core/order-state/canonical-uint.ts: isCanonicalUint256Decimal`).
* `salt`: a uint256 written as the canonical decimal **or** `0x` + 1–64 hex digits (DTO `IsUint256Salt`, DB CHECK
  `seaport_order_salt_uint256` NOT VALID, helper `isUint256Salt`). Salt is only hashed, never compared, so no row can
  escape anything by its text.
* W5's current `order-shape.ts` accepts salt = decimal or `0x` + exactly 64 hex digits — compatible with the DTO for what
  the client sends. Note: `generateRandomSalt(domain)` uses `toBeHex(concat(...))`, which drops leading zero bytes, so a
  salt with a domain can be shorter than 64 digits; W5's validator would refuse it (the DTO and DB accept it). Either
  accept 1–64 digits in order-shape.ts (suggest importing `isUint256Salt` from `@/core/order-state/canonical-uint`) or
  make the client pad. W5's choice.
* W3 (OrderLifecycle.tla): the model of T8 needs only the counter: "CounterIncremented(n) cancels every active order of
  the offerer with counter < n, compared as numbers; a stored counter has exactly one text form". Salt plays no role.

## W2-H1 `verification/public-endpoints.md` (W4): rows of the order routes

Replace the last column ("bound") / description as below; `GET orders/event-poller/status` description changes.

| Route | Worst-case work per request (new text) |
|---|---|
| POST `api/v3/orders` | one order: DTO validation (counter canonical uint256, salt uint256, ≤ MAX_CONSIDERATION_ITEMS items), shape check offline, then ≤ 1 hash read (always: IS_VERIFY_ORDER is gone), 1 signature check, ownership read per offered NFT (1), Seaport status + counter (2), collection-offer standard read (≤ 1); one DB transaction; strict throttle. Error answers carry no upstream text (T2) |
| POST `api/v3/orders/bulk` | ≤ MAX_BULK_ORDERS (50) orders × the work of POST orders; one signature check for the batch; one DB transaction; strict throttle |
| GET `api/v3/orders` | one page: `limit` ≤ 100; contract / token / currency filters are sub-selects in the same query (B4: no longer every order id of the collection loaded per request); for an item-offer page of one token ≤ 10 throttled Seaport re-checks, 5 at a time; shape-failing orders are not listed as fillable (T17) |
| GET `api/v3/orders/sync` | one order: 1 Seaport status read (+ ownership/balance reads of its items), never reopens a closed order; error answers carry no upstream text (T2); 404 for an unknown hash |
| GET `api/v3/orders/event-poller/status` | answers only block heights, polling settings and lag per chain; a failed chain read answers `{chainName, unavailable: true}` (T2: the raw error object, which carried the RPC URL, was answered); 1 head read per chain; cached 10 s |
| PUT `api/v3/orders/sync/:chainId/:txHash` | 1 receipt read, 1 head read (only when EVENT_POLLER_CONFIRMATIONS > 0), 1 block header read if a Seaport event is present; only OrderFulfilled / OrderCancelled logs emitted by the configured Seaport are applied, **at most SYNC_TX_MAX_SEAPORT_EVENTS = 16 per request, SYNC_TX_CONCURRENCY = 2 at a time** (order.service.ts); per applied event of an order this server stores: 1 Seaport status read (as of the tx block), and for a fill the owner / balance reads of its NFT (ownerOf, or balanceOf of buyer and seller) and the re-check of that token's open listings; all other logs (any number) cost nothing; NFT transfers are reported from the receipt without reads (T5) |
| GET `api/v3/orders/history` | one page, `limit` ≤ 30, one query (+ count); answer cached 30 s; no chain read |
| GET `api/v3/orders/account/received-offer` | one page, `limit` ≤ 30; DB reads only |
| POST `api/v3/orders/certification` | ≤ CERTIFICATION_MAX_ORDERS (50) orders, each a cached (1 h) certification of an order this server has: per uncached order 1 status read + offerer amount reads of its items; unknown hashes cost one DB read |
| GET `api/v3/orders/collection-offer` | one collection: 1 ranked query, ≤ 3 throttled Seaport re-checks of candidates, 1 `collections` row write; `force` at most once per slug per 30 s; shape-failing offers not ranked (T17) |
| PUT `api/v3/orders/best-listing` | one collection: 1 floor query, at most once per collection per 30 s, otherwise the cached value |
| GET `api/v3/orders/platform-fee` | constant, no I/O |

The `@Refreshes` GETs of `order.controller.ts` now declare their writes for the runtime read-only guard (T3 owner):
`ORDER_RECHECK_WRITES(n)` = tables seaport_order, seaport_order_asset, seaport_order_history, asset_extra, collections;
Redis keys `order:revalidate:*`, `collectionBestListing:*`, `collectionBestOffer:*`, `collection:best:collection_offer:*`;
maxRows 20 per re-checked order (GET orders: 10 orders; GET orders/sync: 1; GET orders/collection-offer: 3 + 1 and the
`:force` key); GET orders/history: no writes. Adjust if the guard measures more in e2e (this was estimated from
`OrderStateService.revalidate`, not measured).

e2e evidence for the PUT row: `e2e/tests/22-order-sync-bounds.test.ts` (an airdrop of 100 mints: ≤ 6 RPC calls by the API;
a sale: ≤ 30).

## W2-H2 `apps/server/configs/.env.example`, `README.md`, `README.CHINESE.md` (T15)

`IS_VERIFY_ORDER` no longer exists (the order hash is always checked; `order.verify-hash.spec.ts` fails if any server
source reads it).
* `.env.example` line ~204: delete `IS_VERIFY_ORDER=true` (and its comment if any).
* `README.md` line ~177 and `README.CHINESE.md` line ~98: remove `` `IS_VERIFY_ORDER` (keep `true`), `` /
  `` `IS_VERIFY_ORDER`（請維持 `true`）、 `` from the API settings row.
* `verification/invariants.md` S12: replace "order hash (skippable with `IS_VERIFY_ORDER=false`)" by "order hash
  (always; no switch, review 3 T15)".
* docker-compose files / e2e: checked, none sets it.

## W2-H3 `apps/server/src/core/dao/asset-extra-dao.ts` (T17; owner: coordinator / W1)

Asset best listing (floor) and best offer must leave out shape-failing orders:

```ts
import { NOT_SHAPE_FAILING_SQL } from '@/core/order-state/shape-failing';
const BEST_LISTING_WHERE = `soa.side = 0 AND soa.item_type IN (2, 3)
  AND so.category = 'listing' AND so.status = 'active' AND ${NOT_SHAPE_FAILING_SQL} AND so.end_time > :now`;
const BEST_OFFER_WHERE = `soa.side = 1 AND soa.item_type IN (2, 3)
  AND so.category = 'offer' AND so.status = 'active' AND ${NOT_SHAPE_FAILING_SQL} AND so.end_time > :now`;
```
(the constants must be declared after the import; `NOT_SHAPE_FAILING_SQL` is the string `'so.shape_failing = false'`).
Makes dbtest `order-shape-sweep.service.dbtest.ts` "T17: an order marked by the dry-run is not the asset best listing"
green, and removes two entries from the guard `core/order-state/shape-failing.spec.ts`.

## W2-H4 `apps/server/src/core/dao/collection-dao.ts` (W1), `bestOfferPerPrice` (~line 410)

Add `AND ${NOT_SHAPE_FAILING_SQL}` after `AND so.status = 'active'` (import from `@/core/order-state/shape-failing`).

## W2-H5 `apps/server/src/api/v3/collection/collection.service.ts` (~1943) and `apps/server/src/tasks/collection-trading-data/collection-trading-data.service.ts` (~223): the floor queries

Both use the unaliased table: add `AND ${NOT_SHAPE_FAILING_TABLE_SQL}` (= `seaport_order.shape_failing = false`) after
`seaport_order.status = 'active'`. The template literal is then an SQL template with an UPPER_CASE constant (R7 allows it).

## W2-H6 `apps/server/src/tasks/order-sync/order.sync.service.ts` `_checkExtraOrder` (~63)

The safety net that recomputes stale `asset_extra.best_*` should also treat a marked best order as stale:
`const deadSql = \`(so.status <> 'active' OR so.end_time <= :now OR so.shape_failing)\`;`
(OrderStateService.markShapeFailing already recomputes the assets of orders whose mark changed; this covers a crash in
between.)

With H3–H5 applied, `pnpm --filter @lootex-core/server test -- shape-failing` passes (it lists exactly these 5 sites
now).

## W2-H7 `apps/server/src/api/v3/asset/asset.service.ts` (optional)

`transferAssetOwnershipOnchain(param, option?: { rpcEnd?: RpcEnd })` drops `atLeastBlock`. OrderService no longer calls
it (it calls `AssetDao.syncOwnershipFromChain(…, { atLeastBlock })` directly); widen the option type to
`{ rpcEnd?: RpcEnd; atLeastBlock?: number }` if other callers should pass the block too.

## W2-H8 global error filter (W6)

`order.controller.ts` exports `publicFailure(route, error, message)`: an HttpException passes through, anything else is
logged with `redactUrls` and answered as a constant 400. W6's filter then sees only HttpExceptions from the order
routes. If W6 prefers unknown errors to reach the filter as 500, change `publicFailure` to `throw error` for non-Http
errors — the test `order.error-disclosure.spec.ts` accepts both (it only requires no upstream text in the answer).

## W2-H9 migrations must be applied before db-tests of order/collection code

`202612080020_order_uint_text.sql` (CHECK constraints) and `202612080021_order_shape_failing.sql` (column
`seaport_order.shape_failing`). Queries in `OrderStateService.refreshBestCollectionOffer`, `OrderDao.getBestCollectionOffer`
and `OrderService.getOrder` reference the column. The W2 dbtests `order-shape-sweep.service.dbtest.ts` and
`order-list-filter.dbtest.ts` run the Up of 202612080021 (ADD COLUMN IF NOT EXISTS) in `beforeAll`, so the e2e database
already has the column since 2026-12-08 ~01:00; 202612080020 is not applied there (its test runs it in a rolled-back
transaction). `e2e/run.sh rebuild` applies both.

## W2-H10 e2e rpc-proxy restart

`e2e/helpers/rpc-proxy.mjs` gained `GET/DELETE /__control/counts` (per caller/method call counter). The running proxy
container loaded the old file; it needs a restart (`e2e/run.sh up` / recreate `rpc-proxy`) before
`e2e/tests/22-order-sync-bounds.test.ts` can count. The fault-rule API is unchanged.

## Wave 2
* W2-H11 `verification/public-endpoints.md` (W4): `GET orders/account/received-offer`, worst case: "one page (limit ≤ 30)
  + count; holdings of at most 20 wallets as a sub-select of the page query (no id list in memory); DB only".
  `GET orders` / `orders/history`: every query field is shape-checked (hostile values are a 400).
* W2-H12 (W3): decision 5 uses the existing transition `active|unfunded → invalidated` (the enforce sweep's). No new
  transition is needed; the statechart could add a note under T13: "also: open collection offers whose target fails
  S18 (decision 5)".
* W2-H13 (W5, client): the server's price sort for `category=offer` is now net-to-seller (decision 6). Sending
  `sortBy=perPrice:DESC&category=offer` gives the best net first.
