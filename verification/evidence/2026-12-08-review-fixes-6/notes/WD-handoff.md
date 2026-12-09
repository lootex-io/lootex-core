# WD handoff requests (review-fixes-6)

## H1 (X20) — `apps/server/src/common/validators/gap2-linear-time.spec.ts` line 207 (not mine)
`REQUEST_BOUNDS.queryValueChars` is now the query bound (12 KB, X20 decision; request-bounds.ts is mine).
The old assertion that a 5 000-character value is refused is now wrong (a value that long is legitimate;
one over 12 KB makes the query over 12 KB, refused as `query length`). Replace line 207:

```ts
    expect(queryOverBounds(`k=${'v'.repeat(5000)}`)).toBe('query value');
```
with
```ts
    // review 6, X20: one value may be as long as the whole query (12 KB)
    expect(queryOverBounds(`k=${'v'.repeat(5000)}`)).toBeUndefined();
    // over it the query itself is over its bound (refused as `query length`)
    expect(queryOverBounds(`k=${'v'.repeat(12 * 1024)}`)).toBeDefined();
```
Until applied, that one test of
gap2-linear-time.spec.ts is red; `request-bounds-x20.spec.ts` (mine) covers the new bound.

## H2 (X20) — `verification/public-endpoints.md` "Request size bounds" table (not mine)
Row `| one query value (raw) | 4 KB | 400 | a JSON trait filter |` →
`| one query value (raw) | 12 KB (= the query bound; was 4 KB) | 400 | a JSON trait filter: 50 CJK traits are ~6.6 KB encoded (review 6, X20); the client caps a selection at 50 traits / 10 KB encoded with a message |`

## H3 (product default: `page`/`limit` optional with documented defaults) — the paginated request DTOs (not mine)
Mine (done): `common/validators/query-fields.ts` — `PAGINATION_DEFAULTS = { page: 1, limit: 20 }`,
`QueryPage()` now has `@Expose()` (an absent page runs the transform -> 1), new `QueryLimit(max = RESTRICTED_LIMIT)`
(`@Expose()`, absent -> 20, else `queryLimitUpTo(max)` (WG's X23 rule: not a positive integer -> NaN -> 400), `@IsInt() @Min(1)`).
Guard (mine): `common/validators/pagination-defaults.spec.ts` — every paginated request DTO found from the
controllers: without page/limit it validates and carries page 1 / limit 20, same as `page=1&limit=20`; invalid
values still 400. **It is red (13 DTOs) until this is applied.**

Needed in `apps/server/src/api/v3/{account,asset,collection,contract,explore,order}/*.dto.ts` (13 blocks): replace
each `limit` block `@ApiProperty({ default: N … }) @Transform(parseInt…) @Transform(queryLimit | queryLimitUpTo(X)) @IsInt() limit: number;`
with `@ApiProperty({ required: false, default: 20[, maximum: X] }) @QueryLimit([X]) limit: number;` (optionality of
the property kept; the documented defaults 10 / 50 in some DTOs were never applied and are now 20 everywhere).
Exact, idempotent script (checked: applied for one run, then the DTO files restored):
`python3 verification/evidence/2026-12-08-review-fixes-6-work/notes/WD-files/apply-query-limit.py` from the repo root
(prints 3,2,3,1,1,3 = 13 blocks). After it: remove now-unused imports (`queryLimit`, `queryLimitUpTo`, maybe
`Transform`/`IsInt`) if eslint complains; `npx tsc --noEmit -p apps/server` was clean; `pagination-defaults`,
`request-price-fields`, `dto-wrong-types` green (red/PAGINATION-green-with-H3.txt). Then regenerate the route
matrix (`UPDATE_ROUTE_MATRIX=1 pnpm --filter @lootex-core/server test -- route-matrix`; the fixture is mine, but it
must be regenerated on the tree that has H3) and `e2e/run.sh rebuild` before e2e 30 (its
"page/limit omitted" sample is red until then).

## H4 README.md / README.CHINESE.md and decisions.md text (coordinator-owned)

README (EN), section "API" (behaviour changes):

> **Pagination defaults.** `page` and `limit` are optional on every list endpoint: without them the server answers
> page 1 with 20 items (`limit` is clamped to the route's maximum). A `page` / `limit` that is not a positive integer
> is a 400. The client SDK's `PAGINATION_DEFAULTS` says the same.
>
> **Query size.** One query value may be as long as the whole query string (12 KB; it was 4 KB, which refused a
> legitimate trait filter of ~31 CJK traits). The collection sidebar accepts at most 50 trait filters (10 KB encoded)
> and says so when you tick one more.

README (EN), section "Frontend / client SDK":

> **API paths.** Every API path is built by `apiPath(...)` from fixed words and `segment.<kind>(value)`
> (`apps/client/src/sdk/api/path.ts`): each value (collection slug, chain short name, address, token id, chain id,
> transaction hash) is checked against its pattern and encoded as exactly one path segment, so a URL a visitor types
> can never make the server-side renderer request another API route. `src/architecture.test.ts` (rule h) refuses any
> other way of writing a path in `sdk/api/endpoints/**`. An invalid route value is a 404.
>
> **URL state.** `?search=` holds only the visitor's own filters. What the page owns — the collection of a
> collection page, the chain, the wallet of an account page — is applied last and cannot be set from the URL.
>
> **Accepting an offer.** The accept-offer modal hands over the item you clicked, never the order book's own
> description of the order (an item offer opened without its item is refused). An offer counts as "better than
> shown" (no extra click) only when it nets you more after fees; the banner states that net. An offer whose fees
> exceed the marketplace + creator fee policy is refused, in the modal and by the SDK. A different currency symbol
> always needs an explicit "Accept new price". A typed ERC-1155 quantity that is not a whole number of at least one is
> refused with a message (it used to become 1).

README (中文)，「API」一節：

> **分頁預設值。** 所有列表端點的 `page` 與 `limit` 皆可省略：省略時伺服器回第 1 頁、每頁 20 筆（`limit` 會被限制在該路由的上限內）。
> 不是正整數的 `page`／`limit` 回 400。用戶端 SDK 的 `PAGINATION_DEFAULTS` 與此一致。
>
> **查詢長度。** 單一查詢參數值最長可與整個查詢字串相同（12 KB；原為 4 KB，會擋下約 31 個中日韓文字的特徵篩選）。
> collection 側欄最多接受 50 個特徵篩選（編碼後 10 KB），超過時會顯示訊息。

README (中文)，「前端／用戶端 SDK」一節：

> **API 路徑。** 所有 API 路徑都由 `apiPath(...)` 以固定字詞與 `segment.<種類>(值)` 組成（`apps/client/src/sdk/api/path.ts`）：
> 每個值（collection slug、鏈簡稱、地址、token id、chain id、交易雜湊）先依其格式檢查，再編碼成恰好一個路徑片段，
> 因此訪客輸入的網址無法讓伺服器端渲染去請求其他 API 路由。`src/architecture.test.ts`（規則 h）禁止在
> `sdk/api/endpoints/**` 以其他方式組路徑。不合法的路由值回 404。
>
> **網址狀態。** `?search=` 只保存訪客自己的篩選條件。頁面本身擁有的條件（collection 頁的 collection、鏈、帳號頁的錢包）
> 最後套用，無法由網址改變。
>
> **接受出價。** 接受出價視窗交出的是你點選的那個物品，絕不採用訂單簿對該訂單的自我描述（未帶物品而開啟的單品出價會被拒絕）。
> 只有在扣除費用後你實際拿到的更多時，出價才算「比顯示的更好」而不需再次確認；提示會寫出扣費後的淨額。
> 費用超過市集＋創作者版稅政策的出價會被拒絕（視窗與 SDK 皆然）。幣別符號不同時一律需要明確按下「Accept new price」。
> 輸入的 ERC-1155 數量若不是至少為 1 的整數，會顯示訊息並拒絕（過去會被當成 1）。

decisions.md, "Review 6 defaults" (the two I applied, for the coordinator's rows):
- `page`/`limit` optional: server defaults page 1, limit 20 (clamped to the route maximum); DTO `@ApiProperty`
  defaults (10/50 in some DTOs, never applied) become 20 with H3. Guard: pagination-defaults.spec.ts; e2e 30.
- Different currency symbol always requires explicit acceptance: `priceDifference` returns needsAcceptance=true for
  any symbol mismatch (x4-net-offer.test.ts "another currency symbol always needs acceptance").
- New (X4, an implementation choice, not a product question): "better" for an offer = gross higher AND net to the
  seller higher than the net the current fee policy leaves of the shown price; without a readable policy every change
  needs acceptance. Offers with fees above the policy are refused client-side; fees below it (legacy) are accepted.

statechart / invariants: no order or asset state changed. Invariants touched: none (client-side checks only;
the server's fee-policy rule is unchanged).

## H5 (info) — I edited `apps/server/src/common/utils/pagination.ts` (shared pagination helper, not named in my brief)
The list interceptors parse the raw query (before the pipe): an absent page/limit reached `pagination()` as NaN and
the answer said `page: null, limitPerPage: null`. NaN now means PAGINATION_DEFAULTS (2 lines + doc; tested in
pagination-defaults.spec.ts; e2e 30 green after rebuild). Revert/forward if that file had another owner.

## H6 (info, not mine) — dangling `asset_extra.best_listing_order_id` on stack B
Full browser run: collection-controls step 4 (Buy Now) red twice: token #7's best_listing_order_id pointed to a
deleted seaport_order row (1 such row), so explore `orderStatus=listing` returned a "Not for sale" card. Whoever
deletes order rows (an e2e scenario or a server change this round) must clear/recompute the pointer.
