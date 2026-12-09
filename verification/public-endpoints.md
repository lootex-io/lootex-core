# HTTP routes of the server, and what a stranger can do with them

Every route of `apps/server` is listed here, and this table is the allow-list
for routes that change something without a login. The test
`apps/server/src/public-endpoints.spec.ts` reads the routes from the
controllers' Nest metadata and **parses this table**. It fails when

* a route exists in the code and not here, or the other way round;
* the "Guarded?" column disagrees with the code (`yes` = `AuthJwtGuard`, or
  `OperatorTokenGuard` for the operator views; `AuthJwtGuardOptional` only
  reads the session, it is `no`);
* a route that writes (every non-GET, and every GET marked `@Refreshes`) has
  no guard and its row does not say `public write` (or, for a GET, `refresh`)
  in the "Class" column with a bound in the last column;
* a GET handler is not marked `@ReadOnly()` or `@Refreshes('…')`, a
  `@ReadOnly()` GET can reach a write-capable call, or any GET can reach a
  session write or a destructive call (see "GET handlers" below).

So a new unguarded write route fails `pnpm --filter @lootex-core/server test`
until somebody writes down what a stranger can change with it and what limits
the work. Removed: `GET contracts/clean-repeat` (deleted duplicate contracts
and their assets for any visitor, R20) and `POST collections` (created a
collection row for any address, R10) and `GET explore/assets_old` (unused by
the client, unbounded reads; review round 3 B4).

Classes: `read` (no writes), `refresh` (a GET that recomputes derived state,
see below), `session` (only the caller's own session or records), `owner
write` (guarded, checked against the chain), `public write` (anybody; bounded
as stated), `operator` (read-only operator views, behind OPERATOR_TOKEN).

## GET handlers (second review S5)

No GET acts on anybody's behalf: a page on another site can make the browser
send a GET with the visitor's cookie (`<img src=…>`, a link, a redirect) and
without Origin or Referer, so `GET auth/web3/sign-out` logged visitors out and
`GET assets/syncCollection?cancel=true` cancelled an owner's sync. Those, `GET
assets/fetch` and `GET auth/challenge/get` (it stores a challenge) are POST
now, and a cookie-carrying POST / PUT / DELETE needs an allowed Origin, an
allowed Referer, or `Sec-Fetch-Site: same-origin|same-site`
(`common/guards/origin.guard.ts`).

"Writes" is defined mechanically, in two parts:

1. **A declaration on every GET handler**: `@ReadOnly()` or
   `@Refreshes('what')` (`common/decorators/http-safety.decorator.ts`). A
   refresh recomputes derived state from the chain or the database (a cache
   entry, a best-offer pointer, an order's status read from Seaport, an asset
   imported from an importable contract): repeating it changes nothing more,
   it acts on nobody's behalf, and a forged request makes the server do only
   what it would do for any visitor. RFC 9110 calls such side effects of a
   safe method acceptable; anything else is not a GET.
2. **A static check of what the handler can reach**
   (`apps/server/src/test-support/handler-writes.ts`, rebuilt in the third
   review, T3): it resolves every call with the TypeScript type checker —
   methods of `this`, of dependencies, of local variables and base classes,
   free functions (`inBackground(...)`), functions passed by reference,
   method decorators (`@Cacheable`, `@CacheOrQueue`) and `@UseInterceptors`
   — with no depth limit, and keeps going below a write. It lists every write
   that ends in a library: Sequelize model writes (`create`, `update`,
   `destroy`, `upsert`, `bulkCreate`, `save`, `findOrCreate`, ...) with the
   table, `sequelize.query` whose SQL text writes (the text is followed
   through constants and local SQL builders), Redis / cache writes, bull queue
   adds and cookie writes. A call it can not resolve counts as a write when
   its name is write-like. `CacheService.setCache` is cache population, the
   one write every GET may do. A `@ReadOnly()` GET must reach no write; every
   table a `@Refreshes` GET can write must be in its declaration; no GET may
   reach a cookie write or a destructive call (`cancel*`, `delete*`,
   `disable*`, `destroy`, `delCache`, `syncCollection`, ...) except the three
   reviewed re-derivations listed in `public-endpoints.spec.ts`
   (`REFRESH_DELETES`).
3. **A runtime guard** (`apps/server/src/common/read-only/`, `READ_ONLY_GUARD`
   = `throw` | `log` | `off`; `throw` by default under NODE_ENV test /
   development and in the e2e stack, `off` in production). A global
   interceptor runs each GET handler — and every piece of work it starts,
   `inBackground(...)` included (AsyncLocalStorage) — under its declaration:
   `@ReadOnly()` may write nothing; `@Refreshes('why', refreshScope(...))`
   (`common/read-only/refresh-scopes.ts`) may write the listed tables (at
   most `maxRows` rows per request) and Redis keys. Every SQL statement
   (a Sequelize `beforeQuery` hook sees the final text; model hooks name the
   model) and every Redis command (ioredis' `sendCommand`, used by the cache,
   bull and any other client) is checked; cache population
   (`CacheService.setCache` of its own key, with a TTL) is the only default
   allowance. A refused write fails the statement / command, and the request
   answers 500 even when the handler swallowed the error.

Why all three: the declaration alone is a claim a reviewer has to believe;
the static check names what code can reach but not what a given request
does (SQL passed in as a parameter, Redis key names, row counts); the runtime
guard sees exactly what a request does but only for requests that run (the
e2e suite). Not covered: bull job consumers and crons (no request), and a
connection's socket callbacks if a Redis client is first connected during a
request (the server connects its queues at boot to avoid that).

The last column, "Worst-case work per request" (third review B4), states
for each public route what one request can cost at most — chain RPC calls,
database writes, fan-out, external fetches, background work — and says
**unbounded** where nothing caps it; `public-endpoints.spec.ts` fails when a
public route's cell is empty. The routes found unbounded in review round 3
were capped in the same round (`verification/evidence/2026-12-08-review-fixes-3/`);
no public route's cell says "unbounded" any more.

| Method | Path | Guarded? | Class | What a stranger can change | Bound on work | Worst-case work per request |
|---|---|---|---|---|---|---|
| GET | `/` | no | read | nothing | constant | a constant from configuration; no I/O |
| GET | `api/v3` | no | read | nothing | constant | a constant from configuration; no I/O |
| GET | `health` | no | read | nothing | DB + Redis ping | 1 DB ping + 1 Redis ping (terminus); no RPC, no writes |
| POST | `api/v3/auth/challenge/get` | no | public write | stores a new one-time SIWE login challenge in Redis, keyed by its own random nonce (it can not replace anybody's pending challenge) | one Redis key per call (single-use, expires after 180 s); global throttler | 1 Redis SET (TTL 180 s); no DB, no RPC; state store full or down: 503 + Retry-After, no challenge handed out (review 7, Y1) Review 8 Z12: a global cap of `MAX_LIVE_CHALLENGES` = 50,000 live challenges (implementer's choice, ~40 MB of the 256 MB state store): past it 503 + `Retry-After`, nothing stored. |
| POST | `api/v3/auth/web3/sign-in` | no | public write | creates an account + wallet for an address that signed a valid challenge; sets the session cookie | needs a signature of the address; challenge single-use (Redis GET+DEL) | 1 Redis GET; a wrong signature costs an ecrecover + at most 2 ERC-1271 eth_calls and does not consume the challenge (repeatable for its 180 s, strict throttle); success: GETDEL + at most 2 inserts (account, wallet); state store down: 503 + Retry-After, never "unknown challenge" (review 7, Y1) Review 8 A2: an RPC failure during the ERC-1271 check is 503 + Retry-After, not "invalid signature". |
| POST | `api/v3/auth/web3/sign-out` | yes | session | clears the caller's cookie (a POST since S5: a GET let any page log visitors out) | constant | n/a (guarded): constant |
| GET | `api/v3/auth/accounts/me` | yes | session | nothing | one query | n/a (guarded): one query |
| GET | `api/v3/accounts` | no | read | nothing | `limit` clamped to 30 (R16) | at most 2 reads (wallet, account with wallets); no RPC |
| GET | `api/v3/accounts/:username` | no | read | nothing | one account | 1 read (account with wallets) |
| GET | `api/v3/accounts/list/by-asset` | no | read | nothing | `limit` clamped to 30 | 1 asset read + a holders page of 30 + a COUNT over that asset's holders; deep pages: offset up to 299,970 (page ≤ 10000) |
| GET | `api/v3/accounts/profile` | yes | session | nothing | one account | n/a (guarded): one account |
| PUT | `api/v3/accounts/profile` | yes | session | the caller's own profile | one row | n/a (guarded): one row |
| GET | `api/v3/wallets/current` | no | read | nothing | the caller's session | the session lookup (1–2 reads) |
| GET | `api/v3/wallets/:username` | no | read | nothing | one account's wallets | 1 account read + 1 wallets read |
| GET | `api/v3/assets` | no | read | nothing (T3: the collection row of a listed asset is read, no longer created or refreshed from chain) | `limit` clamped to 30 | `ownerAddress`: at most HOLDINGS_FILTER_MAX = 5000 holding ids; a trait filter (≤ 50 entries) at most TRAIT_ASSET_IDS_MAX = 5000 ids per trait group; then one page of ≤ 30; no RPC, no writes |
| GET | `api/v3/assets/:id` | no | read | nothing (T3: as GET assets) | one asset | 1 asset (cached 60 s) with ≤ 10 holders, its collection row and order info; no RPC, no writes |
| GET | `api/v3/assets/count` | no | read | nothing | one count | 1 COUNT over one user's holdings |
| GET | `api/v3/assets/username/:username` | no | read | nothing (T3: as GET assets) | `limit` clamped to 30 | at most HOLDINGS_FILTER_MAX = 5000 holding ids (non-zero balance) of the user's wallets, then one page of ≤ 30; no RPC, no writes |
| GET | `api/v3/assets/user/holding` | no | read | nothing | one asset | at most 1 wallets read + 1 holding read |
| GET | `api/v3/assets/:chainShortName/:contractAddress/:tokenId` | no | public write | imports a missing asset of an importable contract (decision 16) and re-checks its open orders against Seaport | `isImportableNftContract`; order re-check throttled per order (`revalidateThrottled`); answer cached by CacheOrQueue | cache hit: ≤ 1 Asset-Api bull job per key per 3 s; existing asset: ≤ 10 throttled order revalidations (≈ 4 eth_calls each, ≈ 40) + a background owner count (Moralis, cached 10 min); missing asset: 1 import (≈ 2 multicalls, ≤ 6 metadata fetches, asset / extra / holder / trait rows) and then a revalidation of at most REVALIDATE_LISTINGS_MAX = 50 open listings of that asset (`revalidateListingsOfAsset`); unknown token ids are not cached, so each request repeats the RPC; runtime guard bound: `refreshScope(1, ASSET_IMPORT, (10 + REVALIDATE_LISTINGS_MAX) x ORDER_REVALIDATION, BEST_COLLECTION_OFFER, queue)` = 1132 rows (review 4, W8 H2: the declaration had 10 re-checks, below the import's 50) ; per imported token at most METADATA_LIMITS (U6, review 4): 200 asset_traits rows, trait / name text cut to 256 chars, description to 10,000, URLs over 2 KiB (data: URIs over 256 KiB) dropped; a failed import here never counts towards the 24 h collection suspension (U5: only the NFT poller's failures do) |
| POST | `api/v3/assets/:chainShortName/:contractAddress/sync` | no | public write | starts a background import of a contract's NFTs | 403 unless `isImportableNftContract`; one run per contract (Redis SET NX); without a whitelist one contract import at a time deployment-wide (429 otherwise); at most 20000 NFTs (R21) | background, outlives the response: up to 20000 NFTs; without an NFT API 400 pages x (tokenByIndex multicall + batch multicall + ≤ 50 metadata fetches), then per NFT an owner RPC, asset / extra / holder / trait writes and a revalidation of its open listings (uncapped per NFT); bounded by NFT_LIMIT and the one-run locks only ; per imported token at most METADATA_LIMITS (U6, review 4): 200 asset_traits rows, trait / name text cut to 256 chars, description to 10,000, URLs over 2 KiB (data: URIs over 256 KiB) dropped; a failed import here never counts towards the 24 h collection suspension (U5: only the NFT poller's failures do) |
| POST | `api/v3/assets/:chainShortName/:contractAddress/:tokenId/sync` | no | public write | re-reads one token's metadata / owners from chain | 403 unless `isImportableNftContract`; one refresh per token per 30 s (429) (R21) | 1 import: contract-info multicall (cached 5 min), tokenURI + ownerOf multicall, ≤ 6 metadata fetches (2 gateways x 3 tries), owner RPC, a few rows; then a revalidation of **every** open listing of the token (uncapped) + 1 Moralis call or a COUNT ; per imported token at most METADATA_LIMITS (U6, review 4): 200 asset_traits rows, trait / name text cut to 256 chars, description to 10,000, URLs over 2 KiB (data: URIs over 256 KiB) dropped; a failed import here never counts towards the 24 h collection suspension (U5: only the NFT poller's failures do) |
| PUT | `api/v3/assets/fetch` | no | public write | refreshes from chain which tokens a given wallet holds (asset_as_eth_account) | background; one refresh per wallet per QUEUE_OWNER_ASSETS_EXPIRED (300 s, Redis SET NX); at most 4 running per process (429); each reads at most 50 contracts x 500 tokens (G15) | background after the response; at most OWNER_SYNC_NFT_MAX = 500 NFTs per refresh on both paths (RPC: 50 contracts x tokenOfOwnerByIndex, then ≤ 500 imports; NFT API: ≤ 500 NFTs x an import each — multicall, ≤ 6 metadata fetches, writes — concurrency 2); at most 4 refreshes at once in the whole deployment (Redis slots `owner-assets-sync:slot:0..3`) ; per imported token at most METADATA_LIMITS (U6, review 4): 200 asset_traits rows, trait / name text cut to 256 chars, description to 10,000, URLs over 2 KiB (data: URIs over 256 KiB) dropped; a failed import here never counts towards the 24 h collection suspension (U5: only the NFT poller's failures do) |
| POST | `api/v3/assets/fetch` | yes | session | refreshes the caller's own wallets' holdings | same lock and cap as PUT assets/fetch; strict throttle | n/a (guarded): as PUT assets/fetch for the caller's wallets |
| POST | `api/v3/assets/syncCollection` | yes | owner write | re-syncs (or cancels the re-sync of) the metadata of a collection whose contract `owner()` on the configured chain is one of the caller's wallets (S14; never the stored owner_address) | CollectionDao.isAccountContractOwner; one run per collection (cache key); strict throttle | n/a (guarded) |
| PUT | `api/v3/assets/user/holding` | no | public write | re-reads one existing asset's balance for one address / one user's wallets | existing asset only; cached 30 s per query | ERC-721: 1 owner multicall + 1–2 holder rows; ERC-1155: 1 balance RPC per wallet of the user (+ a background row write each); the 30 s cache is per exact query |
| GET | `api/v3/collections` | no | refresh | cached collection totals | `limit` clamped to 30 | ≤ 30 collections x background totals (Moralis stats cached 3 s, COUNT DISTINCT under a 10 min lock, SUM cached 20 min; contract row writes, guard bound 60 rows); with `holderUsername`: one grouped query over the user's holdings, at most HELD_CONTRACTS_MAX = 1000 distinct contracts, then one page |
| GET | `api/v3/collections/me` | yes | session | nothing | the caller's collections | n/a (guarded) |
| GET | `api/v3/collections/in-management` | yes | session | nothing | the caller's collections | n/a (guarded) |
| GET | `api/v3/collections/personal` | no | refresh | cached collection totals and best orders | `limit` clamped to 30 | ≤ 30 collections in parallel: random assets (cached 10 min), background totals (contract rows, guard bound 60), 2 best-order caches (60 s; a miss runs a scan), 1 uncached COUNT of fillable listings; no RPC |
| GET | `api/v3/collections/by-collection-slugs` | no | refresh | cached best orders | at most 100 slugs | ≤ 100 slugs in one Promise.all: a floor cache read each (60 s; a miss runs the floor scan) + a symbol read; no RPC, no writes (static check) |
| GET | `api/v3/collections/order/floor-price` | no | read | nothing | one query; `contractAddress` and `chainId` required and shape-checked | 1 uncached floor query (`core/dao/floor-price.ts`: native + wrapped currency listings, decision 2026-12-08 (2)); DB only |
| GET | `api/v3/collections/trading-board` | no | public write | on a cache miss, the cached best collection offer of the listed collections (`collections.best_collection_offer_order_id`) | `timeRange` must be one of the TimeRange values (G1); `limit` clamped to 30; answer cached 3 s; per-collection offer cache | cache miss: ≤ 30 collections (concurrency 10) x getBestCollectionOffer (cache 15 s; a miss: ≤ 3 scans + ≤ 3 throttled revalidations ≈ 12 eth_calls) ≈ 360 eth_calls, plus background totals; `isAllCollection` adds a COUNT over all collections; guard bound 1020 rows |
| GET | `api/v3/collections/:slug` | no | public write | recomputes the collection's cached best collection offer (`collections.best_collection_offer_order_id`); never creates a collection row (R10) | forced rebuild at most once per slug per 30 s (R21); unexpired offers only (G16) | CacheOrQueue (1 day; a hit adds ≤ 1 Collection-Api job per 3 s); compute: ≈ 13 reads + getBestCollectionOffer (≈ 12 eth_calls) + a background forced rebuild at most once per slug per 30 s (≈ 12 eth_calls, 1 collection UPDATE) + background totals; guard bound 34 rows |
| GET | `api/v3/collections/:slug/simple` | no | read | nothing | cached 3 s | 1 read, cached 3 s |
| GET | `api/v3/collections/:slug/all-assets` | no | read | nothing | `limit` clamped to 30 | ≤ 30 assets with ≤ 50 holders each and every offerable listing of each asset (core/dao/offerable-order.ts, U4) (nested include without limit) + a COUNT; offset up to 299,970 |
| GET | `api/v3/collections/:slug/owner` | no | public write | refreshes `collections.owner_address` from the contract's `owner()` | existing collection only; chain read cached 1 h | 3 reads, ≤ 1 owner() RPC (cached 1 h), ≤ 1 collection row written (only when it changed); guard bound 1 row |
| PUT | `api/v3/collections/:slug` | yes | owner write | the caller's collection's images, texts and creator fee, if the caller's wallet is the contract's on-chain `owner()`; never chain, contract, slug, service fee or official address (R10) | one row | n/a (guarded) |
| GET | `api/v3/contracts/:chainId/:contractAddress` | no | read | nothing | one contract | 1 contract read; no RPC, no writes |
| GET | `api/v3/contracts/:contractAddress/all-assets` | no | read | nothing | `limit` clamped to 30 | ≤ 30 assets with ≤ 50 holders each + a COUNT (+ an optional traits subquery) |
| GET | `api/v3/explore/assets` | no | refresh | the best collection offer of the listed assets' collections, and a refresh job of the cached answer (T3: was marked `@ReadOnly()` though it wrote; now `@Refreshes` with a declaration) | `limit` clamped to 30; cached 5 s | 1 SQL page (≤ 30 ids) + optional COUNT; then ≤ 30 collections x getBestCollectionOffer (≈ 360 eth_calls, collection UPDATEs, order revalidations); a cache hit adds ≤ 1 Explore-Api job per query per 2 s |
| GET | `api/v3/explore/assets/test` | no | refresh | cached counts | `limit` clamped to 30; cached 5 s | as explore/assets (≈ 360 eth_calls); the count is cached 300 s only when above 500; guard bound 960 rows |
| GET | `api/v3/explore/assets/simple` | no | refresh | the best collection offer and its cache | `limit` clamped to 30; cached 5 s | ≤ 30 collections x getBestCollectionOffer (≈ 360 eth_calls; guard bound 960 rows); with `isCount`: one `count(*)` query (no id list), then one page |
| GET | `api/v3/explore/collections` | no | public write | on a cache miss, the cached collection totals of the listed collections (the static check finds no best-offer refresh on this path) | `limit` clamped to 30; per-collection offer cache | as collections/personal: ≤ 30 collections, DB and caches only, background totals (contract rows, guard bound 60); no RPC |
| GET | `api/v3/explore/assets-by-daily` | yes | session | nothing | the caller's daily list | n/a (guarded): ≤ 30 collections x getBestCollectionOffer |
| GET | `api/v3/traits` | no | read | nothing | one collection; cached 5 min | 2 GROUP BY queries over one collection's traits (every distinct value, no LIMIT; bounded by that collection's traits), cached 5 min per exact query |
| GET | `api/v3/traits/account-owned` | no | read | nothing | one collection; cached 5 min | as traits, filtered by ≤ 100 owner addresses; cached 5 min |
| POST | `api/v3/orders` | no | public write | stores a signed order (and imports its assets of importable contracts); a collection offer only for an importable ERC-721 / ERC-1155 collection (S18) | signature, target, fees, balances and shape checked before storing (order.service createOrders); strict throttle | one order (W2): DTO validation (counter canonical uint256, salt uint256, ≤ MAX_CONSIDERATION_ITEMS items), shape check offline, then 1 hash read, 1 signature check, 1 ownership read per offered NFT, Seaport status + counter (2), ≤ 1 collection-offer standard read, an import of a missing NFT (≈ 2 multicalls, ≤ 6 metadata fetches); one DB transaction (≈ 6 rows) ; per imported token at most METADATA_LIMITS (U6, review 4): 200 asset_traits rows, trait / name text cut to 256 chars, description to 10,000, URLs over 2 KiB (data: URIs over 256 KiB) dropped; a failed import here never counts towards the 24 h collection suspension (U5: only the NFT poller's failures do) Review 8 Z6: one read session and at most one confirmation at a newer block per REQUEST (shared by all orders of a bulk); RPC calls at most `creationRpcBound(n)` = 2·(HEAD_ATTEMPTS + CALL_ATTEMPTS) + n·(2·(2 + 2·items)·CALL_ATTEMPTS + 8) + 1 for n orders of one offer item each (n = 1: 57; n = 50: 2,017) - measured: 12 unfunded offers in one bulk, 115 calls / 3.5 s (e2e 36; as found 159 calls with 54 `eth_blockNumber` / 10.9 s); at most 20 open `unfunded` orders per maker (400, nothing stored; implementer's choice `MAX_OPEN_UNFUNDED_PER_MAKER`); review 9 S1: at most 20 open orders per (maker, NFT, side) (`MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE`, 400, nothing stored); no LIST / OFFER activity row for an order stored `unfunded` (R1: written on its first transition to `active`); a state store / RPC / Postgres failure is 503 + Retry-After, never the 400 "Order(s) not accepted" (A2). |
| POST | `api/v3/orders/bulk` | no | public write | stores several signed orders, all or nothing (S15: every order is checked before any is stored, then all are stored in one transaction) | as POST orders, per order; at most MAX_BULK_ORDERS orders per request (order.controller.ts); strict throttle | ≤ MAX_BULK_ORDERS (50) x the work of POST orders (≈ 700 eth_calls, ≤ 300 metadata fetches, ≈ 300 rows) in one DB transaction (W2) Review 8 Z6: one read session and at most one confirmation at a newer block per REQUEST (shared by all orders of a bulk); RPC calls at most `creationRpcBound(n)` = 2·(HEAD_ATTEMPTS + CALL_ATTEMPTS) + n·(2·(2 + 2·items)·CALL_ATTEMPTS + 8) + 1 for n orders of one offer item each (n = 1: 57; n = 50: 2,017) - measured: 12 unfunded offers in one bulk, 115 calls / 3.5 s (e2e 36; as found 159 calls with 54 `eth_blockNumber` / 10.9 s); at most 20 open `unfunded` orders per maker (400, nothing stored; implementer's choice `MAX_OPEN_UNFUNDED_PER_MAKER`); review 9 S1: at most 20 open orders per (maker, NFT, side) (`MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE`, 400, nothing stored); no LIST / OFFER activity row for an order stored `unfunded` (R1: written on its first transition to `active`); a state store / RPC / Postgres failure is 503 + Retry-After, never the 400 "Order(s) not accepted" (A2). |
| GET | `api/v3/orders` | no | refresh | re-checks the shown offers of one token against Seaport | `limit` clamped to 100 (R16); `sortBy` only from the allow-list `ORDER_SORTS` (S1); re-check throttled per order | one page, `limit` ≤ 100; filters are sub-selects of the same query; for an item-offer page of one token ≤ 10 throttled Seaport re-checks (≈ 4 eth_calls each), 5 at a time; guard bound `ORDER_RECHECK_WRITES(10)` (W2) |
| GET | `api/v3/orders/history` | no | refresh | caches its answer | `limit` clamped to 30; cached 30 s | one page, `limit` ≤ 30, one query + a COUNT (a slow COUNT finishes in the background and is cached 1 h); answer cached 30 s; no chain read, no rows written (W2) |
| GET | `api/v3/orders/account/received-offer` | no | read | nothing | `limit` clamped to 30 | one page (`limit` ≤ 30) + count; the holdings of at most 20 wallets are a sub-select of the page query (no id list in memory); DB reads only; every query field shape-checked (hostile values are a 400) |
| GET | `api/v3/orders/sync` | no | public write | re-validates one order against Seaport and closes it if Seaport says it is filled / cancelled | one order; never reopens a closed order; the order's own Seaport contract is asked | one order: 1 Seaport status read (+ ownership / balance reads of its items), ≤ 1 transition (guard bound `ORDER_RECHECK_WRITES(1)`); not throttled per order, so repeatable (strict throttle per client only) (W2) |
| GET | `api/v3/orders/event-poller/status` | no | operator | nothing | cached 10 s | 1 head read + 1 DB read per supported chain; cached 10 s; answers block heights and lag only (T2, W2) |
| GET | `api/v3/orders/event-poller/dead-letters` | yes (operator token) | operator | nothing; 404 unless OPERATOR_TOKEN is set, then 401 without it in `X-Operator-Token` (S19) | at most 500 rows; payloads omitted, URLs redacted | n/a (operator token): ≤ 500 rows |
| GET | `api/v3/operator/startup-jobs` | yes (operator token) | operator | nothing; 404 unless OPERATOR_TOKEN is set, then 401 without it in `X-Operator-Token` (S19). The start-up jobs (review 8 Z5, class rule A4): one row per job of `startup_job` (state, attempts, last run's progress counts, start / end, runner host:pid, last error cut to 500 chars with URLs removed) and the count of deferred signed item order searches | no parameter; one row per start-up job (7) | n/a (operator token): 2 SELECTs (`startup_job`, `order_signed_item_deferral` count), no Redis, no RPC |
| PUT | `api/v3/orders/sync/:chainId/:txHash` | no | public write | applies the configured Seaport's fill / cancel logs and NFT transfers of one mined transaction (reads ownership from chain); no caller IP into history rows (R17) | hash format checked; receipt read once, 404 when unknown (R8); not applied before EVENT_POLLER_CONFIRMATIONS blocks (G15) | 1 receipt read, ≤ 1 head read, ≤ 1 block header read; only the configured Seaport's OrderFulfilled / OrderCancelled logs, at most SYNC_TX_MAX_SEAPORT_EVENTS = 16, 2 at a time; per event of a stored order 1 status read and, for a fill, the owner / balance reads of its NFT and a re-check of that token's open listings (uncapped per token, see notes); other logs cost nothing (T5, W2) |
| POST | `api/v3/orders/certification` | no | public write | caches the certification of orders this server has (Redis, 1 h) | at most 50 orders, each validated; unknown hashes are answered without a cache write | ≤ CERTIFICATION_MAX_ORDERS (50) orders, each cached 1 h; per uncached order 1 status read + offerer amount reads of its items; unknown hashes cost one DB read (W2) |
| GET | `api/v3/orders/collection-offer` | no | public write | recomputes `collections.best_collection_offer_order_id` (unexpired offers only, G16) | `force` honoured at most once per slug per 30 s (R21) | one collection: 1 ranked query, ≤ 3 throttled Seaport re-checks (≈ 12 eth_calls), 1 `collections` row; `force` at most once per slug per 30 s (W2) Review 8 Z11 / Z12(a): `force=true` has the strict throttle and writes its key only for an existing, not blocked collection (unknown slug: 404, nothing written; as found the key was written first and the 404 was swallowed into 200 `none`); a state store / RPC / Postgres failure is 503 + Retry-After (as found 200 with no best offer, `collections.best_collection_offer_order_id` set NULL and `none` cached for 15 s). |
| PUT | `api/v3/orders/disable` | yes | session | disables orders of the caller's own wallets | the caller's orders | n/a (guarded) |
| PUT | `api/v3/orders/best-listing` | no | public write | recomputes a collection's cached floor listing | valid address on the configured chain; at most once per collection per 30 s, otherwise the cached value (R21) | one collection: 1 floor query (on `lower(convert_from(token))`, no index serves it), at most once per collection per 30 s, otherwise the cached value; 2 Redis writes (W2) |
| GET | `api/v3/orders/platform-fee` | no | read | nothing | constant | constant, no I/O |

## Rate limits (second review, throttler)

Every route: THROTTLER_LIMIT requests per THROTTLER_TTL seconds per client
address and route (`AppThrottlerGuard`, in-memory, per API process). Routes
marked `@StrictThrottle()` (`common/guards/throttle.ts`: sign-in challenge,
sign-in, order creation / bulk / certification, order and transaction syncs,
asset / contract / holder imports and syncs, collection edit) get a tenth of
it; `throttle.spec.ts` lists them. The client address is Express's `req.ip`
under `THROTTLER_TRUST_PROXY` (default: believe X-Forwarded-For only from
loopback / private-network peers; it was `1`, which let a client that reached
the API directly pick the address it was counted under). Known limits, not
fixed here: Next.js server-side rendering calls the API from the frontend
container without forwarding the visitor's address, so all SSR traffic shares
one bucket per route; counters are per process; one IPv6 client can use many
addresses.

## Request size bounds (review 5, V2 / GAP 2)

Every request, on every route, before any parser, regex or validator of
ours reads it: `requestBoundsMiddleware` is the first middleware of the API
(`main.ts`, before CORS, cookies and the body parsers), `jsonBodyBoundsMiddleware`
runs right after the body parsers, and the query parser itself does not
parse a query string over the length bound (Express runs it before any
middleware). Numbers: `REQUEST_BOUNDS` in
`apps/server/src/common/validators/request-bounds.ts`.

| What | Bound | Answer | Why this number |
|---|---|---|---|
| body bytes (JSON, form; declared `Content-Length` or counted by the parser) | 256 KB (was 1 MB) | 413 | a 50-order bulk list, the largest legitimate body, is ~125 KB |
| body nodes (keys + array elements) | 10 000 | 400 | a 50-order bulk list has ~3 000 |
| body nesting | 16 | 400 | a bulk order item is 6 deep |
| one body key | 64 chars | 400 | DTO fields are short camelCase names |
| one body string | 16 KB | 400 | the longest field is a 2 000-character description |
| query string | 12 KB | 400 | a 100-token-id list of uint256 is ~10 KB |
| one query key (raw) | 128 chars | 400 | `sortBy%5B3%5D%5B1%5D` |
| one query value (raw) | 12 KB (= the query bound; was 4 KB) | 400 | a JSON trait filter: 50 CJK traits are ~6.6 KB encoded (review 6, X20); the client caps a selection at 50 traits / 10 KB encoded with a message |
| query pairs | 256 | 400 | a 100-token-id list and the other parameters |
| one header value | 8 KB | 431 | cookies and tokens are far smaller |
| all headers | 16 KB (names + values) | 431 | Node's own `--max-http-header-size` default (16 KB, request line included) answers 431 before Express |
| header lines | 100 | 431 | |

An over-limit answer is a constant JSON body (`REFUSALS`: status, code,
reason phrase), never an echo of the request, and costs no log line. Within
the bounds, every piece of our code that runs on request text is linear-time
(tested up to 2 MB with inputs built against its patterns:
`common/validators/gap2-linear-time.spec.ts`,
`core/log/v2-redact-linear-time.spec.ts`, the client's `*.gap2-linear-time.test.ts`),
a validation answer carries at most 20 messages of at most 300 characters
and repeats at most 40 characters of a request's key
(`request-validation.pipe.ts`), and the log redacts each line once, at the
sink, clipping strings to 16 KB and lines to 64 KB (`core/log/redact.ts`).
e2e/tests/29-size-bounds.test.ts drives each bound against the running API
and checks that a normal request is answered meanwhile.

## Redis memory (review 7, Y1)

Two Redis instances of the same image (one dependency, two roles; README,
"Redis: two roles"). What a stranger can make them hold:

**Cache store** (`redis-cache`, `REDIS_CACHE_MAXMEMORY` default 128mb,
`allkeys-lru`, no persistence; `common/cache/response-cache.service.ts`).
Every answer a public request can make the server cache: `@Cacheable` (incl.
`POST orders/certification`, `GET orders/event-poller/status`, RPC / gateway
reads), `@CacheOrQueue` / `@WaitAndCache` (asset and collection info, explore),
the per-collection best listing / best offer / best collection offer, explore
and order-history counts per query, the asset-view de-duplication key per
asset x IP x account, the daily-assets answer per user. Bound: the instance's
`maxmemory`; a crawl of distinct keys evicts the least recently used answers
and never fails a write. One value at most 512 KB (larger ones are not
cached, logged), TTL at most 24 h. Down or slow (300 ms command timeout):
every read a miss, every write dropped, at once - answers come from the
database (cost: the database and RPC work the cache would have saved).

**State store** (`redis`, `REDIS_MAXMEMORY` default 256mb, `noeviction`;
`common/cache/cache.service.ts`). Holds only what must not be evicted, each
with a TTL, each value at most 16 KB (`STATE_VALUE_MAX_BYTES`, a larger one is
refused and logged); the call sites are listed and checked by
`common/cache/redis-roles.y1.spec.ts` ("the state store holds only classified
state"). What a stranger's requests add, per client address (throttler:
THROTTLER_LIMIT per THROTTLER_TTL, a tenth on `@StrictThrottle` routes;
defaults 100 / 10 s, strict 10 / 10 s):

| key | written by | TTL | size | at the strict limit, per client address |
|---|---|---|---|---|
| `LOOTEX_ID_CHALLENGE:ETH:nonce:<nonce>` | `POST auth/challenge/get` | 180 s | ~0.7 KB | ≤ 180 keys, ~130 KB; **globally ≤ 50,000 live (`MAX_LIVE_CHALLENGES`, review 8 Z12), ~40 MB** |
| `LOOTEX_ID_CHALLENGE_COUNT:<window>` (review 8) | `POST auth/challenge/get` | 360 s | < 0.1 KB | 2 keys live (current and previous 180 s window) |
| `asset-sync-lock:*` | `POST assets/.../:tokenId/sync` (importable contracts only) | 30 s | < 0.1 KB | ≤ 30 keys |
| `owner-assets-update-queue-*` (+ `:lock`) | `PUT assets/fetch` | 300 s | ~0.2 KB | ≤ 600 keys, ~120 KB |
| contract import lock | `POST assets/.../sync` (importable contracts only) | 3600 s | < 0.1 KB | one per importable contract |
| `order:revalidate:<id>` | read paths that re-check an order | 15 s | < 0.1 KB | one per existing open order |
| `collection:best-listing:force:*`, `collection:best:collection_offer:<slug>:force` | `PUT orders/best-listing`, `GET orders/collection-offer?force=true` (strict throttle; review 8 Z12: written only for an EXISTING collection, checked first) | 30 s | < 0.1 KB | one per existing collection |
| `CacheOrQueue:...:lock` | a cache hit of `@CacheOrQueue` | 3 s | < 0.1 KB | only while the refresh queue holds < 500 jobs |
| Bull refresh jobs | a cache hit of `@CacheOrQueue` | removed on completion / failure | ~1 KB | ≤ 500 pending per queue (REFRESH_QUEUE_MAX_PENDING), 3 queues |

Everything else in it is written by the server itself, not by request input:
job locks (one per job), poller bookkeeping (event de-duplication 30 s,
synced-at-block per asset, RPC / API-key counters), totals per collection
(one per collection row), USD prices per configured symbol, the metadata
breaker per non-whitelisted contract (24 h, decision 12). The challenges
are bounded by construction (review 8 Z12: at most 50,000 live, ~40 MB); the
other request-written families are bounded per existing row (collection, open
order) or per client address with a short TTL. Full or down: a request that needs it answers 503 with `Retry-After: 5`
(within about 2 s: one reconnect attempt, 2 s command timeout); a job / poller
round that can not take its lock is skipped, logged at error level and
retried with backoff (1 s doubling to 60 s); nothing is evicted.

## Dependency outages (review 8, class A rule 3)

The worst case of EVERY public route (every unguarded route of
`e2e/fixtures/route-matrix.json`, sent with valid samples, plus a signed
listing to `POST orders`) while ONE dependency is out. Enforced by the
fault-injection suite `e2e/fault/33-fault-injection.test.ts` (`BOUND_MS`;
verify stage `fault`): each answer within the bound, status 2xx, 503 with
`Retry-After`, or the 4xx the same request gets with every dependency up
(the route's documented refusal of the sample); never a 500, never a hang.
After the dependency is back: the pollers apply what happened on chain
meanwhile, sign-in works, and no order status or best-order / best-offer /
best-collection-offer pointer changed unless its order ended by the clock
(invariant S54).

| outage (how the suite makes it) | bound per route | what the routes do |
|---|---|---|
| state Redis down (`compose stop redis`) | 5 s | sign-in, challenges, forced refreshes, sync locks: 503 + Retry-After (≤ 2 s: one reconnect, 2 s command timeout); cached pages from the cache store at once (`@CacheOrQueue` serves first, queues its refresh un-awaited, Z1); other reads from Postgres (each best-effort state command ≤ 2 s; measured worst `GET collections` 4.2 s) |
| cache Redis down (`compose stop redis-cache`) | 3 s | every cache read a miss at once (no offline queue, 300 ms command timeout); answers from Postgres / RPC |
| RPC failing (proxy `fail` on every call of every process) | 10 s | routes that must read the chain: 503 + Retry-After (an RPC failure is an infrastructure error, never "not found" / "invalid signature" / `none`); the rest from the database |
| RPC not answering (proxy `hold` on every call) | 15 s | as above; a chain read gives up after `RPC_CALL_BUDGET_MS` = 12 s (`@RpcCall`, 2 tries; each client 10 s per request). Measured worst: `GET orders/event-poller/status` 12.0 s, `PUT orders/sync/:chainId/:txHash` 503 in 12.0 s (as found: both > 45 s, cut off by the suite) |
| RPC lagging (proxy `lag`, second backend 3 blocks behind) | 10 s | decisions read at a block the node has (read session, retried at that block), else 503; POST orders, GET / PUT orders/sync never clamped (Z10) |

`GET health` answers 503 while a dependency it checks is down (its documented
answer: Docker's and a balancer's signal); every other 503 carries
`Retry-After`. Postgres (not in the suite): connect 5 s, pool 10 s, statement
30 s (`POSTGRES_STATEMENT_TIMEOUT_MS`), unreachable = 503 (exception filter,
`common/errors/infrastructure-errors.ts`).

As found (the round-7 build, `red/fault-asfound-report.jsonl`): 5 routes
broke the rule in at least one outage - `GET assets/:id` 500 in every run
(a well-formed unknown id dereferenced null), `GET collections/:slug` hung
> 35 s with the state Redis down (Z1), `GET health` 503 without
`Retry-After` (now documented), `GET orders/event-poller/status` and
`PUT orders/sync/:chainId/:txHash` > 45 s with the RPC not answering.
