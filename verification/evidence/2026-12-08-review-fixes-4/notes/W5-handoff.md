# W5 handoff requests

## H1 (to W1 / coordinator): harness.ts breaks the Playwright browser flows

`e2e/helpers/harness.ts` now imports `./response-guard` at top level, and
`e2e/helpers/response-guard.ts` line 28 does `import { expect } from 'vitest'`.
Playwright (e2e/browser/*.spec.ts import harness.ts) loads it as CommonJS and
fails before any test is collected:

    Error: Vitest cannot be imported in a CommonJS module using require().
    Error: No tests found.

(`e2e/run.sh browser b7-list-changes.spec.ts`, also every flow in flows.spec.ts.)

Exact change needed (response-guard.ts, owned by W1): do not import `vitest`
at module level. E.g. throw a plain `Error` (or `node:assert`) for a
violation instead of `expect(...)`, or move the vitest-specific part into
`response-guard.setup.ts` (which only the vitest config loads) and keep
`response-guard.ts` runner-neutral. Test: `e2e/run.sh browser
b7-list-changes.spec.ts` collects and runs 1 test.

Status of H1: applied by W1 (response-guard.ts no longer imports vitest); `e2e/run.sh browser` runs again (5/5 passed, W5 final run).

## H2 (to coordinator / W6): remove the CollectionUpdateDTO exception
The client now sends only the CollectionUpdateDTO fields on `PUT collections/:slug` (SDK
`collectionUpdateBody`, apps/client/src/sdk/api/endpoints/collection.ts; slug only in the path;
external links only iconName/name/placeholder/url). Test: `collection-update-body.test.ts`.
`e2e/browser/flows.spec.ts` goes through the same SDK call. Remove `@AllowUnknownFields(...)`
from `apps/server/src/api/v3/collection/collection.dto.ts` and `'CollectionUpdateDTO'` from
`KNOWN_EXCEPTIONS` in `common/validators/request-validation.pipe.spec.ts`. e2e/tests/07 (W1)
still spreads the GET answer through raw calls? — check it goes through `updateCollection`.

## H3 (to server owner of api/v3/order/order-sort.ts, coordinator): no total order on GET orders pages
`orderSortOf(undefined)` returns no ORDER BY, and no key list ends in a unique column, so
LIMIT/OFFSET pages may overlap or skip rows (ties on createdAt/price). The client's open-offer read
for the approval amount (offer-approval.ts) now asks `sortBy: createdAt:ASC` and de-duplicates by
hash, but rows tied on createdAt (bulk orders) can still be skipped. Change: always append
`['id','ASC']` as the last ORDER BY item (and use it alone when no sort is given). Test (db): 150
offers with one createdAt, page 1 and 2 of 100 are disjoint and cover all.

## H4 (FYI to W3, asset.interceptor.ts NewAssetList ~123-135)
`order.listing.startAmount` / `availableAmount` are read from `extra.bestOfferOrder`'s
SeaportOrderAssets (the best OFFER), not the listing. The client does not read these two fields
(grep), so no client effect; wrong data in the answer.

## H5 (optional, W1 harness.ts intentsOf)
TradeIntent gained an optional `shown?: { unitPrice, currencySymbol }` (SDK compares it with the
checked per-unit price at 1 ppm). No signature change; harness keeps passing without it
(e2e 05/10/12/24/26 run green after the change).
