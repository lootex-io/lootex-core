# W6 handoff requests (U12 / B2)

Context: main.ts now uses `RequestValidationPipe` (`whitelist` + `forbidNonWhitelisted`) and the
query parser `common/validators/query-string.ts` (strings and lists only, never an object:
`a[b]=1` stays the literal key `a[b]`, which a DTO route answers with 400). Senders below were
found by an audit of the client, the harness and the e2e tests against `e2e/fixtures/route-matrix.json`.

## H1 (coordinator, after every server edit is in): regenerate the route matrix, rebuild, run 27 and 21

`apps/server/src/route-matrix.spec.ts` fails when `e2e/fixtures/route-matrix.json` is stale; any
DTO / controller change by any worker makes it stale. After the last server edit:

    UPDATE_ROUTE_MATRIX=1 pnpm --filter @lootex-core/server test -- route-matrix
    e2e/run.sh rebuild
    e2e/run.sh test tests/21-hostile-input.test.ts tests/27-route-matrix.test.ts

(`ROUTE_MATRIX_REPORT=/tmp/x.jsonl` before the last command writes every finding of 27 as JSON
lines; vitest folds failures with the same message.) GREEN of 27 has NOT been run by W6.

## H2 (to W5, client): creator-fee dialog sends the whole GET answer back

`apps/client/src/features/collection-browser/creator-fee-dialog.tsx` ~line 65 spreads
`...getCollection()` into the `PUT collections/:slug` body (id, slug, chainId, floorPrice,
bestListing, … 26 keys `CollectionUpdateDTO` does not declare). Change: send only the DTO's
fields (`bannerImageUrl, logoImageUrl, featuredImageUrl, featuredVideoUrl, name, description,
externalLinks (iconName, name, placeholder, url), isSensitive, creatorFee, isCreatorFee,
creatorFeeAddress`). Until then the server marks `CollectionUpdateDTO` with
`@AllowUnknownFields(...)` (unknown fields dropped, not refused). When the client is fixed,
remove that decorator (`api/v3/collection/collection.dto.ts`) and `'CollectionUpdateDTO'` from
`KNOWN_EXCEPTIONS` in `common/validators/request-validation.pipe.spec.ts` (W6 files; the
coordinator may apply). Test: a client unit test that the PUT body has only those keys.

Also (W5): `features/collection-browser/search.tsx` ~205 `JSON.parse`s the `?search=` URL
parameter straight into the state that `nfts.tsx:75` spreads into the `GET explore/assets`
query; an old / hand-edited link with any other key now gets a 400 (empty grid). Pick the known
keys only.

## H3 (to W1 / coordinator, e2e tests not owned by W6)

1. `e2e/tests/07-creator-fee.test.ts` ~65 (`setCreatorFee`), ~100, ~166 and
   `e2e/browser/flows.spec.ts` ~162 spread the GET answer into `PUT collections/:slug` (as the
   client). They keep passing only because of the H2 exception; send the DTO fields only, and
   change the 07 case "update route accepts what the read route returns" accordingly.
2. `e2e/tests/09-api-abuse.test.ts` ~131-141 re-posts `order.seaportOrder.parameters` with
   `offer[].availableAmount` / `consideration[].availableAmount` (added by `signedItems()`).
   The re-post is now refused for the unknown key before the check the test is about (a
   cancelled order can not come back). Strip `availableAmount` from the items before posting.
3. `e2e/tests/23-error-disclosure.test.ts` ~249 (`explore/assets/simple?collectionSlug=`),
   ~251 (`collections/order/floor-price?collectionSlug=`), ~253 (`accounts/list/by-asset?assetId=`)
   send keys those DTOs do not declare (`collectionSlugs`; `contractAddress`+`chainId`;
   `chainId`+`contractAddress`+`tokenId`). Still `< 600`, but the handler is no longer reached.
4. The response guard (W1, `e2e/helpers/response-guard.ts`) flags `assetImageUrl` /
   `assetTokenUri` URLs in GET assets answers as "outside a test" violations during 27; if that
   is intended, 27 fails for it after the rebuild too.

## H4 (to W2): the order query specs parse with Express's default parser

`api/v3/order/order-sort.spec.ts:12`, `order.query-dto.spec.ts:16`, `order-sort.dbtest.ts:51`
take `express().get('query parser fn')` ("as the HTTP layer"). The HTTP layer now uses
`parseQueryString` from `@/common/validators/query-string` (main.ts via
`common/validators/http-input.ts`). Change those three lines to
`const parseQuery = parseQueryString;` (and the global pipe: `new RequestValidationPipe()` from
`@/common/validators/request-validation.pipe` instead of `new ValidationPipe({ transform: true })`).
They pass today; the change keeps them honest.

Also `common/validators/query-bool.pipe.ts` (W2, new): its rule is true/false only, while the
DTO helper `BooleanField()` / `parseBoolean()` in `common/validators/safe-transforms.ts`
(W6, used by every DTO boolean, including order.dto.ts `QueryBool()`) accepts true/false/1/0 as
the brief asks. One rule: make `QueryBoolPipe.transform` return
`parseBoolean()({ value, key: 'query parameter' })` (absent / '' -> undefined, else 400).

## H5 (coordinator, docs): verification/invariants.md S21 and verification/sql-inventory.md

Add to S21's TEST column: `dto-wrong-types.spec.ts`, `route-matrix.spec.ts`,
`common/validators/{query-string,request-validation.pipe,http-input.http}.spec.ts`, e2e
`27-route-matrix` (every field of every public route from the generated matrix; undeclared query
key = 400). Add to S21's text: "a query value is a string or a list, never an object; a field a
DTO does not declare is a 400 (exceptions: `@AllowUnknownFields`, listed in
request-validation.pipe.spec.ts)".
