# WD notes (review-fixes-6)

PROGRESS: done — notes final. Stack B torn down (WB, WF, WG all STATUS: DONE).

Stack B (lootex-e2e-b): I brought it up at 08:3x (`e2e/run.sh up` with the stack B env); shared with WB/WF/WG;
lock `locks/stack-b` taken for every rebuild / browser / SSR-log run of mine.
Red/green files: `verification/evidence/2026-12-08-review-fixes-6-work/red/` (paths below are relative to it).

## X3 — route values became raw API path text (SSR)
- Real? In the code yes; on the running stack NOT reachable (measured). Next.js 14.2.33 hands `params` still
  percent-encoded (`..%2F` stays one segment; the API answers 400 for `collections/:slug`) and dot segments never
  reach the page (404 before render): with the OLD pages+endpoints put back, no SSR request went to another route
  (X3-e2e-red.txt). Reachable wherever a page gets a DECODED value (a Next.js version / route that decodes params,
  or any caller passing a decoded value): unit red shows `getCollection('../orders/platform-fee')` requesting
  `/api/v3/orders/platform-fee`, and `getAsset` with `%2e%2e` segments normalised by the URL parser.
  Severity as measured: LOW now (latent), MED where params arrive decoded. Fixed by design anyway.
- Red: X3-red.txt (unit, 239 failing cases on the old endpoints), X3-e2e-red.txt (the measurement above).
- Fix (the class): ONE path builder `apps/client/src/sdk/api/path.ts`: `apiPath(...fixed words | segment.<kind>(value))`;
  kinds slug / chainShortName / address / tokenId / chainId / txHash, each pattern-checked then `encodeURIComponent`ed
  as ONE segment (patterns admit no `/ ? # % \`, no dot segment); `InvalidPathSegmentError` before any request.
  `assetSegments` / `contractSegments` take `{chainShortName, contractAddress, tokenId}` or the legacy
  `chain/contract/token` string (split, each part checked — the e2e harness passes strings).
  Every endpoint in `sdk/api/endpoints/**` uses it (static paths too). `createRequest` (request.ts) refuses at run time
  a path with a dot / empty segment, `%2e %2f %5c %25 %00`, `? # \` or space (the exposed `request`, e.g. the harness).
  SSR pages decode each route value once (`utils/route-param.ts`) and hand it to the SDK, which checks it: invalid -> 404.
  `getAsset/syncAsset/syncContractAssets/getCollection/getMetadata/updateCollection` are now `async` (a refusal is a
  rejected promise, never a sync throw).
- Tests: `sdk/api/path.test.ts` (every dynamic endpoint x 23 payloads: `..`, `.`, `%2e%2e`, `%2E%2E%2F…`,
  `%252e…` double-encoded, `..%252F`, `/`, `?`, `#`, `\`, `%5c`, NUL, space, empty …; builder unit tests; request
  backstop), `utils/route-param.test.ts`; e2e `tests/11-frontend.test.ts` new block: every payload at every position
  of `/collections/[slug]` and `/assets/[chain]/[contract]/[tokenId]` sent RAW (node http, no client normalisation)
  -> 404, and the frontend's own fetch log (next.config `logging.fetches.fullUrl`, which was mistyped `fetched` and
  so off) shows no API request but the page's own route with one segment per value. Green: X3-green.txt, X3-e2e-green.txt.
- Guard: `architecture.test.ts` rule h: in `sdk/api/endpoints/**` every `path:` is `apiPath(`; apiPath arguments only
  string-literal words, `segment.<kind>(…)`, `...assetSegments(…)`/`...contractSegments(…)`; no template literal with
  interpolation that starts with `/`; no string `+`; no `as ApiPath`/`as PathSegment` outside path.ts; SSR pages under
  app/ call no `fetch(`/`.request(`. Self-check probe included. First switch-on against the old endpoints
  (X3-guard-first-run.txt): 42 offenders — 35 raw string/template `path:` (7 of them interpolated: asset.ts getAsset,
  syncAsset, syncContractAssets; collection.ts getMetadata, getCollection, updateCollection; misc.ts syncTxHash) and
  the 7 interpolated templates themselves. Rule d (no `/v3/` outside sdk) unchanged.
- Also: `next.config.mjs` `logging.fetched` -> `logging.fetches` (typo; the dev server now logs server fetches).

## X5 — `?search=` overrode the page's collection
- Real? Yes. Severity MED (UI spoofing under a verified header), as rated by the orchestrator.
- Red: X5-red.txt (unit, 3 failing), X5-browser-red.txt (Playwright, old code put back for the run: the crafted link
  showed the other collection's grid — no card of the page's own).
- Fix: page-owned filters are applied LAST in `assetsQueryParams` (collectionSlugs of a collection page, chainId,
  walletAddress; on an account page the collection is the user's own sidebar filter) and are not expressible in
  `?search=` on a page that owns them: `parseSearchParam(text, { pageOwns })`, `SearchProvider pageOwns`,
  collection page passes `COLLECTION_PAGE_OWNS = ['collection']`. Chain and wallet were never search keys.
- Tests: `features/collection-browser/page-owned-filters.test.ts`; browser `e2e/browser/review6-url-state.spec.ts`
  (two crafted links: every grid request names only the page's slug, same result count as the plain page, no chip,
  URL state rewritten). Green: X5-green.txt, X5-browser-green.txt.
- Guard: the unit test asserts the page-owned keys are the LAST keys of the query object.

## X6 — Accept without the clicked asset
- Real? Yes (the profile Offers row passed no asset; the modal fell back to `order.assets`, i.e. compared the order
  with itself). Severity LOW–MED (the row is the order, bound by hash).
- Red: X6-red.txt (`assetsToHandOver` written with the old modal logic verbatim).
- Fix: `AcceptOfferButton.asset` is REQUIRED (`Asset | null`; null only where the user picks items — collection
  offers); an item offer reached with null is refused (`OfferAssetMissingError`) in the button and in the modal
  (`assetsToHandOver`: never `order.assets`); `acceptOrdersAndIntents` refuses an empty asset list. Callers: profile
  Offers passes the row's shown item (Item column) or null for a collection offer row; asset page offers pass the page
  asset (no longer `?? order.assets[0]`); price box `asset ?? null`; collection offers tab `null`.
  SDK: `Marketplace.acceptOffers` -> `assertTradeIntents(…, { callerAsset: true })` refuses an intent without contract
  or token id ("only for the asset the caller shows").
- Tests: `features/accept-offer/offer-asset.test.ts`, `sdk/order/x4-net-offer.test.ts` (X6 block). Green: X6-green.txt.
- Guard: the type (`asset` required) + the SDK refusal.

## X4 — "better offer" compared gross
- Real? Yes in code. Severity MED (order bound by hash; server enforces exact fees at creation, but stored orders are
  exempt from `fee-policy`, so a bait offer with an inflated fee could be auto-accepted without the seller's click).
- Red: X4-red.txt (6 failing).
- Fix: `sdk/order/shape-check.ts` `FeePolicy`, `policyFeeDue`, `assertOfferFeesWithinPolicy` (fees above what the
  policy allows on the offered amount -> OrderShapeError; lower fees, e.g. legacy, are the seller's gain and pass);
  `sdk/order/fee-policy.ts` `feePolicyOf` / `readFeePolicy` (platform fee + the asset's collection creator fee by
  `creatorFeeRule`; misconfigured -> refused). `priceDifference(order, shown, policy?)`: refuses an over-policy offer;
  `checked.net` / `shown.net` per unit (offer: net to the seller; listing: the buyer's total outflow); an offer is
  better only if the gross rose AND net > the net the policy leaves of the shown price; without a policy every change
  needs acceptance; another currency symbol always needs acceptance (product default). `acceptOffers({ feePolicy? })`
  asserts every order against the policy, reading it from the API when the caller gives none (harness included).
  Modal: reads the policy (react-query), shows a destructive "Refused: this offer's fees are not the marketplace's"
  alert and blocks; the "went up" banner states what the seller receives after fees (and the shown net); the
  pending banner also states the net; passes `feePolicy` to the SDK.
- Tests: `sdk/order/x4-net-offer.test.ts`. Green: X4-green.txt.

## X20 — 4 KB per-query-value bound vs trait filters
- Real? Yes. Severity LOW (filter breaks, no safety issue). Measured (encoded `traits` value): 50 ASCII traits
  ("Background"/"Blue Sky N") ≈ 4.2 KB, 50 CJK ≈ 6.6 KB, one max-length entry (200+200 CJK) ≈ 3.7 KB; under 4 KB fit
  50 ASCII / 31 CJK / 17 long CJK.
- Decision (both halves): server `REQUEST_BOUNDS.queryValueChars` = the query bound (12 KB); client caps a selection
  at 50 traits (server MAX_TRAIT_ENTRIES) and 10 KB encoded (`TRAIT_FILTER_LIMITS`), the sidebar refuses the extra
  checkbox with a visible message (`traitSelectionProblem`).
- Red: X20-server-red.txt (3 failing), X20-red.txt (client, function missing). Green: X20-server-green.txt, client
  `trait-limits.test.ts`; e2e 30 samples "50 CJK traits (the cap)" and "N traits of 200 characters (the encoded cap)"
  2xx (the running API already had the 12 KB build — rebuilt by another worker — so no e2e red for X20).
- Handoffs H1 (gap2-linear-time.spec.ts line 207 asserts a 5 000-char value is refused — now red, 1 test) and H2
  (public-endpoints.md row).

## Product default: `page`/`limit` optional with documented defaults (page 1, limit 20)
- H3 was applied (DTOs use `@QueryLimit()`; coordinator log: forwarded to WG). Also mine (flagged: the shared
  pagination helper, not named in my brief): `common/utils/pagination.ts` — the list interceptors parse the RAW query
  (they run before the pipe) so an absent page/limit reached `pagination()` as NaN and the answer said
  `page: null, limitPerPage: null`; NaN now means PAGINATION_DEFAULTS (test in pagination-defaults.spec.ts).
- Mine: `common/validators/query-fields.ts` `PAGINATION_DEFAULTS`, `QueryPage()` + `@Expose()` (an absent key runs
  the transform), new `QueryLimit(max)`; client `sdk/api/endpoints/utils.ts` `PAGINATION_DEFAULTS`, `PaginatedParams`
  page/limit optional; e2e 30 samples without page/limit with a `check` of the answer's pagination (new optional
  `Sample.check`, sendSample runs it).
- Guard: `common/validators/pagination-defaults.spec.ts` (every paginated request DTO from the controllers).
- Red: PAGINATION-red.txt (13 DTOs), PAGINATION-e2e-red.txt ("limit must be an integer number"; page already
  defaulted after QueryPage's Expose). **Needs handoff H3** (13 `limit` blocks in 6 DTO files -> `@QueryLimit()`; exact
  script in notes/WD-files/apply-query-limit.py). Checked green with H3 applied for one run then restored
  (PAGINATION-green-with-H3.txt: tsc clean; pagination-defaults/request-price-fields/dto-wrong-types 38/38). Until
  H3: pagination-defaults.spec red (13), e2e 30 two samples red.
- Measured on the way: the DTOs' `@Transform(parseInt)` runs BEFORE `@Transform(queryLimit)`, so `limit=1.5` is
  accepted as 1 today (WG's X23 README text says 400); `QueryLimit` (single transform) refuses it.

## WG handoff H7 (X23 client) — invalid typed ERC-1155 quantity became 1
- Real? Yes. Red: X23-client-red.txt; green X23-client-green.txt.
- Fix: `features/purchase/quantity.ts` `parseUnits` (digits, no sign/fraction/exponent/leading zero, ≥ 1; exact
  BigInt, no float) and `clampPurchaseQuantity` -> null for invalid typed input (nothing typed stays 1; a valid number
  is still kept to what is available); `transferAmounts` -> null likewise. Purchase modal: "Enter a whole number of
  units, 1 to N for #id." + Continue disabled; transfer modal: per-item message + Transfer/Burn disabled; on blur an
  invalid text stays (with its message) instead of being replaced.
- Tests: `features/purchase/x23-invalid-quantity.test.ts`.

## WG handoff H8 (route-matrix fixture)
- `e2e/fixtures/route-matrix.json` regenerated on the final tree (H3 and WG's DTO changes in):
  `UPDATE_ROUTE_MATRIX=1 pnpm --filter @lootex-core/server test -- route-matrix.spec`, then route-matrix.spec 4/4 and
  e2e 27 green.

## Existing tests EDITED (and why)
- `sdk/order/trade-intent-shown.test.ts`: the `toEqual` of a priceDifference result gains `net` fields (X4); the
  better-offer case now passes a fee policy (without one every change needs acceptance — X4) and asserts that too.
- `sdk/order/trade-intent.test.ts` (T14): `acceptOffers` gets `feePolicy` (the SDK would otherwise read it from the
  mocked API, which has no fee endpoint).
- `features/purchase/quantity.test.ts`, `features/transfer/transfer-amounts.test.ts`: '0', '-2', '', 'abc', '2.9',
  'x', '2.7' now null instead of 1 / truncated (H7 / X23).
- `api-contract/client-requests.ts`: updateCollection sample sends `slug: fx.slug` (the GET answer of a recording
  fetch has none; X3 refuses an undefined slug) and expects 403 (decision 60, WG's server change) instead of 400.

## New files
client: `sdk/api/path.ts`, `sdk/api/path.test.ts`, `sdk/order/fee-policy.ts`, `sdk/order/x4-net-offer.test.ts`,
`utils/route-param.ts`, `utils/route-param.test.ts`, `features/collection-browser/page-owned-filters.test.ts`,
`features/collection-browser/trait-limits.test.ts`, `features/accept-offer/offer-asset.test.ts`,
`features/purchase/x23-invalid-quantity.test.ts`. server: `common/validators/request-bounds-x20.spec.ts`,
`common/validators/pagination-defaults.spec.ts`. e2e: `e2e/browser/review6-url-state.spec.ts`.
No dependencies, migrations or env vars.

## Product-owner questions (new)
- none new. (Applied defaults: page/limit optional — page 1, limit 20; another currency symbol always needs acceptance.)

## Found, not mine (for the coordinator)
- Full browser run: `collection-controls` step 4 (status Buy Now) red, twice, 10/11 flows passed. Cause measured: on
  stack B `asset_extra.best_listing_order_id` of token #7 of the main collection pointed to a `seaport_order` row that
  no longer existed (1 such dangling row in the DB), so `explore/assets?orderStatus=listing` returned #7 with
  `order.listing = null` and the card said "Not for sale" (red/WD-cc-4-status-buy-now-FAILED.png). Server / DB area
  (whatever deleted that order row without clearing the pointer — an e2e scenario or a server change of this round);
  my client changes do not touch this (the query sent is the same; X5 only moved page-owned keys last).

## Checks I ran after my last change
- client `pnpm --filter @lootex-core/client lint`: clean (322 files). `check-types`: clean. `test`: 56 files, 756/756.
- server: `npx tsc --noEmit -p apps/server`: clean; eslint on query-fields.ts, request-bounds.ts, pagination.ts and my
  two specs: clean; `pnpm --filter @lootex-core/server test -- request-bounds-x20 pagination-defaults query-fields
  request-price-fields dto-wrong-types`: 51/51 (before the pagination.ts change) then pagination-defaults 28/28 after;
  `route-matrix.spec` 4/4 after regenerating the fixture.
- stack B, after `e2e/run.sh rebuild` (under lock): `e2e/run.sh test tests/30-client-contract.test.ts
  tests/11-frontend.test.ts tests/27-route-matrix.test.ts`: 3 files, 183/183 (red/WD-e2e-30-11-27.txt).
- stack B `e2e/run.sh browser` (full, under lock): 10 passed, 1 failed — collection-controls step 4, not mine (above);
  red/WD-browser-full.txt. My new flow review6-url-state passed in it.
- Not run: `pnpm verify` / scripts/verify.sh (coordinator), the full server unit suite, db-tests.
- Stack B: torn down (`e2e/run.sh down`) — WB, WF and WG are STATUS: DONE.

STATUS: DONE
