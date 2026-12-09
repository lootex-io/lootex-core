# W4 handoff (T3 GET read-only, B4 worst-case work) — requests for files W4 does not own

All requests are needed before the coordinator rebuilds the e2e stack: the
e2e backend now runs with `READ_ONLY_GUARD=throw` (docker-compose.e2e.yml), and
the dev stack has NODE_ENV=development, whose default is also `throw`.
A `@Refreshes` without a declaration is enforced as read-only (cache
population only), so without H1 every refresh GET answers 500 as soon as it
writes. `public-endpoints.spec.ts` fails until H1/H2 are applied
("every @Refreshes(...) declares ...", "a @ReadOnly() GET reaches no write",
"every table a GET can write is in its declaration", "no GET reaches ... a
destructive call").

STATUS at W4's finish (01:40): H1 and H2 are already in the tree — W1 applied
the declarations (collection / explore / asset controllers, explore/assets is
now `@Refreshes`), W2 declared the order controller's own
(`ORDER_RECHECK_WRITES`), and `public-endpoints.spec.ts` passes (12/12). Keep
H1/H2 below as the record; nothing left to apply unless a later edit undid it.
Still open: H3 (.env.example / README text), H5 (unbounded routes).

## H1 (W1 / W2 owners): give every `@Refreshes` its declared writes

Import in each controller:

```ts
import {
  ASSET_IMPORT, BEST_COLLECTION_OFFER, COLLECTION_OWNER, CONTRACT_TOTALS,
  ORDER_REVALIDATION, queueRefresh, refreshScope, times,
} from '@/common/read-only/refresh-scopes';
import { QueueAsset, QueueCollection, QueueExplore } from '@/core/bull-queue/bull-queue.constant';
```

Replace the decorator line (only the arguments change; the `what` text stays):

| file (owner) | handler | new decorator |
|---|---|---|
| api/v3/collection/collection.controller.ts (W1) | `collectionList` (GET collections) | `@Refreshes('cached collection totals', refreshScope(30, CONTRACT_TOTALS))` |
| same | `getPersonalCollections` | `@Refreshes('cached collection totals and best orders', refreshScope(30, CONTRACT_TOTALS))` |
| same | `getCollectionsPreviewInfo` (by-collection-slugs) | reaches no write: `@Refreshes('cached best orders', refreshScope(100))` (= read-only at runtime; `@ReadOnly()` is equivalent and preferable — then tell W4/coordinator so the doc row becomes `read`) |
| same | `getTradingBoard` | `@Refreshes('cached best orders and best collection offers', refreshScope(30, BEST_COLLECTION_OFFER, CONTRACT_TOTALS))` |
| same | `getCollectionInfo` (GET collections/:slug) | `@Refreshes('best collection offer, cached totals', refreshScope(1, BEST_COLLECTION_OFFER, CONTRACT_TOTALS, queueRefresh(QueueCollection.name)))` |
| same | `getCollectionOwner` | `@Refreshes('collections.owner_address from the contract owner()', refreshScope(1, COLLECTION_OWNER))` |
| api/v3/explore/explore.controller.ts (W1) | `getCollections` | `@Refreshes('cached collection totals and best orders', refreshScope(30, CONTRACT_TOTALS))` |
| same | `assetsTest` | `@Refreshes('cached counts', refreshScope(30, BEST_COLLECTION_OFFER, queueRefresh(QueueExplore.name)))` |
| same | `assetsSimple` | `@Refreshes('best collection offer and its cache', refreshScope(30, BEST_COLLECTION_OFFER))` |
| same | `dailyAssets` | `@Refreshes('cached daily list; best collection offer', refreshScope(30, BEST_COLLECTION_OFFER))` |
| api/v3/asset/asset.controller.ts (W1) | `getAssetByParams` | `@Refreshes('imports a missing asset of an importable contract; re-checks its best orders (throttled)', refreshScope(1, ASSET_IMPORT, times(10, ORDER_REVALIDATION), queueRefresh(QueueAsset.name)))` (10 = 2 columns x MAX_ORDERS_PER_VIEW 5 in AssetService.checkAssetOrderStatus) |
| api/v3/order/order.controller.ts (W2) | `getSeaportOrder` (GET orders) | `@Refreshes('re-checks the shown offers of one token against Seaport (throttled)', refreshScope(1, times(10, ORDER_REVALIDATION)))` (10 = the `Math.min(limit, 10)` candidates of OrderService.getOrder; the old text's "collection rows / owners of the listed assets" is no longer reached) |
| same | `getSeaportOrderHistory` | reaches no write: `@Refreshes('caches its answer', refreshScope(30))` or `@ReadOnly()` (preferable; tell the coordinator, doc row -> `read`) |
| same | `syncSeaportOrder` (GET orders/sync) | `@Refreshes('closes one order Seaport reports filled / cancelled', refreshScope(1, ORDER_REVALIDATION))` |
| same | `getCollectionOffer` | `@Refreshes('collections.best_collection_offer_order_id and its cache', refreshScope(1, BEST_COLLECTION_OFFER))` |

Each declaration was checked against the static check: the tables every
handler can reach are inside its declaration (a scratch test ran
`writesReachable` against these exact values, all handlers clean). The row
bounds (`maxRows`) are estimates from the code (see the comments in
common/read-only/refresh-scopes.ts); the first e2e run with
READ_ONLY_GUARD=throw shows any that is too tight as
`READ_ONLY_GUARD throw: ... wrote more than maxRows=N rows` in the
backend-api log. If one trips, raise that part's `rowsPerItem` with a
comment — do not switch the guard to `log`.

## H2 (W1): `GET api/v3/explore/assets` is `@ReadOnly()` but writes

`ExploreController.assets` (explore.controller.ts ~84) reaches, statically:
1. `@CacheOrQueue` on `ExploreProxyService.assets`: on a cache hit it adds a
   refresh job to the `Explore-Api` bull queue (a Redis write; the job then
   recomputes in the consumer, outside the request);
2. `ExploreService.assets > ExploreCoreService.findAssetsByIds >
   OrderService.getBestCollectionOffer > OrderDao.getBestCollectionOffer`:
   `collection.save` (collections.best_collection_offer_order_id),
   `CacheService.setIfAbsent` (force lock), and `revalidateThrottled` ->
   order-state transitions (seaport_order, seaport_order_asset,
   seaport_order_history, asset_extra, collections) and `delCache` of the
   collection best-order cache.
With READ_ONLY_GUARD=throw this route answers 500 on every cache hit (1.) and
whenever the best collection offer is recomputed (2.).
Fix, either (a) preferred: make the read path read-only — have
`findAssetsByIds` read the stored pointer (`collections.best_collection_offer_order_id`
+ order row) instead of calling `getBestCollectionOffer` (which refreshes),
and drop `@CacheOrQueue` for a plain `@Cacheable` on that path; or (b) declare
it: `@Refreshes('best collection offer of the listed assets\' collections; a cache refresh job', refreshScope(30, BEST_COLLECTION_OFFER, queueRefresh(QueueExplore.name)))`.
Tell the coordinator which; for (b) W4's doc row already says `refresh`.

## H3 (README / .env.example, owner of those files)

`apps/server/configs/.env.example`, after NODE_ENV:

```
# READ_ONLY_GUARD: what happens when a GET handler writes more than its
# @ReadOnly() / @Refreshes(...) declaration allows (SQL INSERT / UPDATE /
# DELETE / DDL of an undeclared table, a Redis write other than cache
# population or a declared key, more rows than maxRows), during the request
# and the background work it starts (apps/server/src/common/read-only/).
#   throw  refuse the write; the request answers 500 (default when NODE_ENV
#          is test or development)
#   log    let it run, log "READ_ONLY_GUARD ..." as an error
#   off    no checks (default otherwise, i.e. production)
# READ_ONLY_GUARD=
```

README operator note (server section):

> **READ_ONLY_GUARD** (`throw` | `log` | `off`). Every GET handler declares
> what it writes (`@ReadOnly()` or `@Refreshes('why', refreshScope(...))`).
> In development and tests the server refuses any other write made while a
> GET runs (including work it starts in the background) and answers 500;
> the log line starts with `READ_ONLY_GUARD`. Production defaults to `off`;
> `log` there reports such writes without refusing them. Bull job
> consumers and crons are not requests and are not checked.

## H4 (docker-compose.yml owner): none needed

The dev compose sets NODE_ENV=development, so the default is already
`throw` there. Consequence: until H1/H2 are applied, refresh GETs in the dev
stack answer 500 when they write. If the coordinator wants a softer start,
add `READ_ONLY_GUARD: log` to backend-api in docker-compose.yml temporarily —
not recommended.

## H5 (B4, W2 / W1): unbounded public routes

See "B4" in notes/W4.md: the worst-case column marks the routes whose
work has no stated bound; each has a fix request there.
