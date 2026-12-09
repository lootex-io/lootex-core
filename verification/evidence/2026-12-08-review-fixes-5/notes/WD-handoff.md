# WD handoff requests

1. apps/client/src/lib/use-items-query.ts (owner: coordinator / whoever owns lib/): line ~28
   `queryFn({ limit: 10, ...params, page: pageParam })` -> `queryFn({ ...params, page: pageParam })`
   (every caller passes `limit`; checked). Then in apps/client/src/sdk/api/endpoints/utils.ts (mine,
   or coordinator) make `limit: number` required in `PaginatedParams` (comment there says so). Why: the
   server answers 400 without `limit` (review 5 contract test, finding 2); the SDK type should not allow
   omitting it. Today it would be a TS2783 error, so I left `limit?` optional.

2. WB (common/validators/query-fields.ts), FYI / decision: `QueryPage()` documents "default 1", but the
   default never applies to an absent key (class-transformer runs @Transform only for keys present), so
   `page` is effectively required (400 "page must be an integer number"). Same for the `limit` @Transform
   defaults in the DTOs. Either drop the "default" wording or make defaults real (e.g. class field
   initializers, as SyncCollectionDTO does with `force = false`). Open question Q2 in WD.md. I also added a
   NEW file in your folder: common/validators/price-field.ts (PRICE / PRICE_RANGE / QueryPrice /
   QueryPriceRange, V3) - please keep it as the one price definition.

3. WA / owner of order.service.ts + core/dao/collection-dao.ts: e2e 27 `POST api/v3/orders` fails on stack B
   with API log "OrderService updateCollectionTotalByAssets failed in the background: syntax error at or
   near ")"": `updateCollectionTotalByAssets([], ...)` runs `where ae.asset_id in (:assetIds)` with an empty
   list (order.service.ts:893 calls it without checking `assetIds.length`). Not caused by WD's changes.

4. Coordinator: apps/client/src/architecture.test.ts rule (a) is red because
   `sdk/order/order-shape.gap2-linear-time.test.ts` imports `../../utils/linear-time.test-support`
   (not WD's file).

5. Coordinator, docs: e2e/README.md / verification text could mention e2e/tests/30-client-contract.test.ts
   and apps/client/src/api-contract/ ("every request the client can send has a sample; a new endpoint or
   option is a type error / red test until it has one"). Suggested decisions.md line (orchestrator
   default, NOT yet confirmed by product owner): "The client sends only declared keys and known values:
   unknown keys/values from a link or state are dropped when building API queries and links (unknown
   ?activeTab= opens the default tab); the API keeps refusing undeclared fields with 400, list bodies
   included (V14)."
