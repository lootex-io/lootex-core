# WD notes (review-fixes-5)

Stack B. Everything below was run after the last edit of the files involved unless said otherwise.

## GAP 1(a) client-contract test

- Real? Yes. Nothing checked that what the client sends is accepted; the first run found 9 classes of
  mismatch (below), V3 among them.
- Added:
  - `apps/client/src/api-contract/client-requests.ts`: `CLIENT_REQUESTS: Record<EndpointName, Sample[]>`,
    `EndpointName` derived from `createApiClient` (a new endpoint function is a client type error until it
    has samples). Option lists iterated from their source constants; the UI's queries built by the same
    builders the components call. "Every parameter of the SDK type" samples are typed `Required<Params>`
    so a new SDK parameter is a type error until it has a sample value. Each sample: 2xx, or a documented
    `expect: {status, why}`.
  - `e2e/tests/30-client-contract.test.ts`: sends every sample to the running API (fixtures: fresh tokens
    of the burnable ERC-721 fixture, listed through the real sell-modal flow for `createOrder` /
    `createBulkOrders`, burned in afterAll; `stranger` signed in for guarded routes; sign-out runs last).
    Also checks at run time that every endpoint function has samples.
  - `apps/client/src/api-contract/client-requests.test.ts` (fast stale-check, no server): runs every
    sample against a recording fetch and checks (a) every endpoint function has samples, (b) every request
    hits a route of `e2e/fixtures/route-matrix.json` and uses only that route's declared query/body keys
    (list body vs object body too), (c) every value of every option constant is actually sent.
    Self-check: re-adding `contractAddress` to the explore sample made it red with
    "query key contractAddress is not declared" (then restored). It cannot judge VALUES (e.g. a decimal
    or a sort key the server refuses): that is the e2e half.
- Builders extracted from components into pure modules (needed to test what the UI sends):
  `features/collection-browser/query-params.ts` (grid, my items, activity, collection offers, sidebar
  personal collections; sort menu / status / activity tab constants), `features/user-browser/offers/query-params.ts`,
  `features/collections/query-params.ts` (trading board tabs), `features/search-bar/query-params.ts`.
  Components now call them: nfts.tsx, use-get-my-items.ts, activity/activity.tsx, offers/index.tsx,
  sidebar.tsx (status radios, personal collections without the `@ts-ignore`, price inputs `min=0 step=any`),
  topbar.tsx (sort menu from `ASSET_SORT_OPTIONS`), user-browser/offers/index.tsx, collections/index.tsx +
  time-range-tabs.tsx (tabs from `TRADING_BOARD_TABS`; removed an `as any`), search-bar.tsx.
- SDK option constants (types derived from them): `ASSET_SORT_KEYS`, `ASSET_ORDER_STATUSES` (asset.ts),
  `COLLECTION_SORT_KEYS`, `COLLECTION_TRADING_DAYS`, `TRADING_BOARD_TIME_RANGES` (collection.ts),
  `ORDER_SORT_ATTRIBUTES/DIRECTIONS`, `ORDER_CATEGORIES`, `OFFER_TYPES`, `ORDER_HISTORY_CATEGORIES` (order.ts).
- Red: `red/GAP1a-red.txt` (first run, 130 samples, 36 failed). Green: `red/GAP1a-green.txt` (128 passed
  after rebuild; ran again in a later run together with 27/09: 128 passed).
- What the first run found, and what was done:
  1. V3 (below): every decimal price filter -> 400.
  2. `page`/`limit` missing -> 400 on every paginated route (route matrix: both required; the DTOs document
     defaults 1 / 10 / 20 / 50 that never apply, because class-transformer does not run `@Transform` for an
     absent key). All UI callers pass both (checked by type-check after the change). Fix: SDK
     `PaginatedParams.page` is now required. `limit` stays optional ONLY because `lib/use-items-query.ts`
     (not mine) adds `limit: 10` before spreading params (TS2783 otherwise) -> handoff item 1.
     Whether the server should apply its documented defaults instead is an open API question (not done).
  3. SDK `GetOrdersParams.sortBy` attributes `per_price`, `platformType` -> 400. Fixed: `ORDER_SORT_ATTRIBUTES`
     = price, perPrice, endTime, createdAt (server ORDER_SORTS). The collection offers tab's `perPrice`
     was outside the SDK type (params were untyped); now typed.
  4. SDK `GetOrdersParams.username / userAddress / offererUserName` -> 400; no caller. Removed from the type.
  5. SDK `GetAssetsParams.contractAddress` -> 400 on explore/assets; no caller. Removed.
  6. `collections.personal` took `Partial<GetCollectionsParams>`: `tradingDays`, `isSimple` -> 400, and the
     sidebar passed `walletAddress` through `@ts-ignore`. New `GetPersonalCollectionsParams`.
  7. `accounts.updateMe` (no caller): `externalLinks` -> 400. `UpdateMeParams` = server UpdateAccountDTO
     (`avatarUrl?`, `introduction?`).
  8. `collections.updateCollection` by a non-owner: 400 "you are not contract owner" (business answer after
     validation), not 403. Documented as the expected answer in the sample; see question Q1.
  9. `assets.syncCollectionMetadata` by a non-owner: 403 "no permission"; `assets.syncContractAssets` for a
     contract not indexed: 403. Documented (an indexed contract would start a full import on the shared fork).
  10. `assets.syncAsset` answered 429 (StrictThrottle) once when the file ran twice back to back; passed on
     every later run. Possible flake if 30 runs right after another file that syncs assets.
- Not covered: request bodies built outside my files (marketplace order bodies are covered through the real
  sell flow; calls inlined in features/asset, cart, purchase, accept-offer are covered only through the SDK
  param types and the "every parameter" samples, not value by value). Browser flow for sidebar/sort is WE's.

## V3 explore price filter refuses decimals

- Real? Yes: `GET explore/assets?priceMin=0.5` -> 400 `priceMin must be a number string` (red/V3-red.txt,
  both the e2e 30 samples and a direct curl).
- Fix: one definition `apps/server/src/common/validators/price-field.ts` (NEW file: `PRICE`, `PRICE_RANGE`,
  `QueryPrice()`, `QueryPriceRange()`); `order.dto.ts` price filters and `explore.dto.ts` priceMin/priceMax
  use it (the local copies in order.dto.ts removed). Client: `normalizePrice` sends only the server's
  decimal (`.5` -> `0.5`, `2.` -> `2`; `-1`, `1e3`, empty -> not sent), and `priceSymbol` only with a price.
- Tests: `apps/server/src/api/v3/request-price-fields.spec.ts` (explore DTOs accept 0.5 / 2.25 / 18 decimals,
  refuse -1, 1e3, .5, 0x10, ...; GetOrderDTO takes the same; GUARD: every request-DTO field named price*
  (not priceSymbol), found through the route metadata, must validate with PRICE / PRICE_RANGE and no numeric
  validator). Red with the old explore validators put back for one run: 3 failed incl. the guard
  (red/V3-red.txt); green red/V3-green.txt. Client: `features/collection-browser/query-params.test.ts`.
- Guard's first run (on the fixed tree): no offender (the test asserts it saw at least 8 price fields).
- Other DTOs, same class (numeric-string validator refusing what the client sends): checked every
  `IsNumberString` / `IsNumber` in api/v3/*.dto.ts. Remaining: order offer/consideration
  identifierOrCriteria/startAmount/endAmount and startTime/endTime (`IsNumberString()`, uint values the
  SDK always sends as integer strings: accepted, e2e 30 sell flow), trait `chainId`, account
  `GetAccountAssetsDTO.chainId` (digits; the client sends digits), auth/account `IsNumber` (JSON numbers).
  None refuses a value the client sends. (They are too permissive for uint256 - `-1`, `1.5` pass
  `IsNumberString()` - but the order-shape checks refuse those; not changed.)
- Route matrix regenerated (`UPDATE_ROUTE_MATRIX=1`): the diff is only priceMin/priceMax validators
  (isNumberString,maxLength -> isString,matches) on the explore/personal routes.

## V14 ParseArrayPipe without whitelist

- Real? Yes: both pipes had no `whitelist`/`forbidNonWhitelisted`; the global pipe skips arrays.
- Red: `apps/server/src/test-support/route-matrix-list-bodies.spec.ts` (new): finds every ParseArrayPipe from
  route metadata; options must equal `REQUEST_VALIDATION_OPTIONS`; the route's own pipe instance must refuse
  `[{undeclaredField}]` naming it. Red: 2 of 3 failed (red/V14-red.txt).
- Fix: `order.controller.ts` both pipes `new ParseArrayPipe({ items, ...REQUEST_VALIDATION_OPTIONS })`.
  New helper `listBodyPipes()` in `test-support/route-matrix.ts`.
- Green: red/V14-green.txt; e2e 30 `createBulkOrders` (real sell modal, two NFTs) and `verifyListingOrders`
  still 2xx; e2e 09-api-abuse 7/7 passed on stack B.

## Orchestrator default (NOT yet confirmed by product owner): the client drops unknown keys

- The grid query (`assetsQueryParams` / `searchToAssetFilters`) whitelists keys AND values: only declared
  explore/assets keys, sort only from `ASSET_SORT_KEYS`, `orderStatus` only known statuses, prices only as
  decimals; anything else in the search state (stale / hand-edited `?search=`, or set by code) is dropped.
  `parseSearchParam` already dropped unknown keys (review 4); unchanged.
- `useActiveTab` takes `tabs`; a link with an unknown `?activeTab=` opens the default tab (`resolveTab`);
  collection and account browsers pass their tab lists. The tab value is now URL-encoded when written.
- API side unchanged: undeclared fields stay a 400 (V14 extends that to list bodies).
- Tests: `features/collection-browser/query-params.test.ts` (20 tests). Red NOT seen: the old builder was
  inline in nfts.tsx (spread every key of the search state into the query), not callable from a test.

## Runs

- server: `check-types` clean; eslint on my server files clean; `pnpm --filter @lootex-core/server test`:
  108/112 suites pass; the 4 failing suites are not mine (public-endpoints.spec: poller_dead_letter
  writes from GET asset; all-exception.filter.spec; currency-price-redact.spec; v16-url-paths.spec).
- client: `check-types` clean; `biome lint` clean; `vitest run`: 398/399 pass, the one failure is
  architecture rule (a): `sdk/order/order-shape.gap2-linear-time.test.ts` imports
  `../../utils/linear-time.test-support` (not my file).
- e2e stack B: 30-client-contract 128/128 (twice); 09-api-abuse 7/7; 27-route-matrix 44/45 - the failure is
  `POST api/v3/orders`: API log "OrderService updateCollectionTotalByAssets failed in the background:
  syntax error at or near ")"" (collection-dao `where ae.asset_id in (:assetIds)` with an empty list, called
  from order.service.ts:893) - not from my change; see handoff item 3. One earlier 27 run failed with 599s
  because the API was restarted mid-run by a rebuild.

## Tests edited
- None of the existing tests were edited.

## New files
apps/client/src/api-contract/client-requests.ts, client-requests.test.ts;
apps/client/src/features/collection-browser/query-params.ts, query-params.test.ts;
apps/client/src/features/user-browser/offers/query-params.ts; apps/client/src/features/collections/query-params.ts;
apps/client/src/features/search-bar/query-params.ts; apps/server/src/common/validators/price-field.ts;
apps/server/src/api/v3/request-price-fields.spec.ts; apps/server/src/test-support/route-matrix-list-bodies.spec.ts;
e2e/tests/30-client-contract.test.ts. Regenerated: e2e/fixtures/route-matrix.json.
No dependencies, migrations or env vars added.

## Product-owner questions (new)
- Q1: editing a collection one does not own answers 400 ("you are not contract owner"); should it be 403?
  (collection.service.ts; recorded as the documented answer in the contract test meanwhile.)
- Q2 (API design): paginated routes require `page` and `limit` although their DTOs document defaults.
  Keep "required" (client now sends them) or make the documented defaults real?

STATUS: DONE
