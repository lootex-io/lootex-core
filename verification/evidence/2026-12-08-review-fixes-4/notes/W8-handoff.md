# W8 handoff requests (files W8 does not own)

## H1 — order history shows blocked collections / spam assets, hides history without a collections row

- File: `apps/server/src/api/v3/order/order.service.ts`, `getOrderHistory` (~line 2086, the
  list query) and its count query (~line 2189). Same text also in
  `order.service.w2baseline.ts` (W2's baseline copy, leave it).
- Current: `WHERE (collections.block != 'Blocked' OR asset_extra.block != 'Blocked')`.
  Evaluated on the e2e Postgres (`red/own-W8-6-history-block-filter.txt`):
  blocked collection + normal asset → shown; normal collection + spam-blocked asset →
  shown; no `collections` row (LEFT JOIN miss) → NULL → the row is dropped.
- Change (both queries):
  ```sql
  WHERE collections.block IS DISTINCT FROM 'Blocked'
    AND asset_extra.block IS DISTINCT FROM 'Blocked'
  ```
  (a collection-offer row has no asset, so `asset_extra` is NULL there, which passes).
  Product question if the coordinator prefers: should history of a contract with no
  `collections` row be shown? With the change it is; today it is silently hidden.
- Test (db test, e.g. `api/v3/order/order-history-block.dbtest.ts`): insert a history row
  for (a) a collection with `block='Blocked'` and an asset with `block='Normal'`, (b) a
  normal collection with an asset `block='Blocked'`, (c) a normal collection and normal
  asset; `getOrderHistory({ contractAddress, limit: 20, page: 1 })` returns only (c).
  Fails today on (a) and (b).
- Severity: LOW-MEDIUM (moderation bypass in the public activity feed; no funds).

## H2 — `@Refreshes` declared write lists (W3 refresh-scopes.ts / controller owners)

Details and evidence level in `notes/W8.md` § "@Refreshes write lists". Requests:
1. `api/v3/asset/asset.controller.ts:440` (`GET assets/:chain/:contract/:tokenId`): either
   declare `times(REVALIDATE_LISTINGS_MAX, ORDER_REVALIDATION)` (50, `order-state.service.ts:60`)
   or pass a cap of 10 from the import path (`core/dao/asset-dao.ts:332`); drop
   `BEST_COLLECTION_OFFER` if it is truly unreachable there. Test: a route-matrix / guard test
   that the declared revalidation bound ≥ the `max` the import path passes.
2. `api/v3/collection/proxy/collection-data.service.ts:94`: the bare
   `this.orderService.getBestCollectionOffer(collection.slug, true);` (un-awaited, forced,
   after the awaited non-forced call) — remove it, or await it and declare `times(2,
   BEST_COLLECTION_OFFER)` for `collections/:slug`. Test: with the guard in `throw`, a mocked
   orderService records ≤ 1 forced call per request.
3. `orders/sync`: question for W2/W3 — should `revalidate` skip the version bump when the
   chain status is unchanged?
4. Bull consumers run handler bodies outside the request context (unguarded writes). If that
   should be guarded, W1 (`core/bull-queue/cache/*`) would have to wrap the consumer in a
   read-only context with the route's declaration.

## H3 — `QueryUintString` accepts leading zeros (W6, `common/validators/query-fields.ts:94`)

`/^[0-9]{1,78}$/` accepts `07`, `007`, …; `GET assets/…/07` misses the stored row `7` and goes
to the import path, whose RPC result echoes the requested id (`rpc.service.ts:233`). Change:
`/^(0|[1-9][0-9]{0,77})$/` (or a Transform to `BigInt(v).toString()` before the check). Test:
DTO spec rejects `07` / `00`; a db test that `GET assets/…/07` does not create a second asset
row. NOT reproduced by W8 (read only).

## H4 — explore `assets/test` serves `/assets` data after a queue refresh (explore owner)

`api/v3/explore/proxy/explore-proxy.service.ts:16`: `assetsTest` is decorated with
`@CacheOrQueue(QueueExplore.name, QueueExplore.process.assets, …)`; the consumer
(`explore.consumer.ts`) always runs `dataService.assets(data)` and caches it under the job's
cacheKey (the `/test` key). Give `assetsTest` its own process name + consumer handler, or remove
the public `/test` route. LOW.
