# Product decisions

The open questions of `statechart-order.md` (1–12) and
`statechart-asset-ownership.md` (13–17), the answer that is implemented, and
where. Paths are relative to `apps/server/src/` unless they start with `apps/`,
`db/` or `e2e/`. "Test" names an automated test that fails if the decision is
undone.

Status of the answers:

* **1–12: confirmed by product owner 2026-12-07** (the defaults the orchestrator
  had chosen, confirmed as listed).
* **13–17: confirmed by product owner 2026-12-07** (chosen by the worker who
  fixed the findings, then confirmed as implemented).
* **18–20: confirmed by product owner 2026-12-07** (review 2).
* **21–27: confirmed by product owner 2026-12-08** (review 3; the seven
  questions that review left open — none of them is open any more).
* **28–43 (review 4), 44–53 (review 5) and 54–62 (review 6): orchestrator
  defaults, NOT yet confirmed by product owner.**

## Order lifecycle (1–12) — confirmed by product owner 2026-12-07

| # | question | decision | implemented | test |
|---|---|---|---|---|
| 1 | Is an off-chain disable final? | Yes. Nothing re-activates a disabled order. | `disabled` is a closed state of the statechart (`core/order-state/order-state.ts`); `OrderStateService.revalidate` leaves closed orders alone; the database trigger `seaport_order_status_guard` refuses the change (`db/migrations/202612070001_order_status.sql`). | e2e `13-decisions` "1 + 4"; `order-state.spec.ts`; `order-state.service.dbtest.ts` |
| 2 | Does a listing revive when the NFT returns to its maker? | No. The listing is `invalidated` for good; the maker relists. | `decideOpenState` → `INVALIDATED` (closed) for an ERC-721 listing whose maker does not own the token. | e2e `13-decisions` "2" |
| 3 | Which states must be distinguishable? | filled / cancelled / disabled by the maker / invalidated because the NFT left / expired / unfunded are told apart. | New column `seaport_order.status` (one small migration, needed anyway for the statechart; the three flag columns stay, derived from it and tied to it by a CHECK). Rows from before the migration that were merely "not fillable" are recorded as `filled` when their history says Fulfilled, otherwise as `invalidated` — maker-disabled can not be recovered for them. `GET orders?isFulfilled=true` now filters on `status = filled`. | e2e `13-decisions` "1 + 4", "2", "3 + 6"; dbtest "the flags can not be written apart from the status" |
| 4 | What does `PUT orders/disable?ids=…` do? | It acts on exactly those orders, and only on orders of the signed-in account's wallets. Without `ids` the old filters (`chainId`, `contractAddress`, or everything) still apply — also limited to the account's own orders. | `OrderService.disableOrder`; `DisableOrdersDTO.ids` accepts `ids=a&ids=b`, `ids[]=a`, `ids=a,b`. | e2e `13-decisions` "1 + 4" |
| 5 | Which write endpoints are public? | `PUT orders/sync/:chainId/:txHash` stays public (trading needs no login) and is hardened: configured chain only, Seaport events only from the configured Seaport contract, ownership from chain. `GET orders/sync` stays public and can never move an order out of a closed or final state; its `exchangeAddress` parameter is ignored (the order's own contract is asked). `PUT orders/best-listing` stays public: it only recomputes. | `OrderService.syncSeaportOrderByTxHash`, `OrderService.syncOrderByHash`, `AssetDao.syncOwnershipFromChain` | e2e `12-findings` F1, F2, F3 |
| 6 | Cancel observed after a fill: which wins? | Filled. An order Seaport reports as completely filled is `filled` even if a cancel event for it is seen (before or after the fill event); the history label stays `Fulfilled`. A cancel event is still recorded in the activity feed. | `OrderStateService.applyCancel`; the history label is written in the state change's transaction (`OrderStateService.labelHistory`); the CANCEL row of the activity feed is written after `applyCancel` returned (`cancelled`, or `filled` here) and never when it threw (a cancel Seaport does not show: review 2 S20; dbtest `order-cancel-history.dbtest.ts`). Rows classified by `202612070001_order_status.sql` (which tested `is_cancelled` first) are corrected by `202612070003_poller_transient_and_filled_wins.sql` where a sale is known to have filled the whole order (an item of amount 1); a partly filled ERC-1155 order stays `cancelled` (G17) | e2e `13-decisions` "3 + 6"; `order-state.spec.ts` "chain facts first"; dbtest "migration 202612070003 turns a wrongly cancelled filled order into filled, nothing else" |
| 7 | Is the expiry lag acceptable? | Yes: reads filter on the end time (`GET orders` adds `end_time > now` when it returns fillable orders; best listing / floor queries have it built in). The labelling sweep handles every due order, in batches until none is left, and also expires `unfunded` orders. New: `POST orders` rejects an order that is already past its end time. | `OrderStateService.expireDue`; `OrderService.getOrder`; `AssetExtraDao` `BEST_LISTING_WHERE` | dbtest "expireDue marks every due order, not only the first batch"; dbtest "picks the cheapest active, unexpired listing"; e2e `08-stale-orders` (expiry) |
| 8 | What is "the floor"? | One definition: the lowest-priced order that is `active` and not past its end time; earlier end time, then older order, on a tie. `active` includes "the maker holds the token (and enough units of an ERC-1155)": an order for which a chain read says otherwise is not `active`. The asset's best listing, the collection floor endpoint, the collection page and the trading board all use it; the collection cache (60 s) is deleted on every order state change. Holding is deliberately not checked by joining `asset_as_eth_account`: that table is incomplete for ERC-1155 (question 17). **Narrowed 2026-12-08:** the collection floor counts only native / wrapped-native listings and never a shape-failing order (decisions 22, 27); an asset's best listing still counts any currency. | `core/dao/asset-extra-dao.ts` (`BEST_LISTING_WHERE`, `refreshBestOrders`, `findCollectionBestListingId`); `OrderDao.getCollectionBestListingCached`; `OrderStateService.refreshDerived` | e2e `13-decisions` "8"; dbtest in `asset-extra-dao.dbtest.ts` |
| 9 | ERC-1155: maker holds fewer units than remain? | The listing is not offered (`unfunded`) and is offered again (`active`) once the maker holds enough. Not a terminal state. "Remain" is Seaport's figure, not the stored `available_amount`. The same state is used for a missing approval and for an offer whose bidder lacks the currency or the allowance. | `decideOpenState`; re-derived by the NFT poller on every transfer of the token (`AssetDao.syncOwnershipFromChain`), by `GET orders/sync`, by the asset page, and for offers when a token's offers are read (`OrderService.getOrder`). | e2e `12-findings` F6, F7, F1b; e2e `14-gaps`; `order-state.spec.ts` |
| 10 | Should `POST orders` check the chain? | Yes: an order that is cancelled or completely filled on chain, or signed with a counter the offerer has since incremented, is rejected with 400. | `OrderService.assertNotDeadOnChain` | e2e `13-decisions` "10" (note: this scenario also passed before the change, by accident — the signature check used to fall back to Seaport's `validate`, which reverts for a cancelled order; with the local signature check fixed, only the new check rejects it) |
| 11 | Reorgs? | No handling beyond an optional confirmations delay, `EVENT_POLLER_CONFIRMATIONS` (default 0; **5 since review 2 S11** — an implementation consequence of reading logs from a possibly load-balanced endpoint, see below; an explicit 0 still follows the head), applied by both pollers. The default 5 is **confirmed by product owner 2026-12-08** (decision 21); since review 3 (T12) every block range is also read a second time once it is that many blocks deeper (range finality, decision 21). **Limitation:** a fill or cancel already applied from a block that is later replaced stays recorded (the second read re-applies what it finds, it undoes nothing). Two things soften it: `applyCancel` records a cancel only if Seaport confirms it at handling time, and `revalidate` re-derives open orders from the chain. A recorded `filled` / `cancelled` is never undone. Review 4 (U9, U19): inside the confirmation window the second read re-applies what the chain has now and does not make the record worse: a fill / cancel re-mined at another log index leaves one history row (the superseded row of the same transaction and order is deleted once the new one is written, invariant S33); a holder named only by a vanished transfer is synced again (S34). Not retracted: a final state already entered, a lowered remaining quantity, a row of an order the new answer no longer names, anything older than the window. | `configuration/env.ts` (`pollerConfirmations`, `DEFAULT_POLLER_CONFIRMATIONS`); both pollers; `PUT orders/sync/:chainId/:txHash` applies nothing with fewer confirmations either (answers `{ status: 'unconfirmed' }`, G15); `apps/server/configs/.env.example`. S11: a range is saved only when the node that served its logs had reached `toBlock` (`common/utils/poller-logs.ts`, header in the same JSON-RPC batch); the default margin of 5 covers a balancer that splits a batch across nodes | `api/v3/order/order.public-sync.spec.ts` (sync route); `reached-to-block.spec.ts` (lagging node); TLC `PollerProgress` with `LagBudget`; review 4: `reorg-review4.spec.ts`, TLC `PollerProgress.reorg*.cfg` (`S9`, `S9a`, `S10`); reorgs themselves: none beyond the above (documented limitation) |
| 12 | Are whitelisted collections suspended after ten failures? | Never. The ten-failures rule only applies to contracts that are not on `NFT_POLLER_WHITELIST_<CHAIN>`. | `AssetDao.trackMetadataFailure`, `AssetDao.syncAssetOnChain` | `core/dao/asset-dao.spec.ts` |

## Asset ownership (13–17) — confirmed by product owner 2026-12-07

| # | question | decision (confirmed by product owner 2026-12-07) | implemented | test |
|---|---|---|---|---|
| 13 | May the ERC-721 owner be written from an event argument? | No. The owner row is only written from an on-chain read (`ownerOf`); the addresses of a log only select which token / which ERC-1155 balances to refresh. No exception any more (review 11 U1): a burn log is applied by reading `ownerOf` too (a revert = the zero address at the block read); a contract may re-mint a burned id. | `AssetDao.syncOwnershipFromChain` (the three former copies of `transferAssetOwnershipOnchain` are gone) | e2e `12-findings` F2; e2e `15-operations` "ERC-721 burn" |
| 14 | Should the range sync retry tokens that failed? | Yes. A token that could not be imported is tried twice more; if it still fails, the checkpoint stays in front of it (later tokens are still imported), so a restart resumes there. A reverting `ownerOf` skips the token. A reverting `tokenURI` skips it only in the default profile. The curated profile imports a confirmed owner and ID even without a URI. | `EventPollerNftTransferService.runBatchSync` | `microservice/event-poller-nft-transfer/range-sync.spec.ts` |
| 15 | What counts as a failure, and are whitelisted collections ever suspended? | Same as decision 12: whitelisted collections are never suspended and their failures are not counted. For other contracts nothing changed. | as 12 | as 12 |
| 16 | On-demand import of any contract? | No, when a whitelist is configured: asset rows are only created for whitelisted contracts (`POST orders`, asset detail, `POST assets/…/sync`, transfer logs in a synced transaction). Without a whitelist nothing is indexed by the poller and any contract can still be imported on demand, bounded: one contract-wide import (`POST assets/…/sync`) at a time in the whole deployment (Redis lock, 429 otherwise), at most 20000 NFTs each; a token refresh at most once per token per 30 s. With or without one, one import per contract at a time, and a contract `isImportableNftContract` refuses is a 403 (R21). | `common/utils/nft-whitelist.ts` `isImportableNftContract`; `AssetDao.syncAssetOnChain`; `asset.controller.ts` `syncContractAssets` / `syncAsset`; `ContractService.updateAssetsByQueue` | `core/dao/asset-dao.spec.ts`; e2e `18-public-endpoints.test.ts` (R21) |
| 17 | Is a complete ERC-1155 holder list required? | No. Balances are refreshed for the two addresses of every transfer the poller or a synced transaction sees; holders from before the poller's start block are not back-filled. Nothing that decides whether an order can be bought depends on that table: order state comes from chain reads (decisions 8, 9). | — (documented limitation) | — |

## Review 2 (offer approvals, offers tab) — confirmed by product owner 2026-12-07

| # | question | decision (confirmed by product owner 2026-12-07) | implemented | test |
|---|---|---|---|---|
| 18 | Does the approval a new offer requests also cover the maker's **unfunded** open offers? | No. An unfunded offer cannot be accepted (decision 9), so it is left out of the sum; only `active` offers (`isFillable`) count, plus the new offer. | `apps/client/src/sdk/marketplace/offer-approval.ts` `getOfferApprovalAmount` (skips `isFillable === false`) and `fetchOpenOffers` (reads `isFillable: true`, not expired) | `offer-approval.test.ts` "unfunded (not fillable) offers are not counted" |
| 19 | Is a cap on how many open offers are read for that sum acceptable? | Yes: at most 50 pages of 100 (5,000 offers). Beyond that the approval covers what was read (never silently unlimited). | `offer-approval.ts` `PAGE`, `MAX_PAGES` | `offer-approval-fetch.test.ts` |
| 20 | ERC-1155 collection offer: may any connected visitor see Accept on the user-profile Offers tab? | Yes. Holding an unknown token id of an ERC-1155 collection cannot be decided from the incomplete holder table (decision 17); the accept flow itself checks the chosen token and balance on chain. | `apps/client/src/features/user-browser/offers/columns.tsx` | — (UI behaviour; the S3 tests prove an offer never reaches the purchase flow) |

## Further confirmations by the product owner, 2026-12-07

* **(a) Migration `202612070003` trigger bypass — accepted as a one-off.** It
  disables `seaport_order_status_guard` for one UPDATE inside its own
  transaction to move rows wrongly marked `cancelled` to `filled` (decision 6).
  No further bypass of the status trigger is allowed without asking the
  product owner.
* **(b) Two edited e2e scenarios of the previous round — accepted:**
  `12-findings` F3 now waits for its precondition (the API shows the seller as
  owner); `15-operations` injects contract reverts instead of RPC failures
  (RPC failures are transient and never park, see below).
* **(c) Weak secrets on a non-loopback API — accepted as implemented:** an API
  reachable beyond loopback (bind address or a non-localhost `APP_URL`)
  refuses placeholder or short secrets in every `NODE_ENV`, test mode included
  (`configuration/auth-secrets.ts`, review 2 S10).
* **(d) `pnpm dev` outside compose — accepted:** without configured secrets
  the API uses an ephemeral per-process secret, so sign-ins end when the API
  restarts. Compose generates persistent random secrets into a volume on first
  boot instead.

## Decisions confirmed by the product owner, 2026-12-08

The seven questions review 3 left open. Each is **confirmed by product owner
2026-12-08** and implemented as described. Tests marked † were written in
review 3 but could not be run before this entry (the e2e stack was down; see
`verification/evidence/2026-12-08-review-fixes-3/notes/`); the coordinator's
rebuild runs them.

| # | question | decision (confirmed by product owner 2026-12-08) | implemented | test |
|---|---|---|---|---|
| 21 | Is the default of 5 confirmations acceptable? | Yes. `EVENT_POLLER_CONFIRMATIONS` defaults to 5: fills and cancels are reflected about 10 s after the transaction (2 s blocks). Operators may lower it (0 follows the head). The same number is the depth of the second read of every block range (range finality: a range is final only when a read that many blocks deeper gives the same logs; ranges polled before migration 202612080030 count as final). While `PUT orders/sync/:chainId/:txHash` answers `{ status: 'unconfirmed', confirmations, required }`, the purchase and accept-offer modals show "Confirming on chain (n of 5 blocks)…" and the cancel flow "Confirming the cancellation…"; pages refresh once the order book applied it. | `configuration/env.ts` `pollerConfirmations`; `common/utils/poller-logs.ts` (`firstRead`, `confirmRanges`, `rangeDigest`); `core/dao/event-poller.dao.ts` `rangeReads`; both pollers; `db/migrations/202612080030_poller_range_read.sql`; client `apps/client/src/sdk/marketplace/sync-until-applied.ts`, `apps/client/src/components/confirming-notice.tsx` | `microservice/event-poller/range-finality.spec.ts`; `common/utils/poller-logs.finality.spec.ts`; dbtest `core/dao/event-poller.dao.dbtest.ts` †; client `sync-until-applied.test.ts`; TLC `PollerProgress.split.cfg`, `.split.live.cfg` (`S7f`, `S7g`, `L_FinalReachesHead`) |
| 22 | Which currency defines the collection floor? | Only the chain's native currency and its wrapped token, counted as one unit (ETH = WETH). A listing in any other currency takes no part in the floor (it is still a listing of its asset, and may still be the asset's best listing). Otherwise decision 8: active, not past its end time, not shape-failing (27); tie: earlier end time, then the older order. One definition, used by the floor endpoint, the collection page / explore and the trading data job (`collection_trading_data.floor_price`, hence the trading board's `min_floor_price`). The wrapped token is read from the `currency` table (`is_wrapped`, configured chain), never an address literal. | `core/dao/floor-price.ts` (`FLOOR_LISTING_WHERE`, `COLLECTION_FLOOR_SQL`, `COLLECTIONS_FLOOR_SQL`, `floorReplacements`); `AssetExtraDao.findCollectionBestListingId` (`GET collections/order/floor-price`, `OrderDao.getCollectionBestListing(Cached)`); `CollectionDao.getCollectionOrderStatistic`; `CollectionService._recordCollectionTradingData`; `tasks/collection-trading-data/collection-trading-data.service.ts` `recordLastHour` | `core/dao/floor-price.spec.ts`; dbtest `core/dao/floor-price.dbtest.ts` † |
| 23 | Which stored links are allowed? | `https:` only; image / video fields (collection banner, logo, featured image and video, account avatar) also `ipfs:`. No `http:`, no `mailto:`, no other scheme. The client renders a link only when https (ipfs media through the configured gateway; http to loopback only under `next dev`). Links stored before this are not re-checked (operator query in README). | server `common/validators/stored-url.ts` (`StoredUrlField`), `CollectionUpdateDTO`, `UpdateAccountDTO`; client `apps/client/src/utils/safe-url.ts` | `common/validators/stored-url.spec.ts`; client `safe-url.test.ts` |
| 24 | Should SSR forward the visitor IP for rate limiting? | Yes. Server-rendered pages call the API with `X-Visitor-IP` (the rightmost `X-Forwarded-For` entry of the frontend's own reverse proxy, else `X-Real-IP`) and `X-SSR-Auth` = `SSR_FORWARD_SECRET` (server-only; unset = neither header). The API counts the request under that IP only when its own `SSR_FORWARD_SECRET` is usable (≥ 32 characters, no placeholder, different from the JWT / cookie secrets), the header matches it (constant-time) and the IP is one valid IPv4 / IPv6; otherwise both headers are ignored and the normal rule applies: `THROTTLER_TRUST_PROXY` trusts no proxy by default, production compose sets one explicit hop. Production requires the secret (prod-check); the dev stack generates it. | client `apps/client/src/lib/ssr-forward.ts`, `apps/client/src/lib/lootex-server.ts`; server `common/guards/ssr-visitor.ts`, `common/guards/throttle.ts` `getTracker`, `configuration/auth-secrets.ts`, `configuration/secret-files.ts` (`SSR_FORWARD_SECRET_FILE`), `configuration/env.ts` `trustProxy`; `docker-compose.yml`, `docker-compose.prod.yml` | `common/guards/throttle.ssr.spec.ts`; `common/guards/ssr-visitor.spec.ts`; `common/guards/throttle.spec.ts` "T16"; client `lib/ssr-forward.test.ts`, `architecture.test.ts` rule g |
| 25 | What happens to pre-existing collection offers on targets that are not importable NFT collections? | Invalidated once, at start (idempotent: only open offers are looked at, and S18 refuses new ones), through `OrderStateService`'s existing `active` / `unfunded` → `invalidated` transition (the edge the enforce sweep uses; statechart T13b; no new transition, no trigger bypass). A target is kept when it is importable and either a known collection or declares the offer's standard through ERC-165; a target the chain could not be asked about is kept and checked again at the next start. Runs whatever `ORDER_SHAPE_SWEEP` says. | `OrderShapeSweepService.invalidateCollectionOffersWithoutNftTarget` (`core/order-shape/order-shape-sweep.service.ts`, called from `onApplicationBootstrap`); `OrderStateService.getNftStandardOnChain`; the S18 rule of `OrderService.assertCollectionOfferTarget` | dbtest `core/order-shape/order-shape-sweep.service.dbtest.ts` "decision 5" † |
| 26 | Does a list sorted by price use the net? | Listings sort by the gross price (what the buyer pays); offers by what they net the seller (offered amount minus the order's own fee items; per unit for `perPrice`), NULLS LAST. Same in the API (`category=offer`) and wherever the client orders a list of offers. | `api/v3/order/order-sort.ts` `orderSortOf(keys, category)` with `OFFER_NET_PER_UNIT_SQL`; client `sortOffersByNet` (`apps/client/src/sdk/order/shape-check.ts`) in the asset offers table, collection offers, user "offers made" | `api/v3/order/order-sort.spec.ts` "decision 6"; dbtest `order-sort.dbtest.ts` "decision 6" †; client `sdk/order/sort-offers.test.ts` |
| 27 | When is the enforce sweep enabled? | Not by default: `ORDER_SHAPE_SWEEP` stays `dry-run`; the operator enables `enforce` at deployment after reading the dry-run report. Even in dry-run, orders the sweep would invalidate are never advertised: they are marked `seaport_order.shape_failing` (not a state; they stay `active` / `unfunded`) and left out of every ranking (floor, best listing, best offer, best collection offer) and every list of fillable orders; an order that passes again is unmarked. | `OrderShapeSweepService.sweep` → `OrderStateService.markShapeFailing`; `core/order-state/shape-failing.ts`; `db/migrations/202612080021_order_shape_failing.sql`; readers: `core/dao/floor-price.ts`, `core/dao/asset-extra-dao.ts`, `core/dao/collection-dao.ts`, `OrderService.getOrder`, `OrderDao.getBestCollectionOffer`, `OrderStateService.refreshBestCollectionOffer`, `tasks/order-sync/order.sync.service.ts` `_checkExtraOrder` | `core/order-state/shape-failing.spec.ts` (every SQL with `status = 'active'` also tests `shape_failing`); dbtests `order-shape-sweep.service.dbtest.ts` "T17" †, `order-list-filter.dbtest.ts` † |

## Review 4 defaults — orchestrator default, NOT yet confirmed by product owner (2026-12-08)

The product owner has not answered the questions review 3 / 4 raised. The
orchestrator chose these defaults so the work could proceed. Each one is
**orchestrator default, NOT yet confirmed by product owner**; the product
owner may revisit any of them. Where each is implemented and tested is in
`verification/evidence/2026-12-08-review-fixes-4/change.md`.

| # | question | orchestrator default (NOT yet confirmed by product owner) |
|---|---|---|
| 28 | May a refresh GET rewrite derived state? | Yes, within its declared and bounded write list (`@Refreshes`): best-order cache keys, traits, holders. Nothing outside the declared list; the runtime read-only guard refuses the rest. (Current behaviour.) |
| 29 | Query limits | Keep: page ≤ 10,000, free text ≤ 200 characters, ≤ 10 keywords. |
| 30 | Creator fee with more than 2 decimals | On WRITE (`PUT collections/:slug`): 400. On UPGRADE (migration): never abort; a value within 0–10 is rounded half-down to 2 decimals; any other value (negative, > 10, not a number) disables that collection's creator fee; every changed row is reported (old value, new value, reason). The database CHECK then holds 0–10 with 2 decimals. |
| 31 | Fill receipt with no NFT transfer event | The seller defaults to the transaction sender (current), and the activity row is flagged as inferred where the column exists (added cheaply in review 4); otherwise documented. |
| 32 | Production session cookie SameSite | `Lax` when API and app are same-site (derived from the configured URLs), `None` (+ `Secure`) only when cross-site. No session revocation list (documented limitation: a stolen session cookie is valid until it expires). Review 5 (V12): Lax is derived only when certain (same host, or one host under the other, not below a known public suffix); sibling hosts (`app.example.com` + `api.example.com`) are undecided and a production process with the production cookie refuses to start until `AUTH_COOKIE_SAMESITE=lax|none`; any other value of that variable also refuses a production start. |
| 33 | Legacy schema | New collections default to NOT verified; creator fee capped at 10 % in the database; addresses stored in one canonical (lowercase) form, enforced by CHECK. Known limitations, documented, not changed: prices stored as `real`, usernames unique case-sensitively, no foreign key on `seaport_order_asset` (unless the change was trivial and covered by the upgrade test — see change.md). |
| 34 | Contract rows with a possibly wrong token standard | An operator audit script, documented, not run automatically (see README "Operator notes"). |
| 35 | Activity of contracts without a `collections` row; blocked items | Shown. Only explicitly blocked collections or assets (`block = 'Blocked'`) are hidden from the order history. |
| 36 | Orders whose start time is in the future | Not offerable (not shown, ranked or filled) until their start time. |
| 37 | A counter read that differs from the order's | The order is cancelled only when the chain's counter is strictly higher (a lower one is a lagging node: retried, never cancels). |
| 38 | Expiry clock | Time conditions use the server / database clock: reads compare `start_time` / `end_time` with Postgres `now()`, the expiry cron (T10) with the API server's clock; Seaport compares with the block timestamp. With synchronised clocks the gap is the skew plus one block (about 2 s): an order may be offered for a moment after its last fillable block or hidden a moment before. Not handled; a fill in that gap is still recorded from its event. |
| 39 | Production without `API_PUBLIC_URL` | Refuses to boot. |
| 40 | Marketplace contracts as fee recipients | Refused: Seaport, the wrapped native token and the collection's own contract cannot be a fee recipient. |
| 41 | Imported metadata bounds | At most 200 traits; trait and name text ≤ 256 characters; description ≤ 10,000 characters; over-long URLs are dropped. |
| 42 | Unknown request fields; booleans | An undeclared query / body field is a 400 (listed exceptions only); a boolean query value other than `true` / `false` / `1` / `0` is a 400. |
| 43 | `revalidate` when the chain says nothing changed | No write, no version bump, no downstream cache invalidation (a self-loop of T9). |

## Review 5 defaults — orchestrator default, NOT yet confirmed by product owner (2026-12-08)

Decisions 28–43 are still unanswered; these were added in review 5 on the same
terms. Each one is **orchestrator default, NOT yet confirmed by product
owner**. Where each is implemented and tested is in
`verification/evidence/2026-12-08-review-fixes-5/change.md`.

| # | question | orchestrator default (NOT yet confirmed by product owner) |
|---|---|---|
| 44 | An open order whose stored counter is ABOVE the maker's on-chain counter (refines 37) | Invalid: Seaport checks the counter, the order can never be filled. A lower counter read is re-read at the head of a node, pinned to that block; if that block's timestamp is at least `COUNTER_SETTLE_SECONDS` (120 s) after the order's `created_at`, the answer is final and the order goes `active` / `unfunded` → `invalidated` through `OrderStateService` (convergence by block time, not by counting reads). An earlier block is still a node behind (37: retried, never decided). A stored counter that is not a canonical uint256 is invalidated without a chain read. Also checked once at every start (per maker with a counter ≠ 0; changes nothing above `ORDER_SHAPE_SWEEP_MAX_SHARE`). It stays closed even if the maker later raises the counter to exactly that value (decision 2). **One order can not stall a poller:** re-deriving the other open listings of a transferred / sold token is a side effect of the event; each order is re-derived on its own, a failure is recorded in `poller_dead_letter` (poller `order-revalidate`, key = order id), retried by every Seaport poller round with backoff, `STALLED` / parked like any event; the event itself is applied. Outside a poller round (an API request) such a failure is only logged. |
| 45 | Orders quarantined by migration 202612080042 (impossible counter or salt) | Invalidated through `OrderStateService` at every start (statechart T13c; idempotent), not merely hidden. Rows quarantined for other reasons (202612080043, e.g. a junk address) keep their state and stay hidden (**superseded by 56 in review 6: invalidated too**); the shape sweep never un-marks a quarantined row, and the offerable definition excludes `legacy_quarantined` rows. |
| 46 | The price became better than what the user clicked | No explicit acceptance when the change is in the user's favour in the same currency (a listing now cheaper, an offer now higher): both prices are shown and the flow continues at the new price. A worse price, another currency or an unreadable shown price still needs "Accept new price". The SDK still refuses any price other than the one the modal showed. |
| 47 | ERC-1155 transfer quantity | The transfer modal has a quantity per ERC-1155 item: default 1, max = the units held (on-chain balance); the SDK refuses more than the sender holds; ERC-721 is always 1. |
| 48 | ERC-1155 purchase default quantity | 1 (not every available unit); cards show the unit price, labelled as such; the cart total is the sum of quantity × unit price. |
| 49 | Fee recipient deny-list (extends 40) | Also every currency contract of the configured chain (`currency` table; the native currency's zero address is not a contract): refused as `SERVICE_FEE_ADDRESS` (boot check), as a creator fee recipient by `PUT collections/:slug` (400) and by the client's creator-fee form. Not the conduit, not the marketplace fee address. Stored creator fee recipients that are now denied are not changed (operator query in README). |
| 50 | Rows that collide after lowercasing addresses | The earliest-created row keeps the address (lowercased); the others are flagged `legacy_quarantined`, never merged (a flagged row that held the lowercase text gets the kept row's old spelling). An ETH wallet whose lowercase address is another chain family's wallet text is flagged; the other row is not changed. The application never writes the flag and never re-canonicalises such a row on save. Migration 202612080043 (edited in review 5) and 202612080051 (converges databases that ran the review-4 text, which kept the lowercase-spelled row). |
| 51 | Collections "verified" only because of the old column default | **Not reset**: they can not be told apart from collections the metadata provider confirmed (the old code wrote `verified_collection` only when the provider's value differed from the stored one, so a confirmed `true` left no trace; there is no audit column). Left as an operator decision; review query in README "Operator notes". |
| 52 | Unknown keys (refines 42) | The client sends only declared keys and known values: unknown keys / values from a link or state are dropped when it builds API queries and links (an unknown `?activeTab=` opens the default tab). The API keeps answering 400 to an undeclared field, list bodies included (V14). |
| 53 | Editing already-applied migrations | Accepted for now for 202512180084, 202612080010, 202612080020 (review 4) and 202612080043 (review 5), on condition of the upgrade test's two-path leg: the texts as they ran (recovered from the round-4 tree copy, kept in `scripts/upgrade-test/applied-before-edit/`) followed by the current migrations reach the same schema (`pg_dump --schema-only`) and the same rows as the direct path. Versions of 0010 / 0020 that existed for a few minutes during review 3 were not recovered. Affected: only databases of this development machine (dev, e2e); operator check in README. |

## Review 6 defaults — orchestrator default, NOT yet confirmed by product owner (2026-12-08)

The questions review 5 raised, answered on the same terms as 28–53. Each one is
**orchestrator default, NOT yet confirmed by product owner**. Where each is
implemented and tested is in
`verification/evidence/2026-12-08-review-fixes-6/change.md`.

| # | question | orchestrator default (NOT yet confirmed by product owner) |
|---|---|---|
| 54 | Settle time of a lower counter read (refines 44) | 120 s kept (`COUNTER_SETTLE_SECONDS`), measured in **chain time only**: from the block timestamp of the creation-time counter read to the block timestamp of the settling read, never the API host's clock (review 6 X17). |
| 55 | Counter-ahead-invalidated order whose maker later raises the counter to exactly its value | Stays closed (confirms the behaviour of 44 / decision 2). |
| 56 | Open orders quarantined by 202612080043 (junk address) | Invalidated through `OrderStateService` at start, like 45 (no longer only hidden). |
| 57 | Sibling-subdomain deployments (app and API on sibling hosts) | Must set `AUTH_COOKIE_SAMESITE` explicitly; a production process refuses to start without it (confirms 32 as implemented in review 5). |
| 58 | Stored creator-fee recipients that the deny-list (40, 49) now refuses | The creator fee of that collection is disabled, and every disabled collection is reported (slug, old recipient, reason). |
| 59 | Collections "verified" only because of the old column default | Left as they are (confirms 51). |
| 60 | `PUT collections/:slug` by an account that does not own the collection | 403. |
| 61 | `page` / `limit` on list endpoints | Optional; the server applies its documented defaults (README "API"); the SDK may omit them. |
| 62 | The refetched order is in a different currency (symbol) than the one clicked | Always needs explicit "Accept new price", even when the amount looks better (refines 46). |

## Review 6 engineering choices (not product questions; recorded so they are not mistaken for accidents)

* **Log redaction fails closed (X1 / X10).** The secret list can never be silently empty or partial: a value that cannot be percent-decoded is kept raw (the decoded form added when it differs); a variable that cannot be parsed is listed whole and reported; only `CHAIN_RPC_URL_MAIN`, `CHAIN_RPC_URL_BACKUP`, `CHAIN_RPC_URL_EVENT_POLLER` and `PRICE_FEED_RPC_URL` are comma-split (guard test against `chain.config.ts`); a source that throws keeps the last good list and is retried, never cached as empty. Every process runs a boot self-test (canaries from each configured secret through the real pino path and the console path); production refuses to start on a surviving canary, an unloadable list, or a secret value shorter than 8 characters; other modes warn. Tests: `configuration/x1-log-secrets-fail-closed.spec.ts`, `core/log/x10-*.spec.ts`, `core/log/redaction-self-test.spec.ts`.
* **Embedded IPv4 (X14).** An IPv6 address carrying an IPv4 address (mapped `::ffff:0:0/96`, translated `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96`, any text form) is rate-limited as that IPv4 address; `64:ff9b:1::/48` and the IPv4-compatible form count by /64. Test: `common/guards/x14-embedded-ipv4.spec.ts`.
* **Signed item order is never guessed (X7).** The item order of an order stored without `item_index` is recovered from the order hash at start-up (all permutations per side, at most 8!; identical items give the same hash, so any match is the signed order) and persisted (`order_signed_item_repair`, migration 202612080080). Orders that cannot be recovered are invalidated when open, in every `ORDER_SHAPE_SWEEP` mode, share-limited by `ORDER_SHAPE_SWEEP_MAX_SHARE` (analogue of decision 56). The start-up hash check of every open order follows `ORDER_SHAPE_SWEEP` (dry-run reports, enforce invalidates). Tests: `core/order-shape/signed-order-hash.spec.ts`, `signed-order-repair.dbtest.ts`, upgrade test "hash invariant" on both paths.
* **Rows attached to a quarantined duplicate (X21)** are not re-pointed automatically (two assets with one token id under one contract would collide); operator view `legacy_quarantine_children` (202612080081). 0043's Down removes the report rows of the quarantines it undoes.
* **Development settings in production (X13).** `docker-compose.prod.yml` forces `AUTH_LOCAL_COOKIE=false` and requires `PUBLIC_APP_URL`; with `NODE_ENV=production` every server process refuses `AUTH_LOCAL_COOKIE=true`, plain-http non-loopback `APP_URL` / `API_PUBLIC_URL` / `CORS_ORIGINS`, `THROTTLER_TRUST_PROXY=true`, an unknown `ORDER_SHAPE_SWEEP`, an `ORDER_SHAPE_SWEEP_MAX_SHARE` outside 0–1. Every other dev setting: decision table in `verification/evidence/2026-12-08-review-fixes-6/notes/WE-handoff.md` H5; the effective environment of every prod-profile service is the table `scripts/prod-profile/expected-env.tsv` (anything not listed fails). Accepted for now: the `dev-secrets` service and volume are still created in the prod profile but never read (the `*_FILE` variables are empty).
* **Redis memory (X19).** One Redis instance with `maxmemory` (`REDIS_MAXMEMORY`, default 256mb) and `maxmemory-policy noeviction`: locks, sign-in nonces and queues carry TTLs and share the instance, so no volatile-* / allkeys-* policy is safe. Cached answers always carry a TTL. At the limit a write fails loudly; a GET with a cached answer still answers. A separate evictable cache instance is a later step.
* **Queue jobs with a fixed id (X11)** go through `enqueueUnique` (`core/bull-queue/enqueue-unique.ts`), which removes a completed / failed job of that id before adding; queue defaults remove jobs on completion and failure. Guard: `unique-jobs.spec.ts`.
* **Decisions 58 / 60 as implemented.** 58 is an API start step, not a migration (the deny-list depends on `CHAIN_SEAPORT_ADDRESS` and the currency table at run time): `CreatorFeeRecipientStartupCheck` (`configuration/marketplace-contracts.ts`), report in `migration_quarantine` (migration `api-start:creator-fee-recipient`, action `disabled`). 60: 403. Implementer's choice: with the creator fee active, ANY `PUT collections/:slug` whose effective recipient (sent ?? stored, X15) is refused answers 400, even a name-only edit. Review 8 Z13: switching the fee off is accepted with the stored refused recipient (see "Review 8 engineering choices").
* **Casting stored values (X8)** goes through `core/dao/castable.ts` (CASE-guarded, never raises; a non-castable value is NULL and left out); guard `castable.spec.ts`.
* **"Better offer" is net (X4).** An offer is "better than shown" only when its gross is higher AND its net to the seller is higher than the net the current fee policy leaves of the shown price; without a readable policy every change needs acceptance. Offers with fees above the policy are refused client-side; fees below it (legacy) are accepted. `page` / `limit` defaults (61): page 1, limit 20 everywhere (the documented 10 / 50 of some DTOs were never applied). Guards: `pagination-defaults.spec.ts`, e2e 30, client `x4-net-offer.test.ts`.
* **Every chain read that decides an order's state is pinned (X2).** The read is made at a node that has reached the required block (the event's block; the latest block the server has observed, i.e. the pollers' saved progress; the order's `chain_read_block`, migration 202612080089). A node behind it is "try again" (transient: recorded and retried by the pollers, 503 on `POST orders`, an unchanged order on `GET orders/sync`), never a verdict. For `POST orders` the required block is the latest block the server has observed; the block the client saw is a claim and is not used. A chain counter LOWER than the order's at `POST orders` is a 503 "try again"; a higher one stays the 400.
* **Counter-ahead settle in chain time (X17, decision 54)** counts from `counter_read_block_time` (202612080089). Rows stored before that column keep the `created_at` comparison (documented limitation). On a chain that mines no block for 120 s the settle waits for the next block.
* **Side re-derivation retries (X16):** after the event range, at most 10 rows and 30 s per round, 15 s per row; a contract whose row timed out is skipped for 10 minutes (constants `REVAL_RETRY_*` in `core/order-state/order-state.service.ts`, not env vars). A parked side re-derivation hides its order (X18, `offerableSql`), not a state change.
* **Started orders (X9)** are bounded by the database clock read in the same statement as the offerable filter.
* **Optional NFT data providers (X12)** stay optional, all requests through `provider-fetch.ts`, unit-tested against a fake HTTP server; failure = error naming provider + HTTP status; `nftLimit` counts NFTs.

## Review 7 engineering choices (not product questions; recorded so they are not mistaken for accidents)

* **Two Redis roles (Y1).** A second instance of the same image (`redis-cache`, `allkeys-lru`, no persistence, `REDIS_CACHE_MAXMEMORY` 128mb) holds every cached answer; the state store keeps `noeviction` (`REDIS_MAXMEMORY` 256mb) and holds locks, sign-in challenges, queues and poller bookkeeping (values ≤ 16 KB, every key with a TTL). Not logical databases (one `maxmemory` for both) and not an in-process LRU (invalidations from the pollers and from other replicas would not reach it). Cache store failures are misses / no-ops (fail fast, ~300 ms); state store failures of a lock, a challenge or a consume-once read are 503 + `Retry-After`; a job whose lock can not be taken skips the round (error log, backoff 1 s .. 60 s). Both roles on the same host:port turns the response cache off (logged). Old-layout `CacheOrQueue:*` answers are purged from the state store at API start.
* **One read session per derivation (Y4).** One `eth_blockNumber` (4 attempts, jittered backoff 150 ms doubling, ≤ 1 s) and every read pinned to that block, made one after another; a pinned call is retried at that block (4 attempts). No `head - k` margin: a read older than the head would answer "not owner" to a buyer who lists right after buying on a healthy node.
* **Creation derives the state before the insert (Y3).** POST orders reads everything the state is derived from in one session, refuses as before (400 not owner / cancelled / filled / counter higher; 503 counter lower or chain not read) and stores the order `active` or `unfunded` in the insert's transaction (T1 then T9 in one commit). A refusal or an `unfunded` verdict is confirmed once at a newer block when a node has one within the session's attempts (only ever a newer read); otherwise the first read stands.
* **Saved progress above the head (Y6).** Pollers log it at error level (first round, then every 5 minutes) and never move the progress. Decision reads clamp only the observed part after `OBSERVED_AHEAD_CLAMP_MS` (2 min) of every head below it.
* **Counter read backfill (review 6 open item).** A row stored before 202612080089 gets `counter_read_block` / `counter_read_block_time` from the first derivation that finds its counter current (COALESCE, once).
* **Repair choices (Y2 / Y5 / Y7).** An order with an item without `item_index` is not offered and not served for filling, also during the first-boot repair window (recoverable legacy listings reappear when the repair reaches them). A search over its 30 s time box is `deferred` (no log row, never invalidated, not offered, looked at again at every start). A replica that finds the repair's lock held skips the hash check and the shape sweep at that start (also when the lock could not be taken because Redis failed: the log then says "running on another replica", which is not the cause).
* **Best-order pointers are foreign keys (own-C2).** Migration 202612080095 clears dangling pointers (reported in `migration_quarantine`) and adds the keys; a recompute racing a DELETE of an order now fails its key check (only tests delete orders).
* **`requeued()` rotates** over every due dead letter in block order, 50 per call (per process cursor).

## Review 8 engineering choices (not product questions; recorded so they are not mistaken for accidents)

* **Authorisation reads are uncached and "now", not block-pinned (Z4).** The contract `owner()` of a permission check is read on every request through `GatewayService.getContractOwnerOnChain` -> `RpcService.getContractOwner` (no cache at any layer since review 8); the displayed owner keeps its cached reader (`CollectionDao.getContractOwner`, 1 h). Contract import now asks `owner()` once per import instead of from a 5-minute cache. It is read at the node's head, not at the observed block of S47: a node a block or two behind can still answer with the previous owner for those seconds (was: up to 300 s). Pinning it would need the read session of `OrderStateService` for a non-order read; not done.
* **Transaction receipts are not cached (class B).** `GatewayService.getTransactionReceipt` lost its 120 s `@Cacheable`: a receipt decides state (poller fills, `GET orders/sync`) and changes across a reorg. Cost: one `eth_getTransactionReceipt` per `GET orders/sync` call (`@StrictThrottle`) and per fill the poller applies.
* **The pollers' head stays cached for 5 s (class B exemption).** `EventPollerDao.getLatestBlockNumber` is only an upper bound of the range polled and a lower bound of the pinned reads / dedup mark, so an older head makes the poller more conservative, never wrong; uncached it would be one RPC call per NFT transfer event.

* **Refused creator fee recipient: switching the fee off (Z13).** Switching the fee off (or to 0) is accepted while the STORED recipient is refused, also when a full-form body sends that stored address back unchanged; a different refused address is still refused, fee on or off. The start-up step purges the cached asset / collection answers when it switched a fee off (one helper for every writer of the fee columns, `purgeCollectionFeeAnswers`).
* **Deferred signed item order searches (Z5).** Retried by the start-up job; after 5 deferrals logged once at ERROR (`STARTUP_JOB_ALERT`), not retried again by that process, tried once more at each later start; NOT invalidated (it stays not offered and not served). Whether such an order should be invalidated after N attempts is a product question (open).
* **Caps on anonymous state (Z6, Z12).** At most 20 open `unfunded` orders per maker (`MAX_OPEN_UNFUNDED_PER_MAKER`); at most 50,000 live sign-in challenges in the state store (`MAX_LIVE_CHALLENGES`), past it 503 + Retry-After. The progress-ahead clamp needs a CONTINUOUS lag (sightings at most 30 s apart) of 2 min, and never applies to POST orders, GET orders/sync or PUT orders/sync (Z10).
* **Outbound clients fail fast (class A rule A1).** One factory per kind (`core/clients/`): state Redis 1 retry / 2 s command timeout; cache Redis no offline queue / 300 ms; Bull producer 1 retry / 2 s; Postgres connect 5 s, pool acquire 10 s, `statement_timeout` 30 s (`POSTGRES_STATEMENT_TIMEOUT_MS`); RPC 10 s per request (ethers 2 attempts, viem 1 retry); HTTP 10 s (optional providers 15 s). The state Redis keeps RDB snapshots (restart keeps jobs / locks / challenges; `MISCONF` is a 503).
* **Paged lists end their ORDER BY with a unique key.** Every `explore/assets*` query ends with `ae.asset_id` (a keyword search used to have no ORDER BY at all): pages neither repeat nor skip a row; e2e 34 checks every paginated public GET.

## Other choices made by implementers in review round 3 (not product-owner confirmed)

Recorded so that they are not mistaken for accidents. Each is the
implementer's conservative choice; the product owner may revisit any of them.

* **Coinciding fee recipients (T6).** A fee due to the order's own maker is
  not charged: the client builds no item for it; an offer that pays its maker
  a "fee" is refused; on a listing such an item is tolerated (the maker's own
  money; older clients built it). An address that is both the marketplace and
  the creator fee recipient is due the sum of both fees, each rounded on its
  own; the client merges them into one item, the validator checks the sum per
  recipient (two items of the same sum also pass). Zero fees: no item. The
  client refuses to build a listing whose fees take the whole price or an offer
  whose fees exceed it. `core/order-shape/order-shape.ts` `checkFees`,
  `apps/client/src/sdk/marketplace/helpers/seaport/fees.ts`; tests
  `order-shape-fees.spec.ts`, client `fee-recipients.test.ts`, e2e `26-fee-recipients` †.
* **Fee changed between signing and posting.** Refused with a 400 whose
  message contains `fee-changed:` and names the fee, its percentage and the
  amounts; the make-offer and sell modals recognise it, go back to the form and
  ask the maker to sign again. The error filter keeps that text (up to 600
  characters). `apps/client/src/utils/fee-changed.ts`; `core/exception/redact.ts`.
* **Fee percentages are fixed-decimal.** At most 2 decimals, 0–100, read only
  through `parseFeePercent` (`core/order-shape/fee-percent.ts`, byte-identical
  client copy); fees are integer basis-point arithmetic per unit, rounded down,
  times the quantity. `SERVICE_FEE_RATE` that does not parse stops the API at
  start. A stored creator fee that does not parse makes every new order of that
  collection fail with "misconfigured" (never a float guess). `PUT
  collections/:slug`: creator fee at most 10 %, `''` is a 400 (it used to become
  0), a stored invalid fee with no new value answers "creatorFee must be set
  again". Migration `202612080010` adds `CHECK (creator_fee = round(creator_fee, 2))`
  and **stops with a message** when a row violates it (rows are not rounded).
* **Order identity.** `counter` is the canonical unsigned decimal ≤ 2^256−1.
  `salt` is a uint256 as canonical decimal **or** `0x` + hex: the DTO and the
  database accept 1–64 hex digits, the shape check of a new order requires
  exactly 64 (what the client signs). Not decimal-only, because the client
  signs salt as a 0x 32-byte word. Migration `202612080020` rewrites integer
  spellings of stored counters ("-0", "+0", "007", " 1") to canonical text, then
  adds the CHECKs; a negative or non-numeric stored counter **stops the
  migration** (operator inspects; Seaport could never fill such an order).
  A legacy salt in another spelling is marked `shape_failing` by the sweep
  (hidden, not invalidated) in dry-run. `IS_VERIFY_ORDER` is removed: the
  stated hash is always compared with Seaport's.
* **Query limits on public reads.** `page` 1–10000; free text ≤ 200 characters
  (usernames ≤ 100, `offererUsername` ≤ 64, `currencySymbol` ≤ 32); keyword lists
  ≤ 10 keywords; `tokenIds` ≤ 100; no NUL; a hostile value is a 400
  (`common/validators/query-fields.ts`). Bounds of loaded id lists:
  `HOLDINGS_FILTER_MAX` / `TRAIT_ASSET_IDS_MAX` = 5000, `HELD_CONTRACTS_MAX` = 1000;
  `PUT assets/fetch` at most 500 NFTs per refresh and 4 refreshes at once in the
  whole deployment; `GET explore/assets_old` removed rather than bounded.
  `PUT orders/sync/:chainId/:txHash` applies at most 16 configured-Seaport
  events per request, 2 at a time, and nothing else of the transaction.
* **Seller of an accepted offer.** The `from` of the NFT transfer to the bidder
  in that transaction (decoded with the ABIs), never the payment recipient.
  When no decodable transfer is found: the transaction sender (activity feed
  only; balances are still chain reads). "Unknown" would be the alternative.
* **Contracts must declare ERC-165.** A contract row's standard is what the
  contract declares through ERC-165 (`balanceOf(address)` also answers for an
  ERC-20); contracts without ERC-165 are not imported. Existing rows are not
  re-checked (an operator audit is described in the W1 handoff).
* **Error answers.** Unknown errors from the order routes are answered by
  `publicFailure` as a constant 400 (W2's choice); everywhere else a
  non-HttpException becomes a 500 with a correlation id.
* **Proxy and origin trust.** `THROTTLER_TRUST_PROXY` trusts no proxy when
  unset (T16); production compose sets exactly one hop. A cookie-carrying write
  without Origin / Referer passes only with `Sec-Fetch-Site: same-origin`;
  sibling subdomains (`same-site`) only with `ORIGIN_GUARD_ALLOW_SAME_SITE=true`.
  The session cookie is `Secure` whenever `APP_URL` is https, also with
  `AUTH_LOCAL_COOKIE=true`.
* **SSR visitor address.** The frontend takes the rightmost `X-Forwarded-For`
  entry; it must run behind exactly one reverse proxy and not be reachable
  directly. Reading request headers makes the collection and asset pages render
  per request (their ISR caching of the HTML no longer applies).
* **GET refreshes may rewrite derived rows.** Under a declared `@Refreshes`, a
  GET may delete and rewrite derived rows (best-order cache keys; an imported
  asset's traits and holders), listed one by one in `public-endpoints.spec.ts`
  `REFRESH_DELETES`. `READ_ONLY_GUARD` defaults to `throw` in development and
  tests, `off` in production. (W4 asked for product confirmation of this one.)
* **Job locks.** A run that lost its lock is told to stop (`AbortSignal` /
  `run.check()`), not killed; jobs check between steps. Without Redis the lock
  is per process (single replica). A holder stalled past its TTL may overlap a
  new holder until its next check (no fencing token); the trading hour has no
  unique index.
* **Range finality limits.** History polled before migration 202612080030
  counts as final. A log that vanishes on the second read (a reorg deeper than
  N) makes the range be read again, but what the first read applied is not
  undone (a fill is final; an owner is fixed only if another transfer of that
  asset is in the re-read).
* **Approvals (T13 / T14).** Open offers read for an approval amount are
  shape-checked and bounded; an incomplete read is refused unless the user
  confirms ("Continue anyway"); right before approving the amounts are re-read
  and the approval is never below the current allowance. Two tabs that approve
  at the same moment can still each cover only their own need (no cross-tab lock).

## Other choices made while fixing the findings

Not product questions, recorded so that they are not mistaken for accidents.

* **A failed event is retried with backoff, then parked.** Progress never
  moves past a block with a Seaport event (or NFT transfer) that is neither
  applied nor parked (finding F4). A failing event is retried with exponential
  backoff (1 s, 2 s, … up to `EVENT_POLLER_RETRY_MAX_BACKOFF_MS`, default 60 s);
  after `EVENT_POLLER_MAX_ATTEMPTS` failures (default 20) it is parked in the
  table `poller_dead_letter` with its last error, logged once as `PARKED`, and
  the poller moves on. Operators see it at
  `GET api/v3/orders/event-poller/dead-letters` (or in the table) and re-queue it
  with `UPDATE poller_dead_letter SET status = 'retrying', attempts = 0,
  next_attempt_at = now() WHERE id = …`; the poller then applies it from its
  stored payload and marks it `resolved`. Only a failure **of the handler**
  is an attempt (2026-12-07, finding R13): a failure of the RPC endpoint or
  the network (unreachable, timeout, HTTP 429 / 5xx, a JSON-RPC server error,
  "header not found", a node behind the event's block, a non-revert
  `eth_call` failure; `isTransientError` in `common/utils/poller-retry.ts`) is
  retried with the same capped backoff for as long as it takes, counted in
  `poller_dead_letter.transient_failures`, and never parks the event: an
  outage of any length parks nothing, the poller simply waits for the
  endpoint (visible in the dead-letter list as `retrying` rows with
  `attempts = 0`). A contract revert, a token that can not be imported, a
  bug are handler failures. **Review 2 S17 (implementation consequence):**
  the class is decided by the error's type and origin, never by its text — a
  `TransientError` raised at the RPC boundary (`fromRpc` / `rpcRequest`
  classify the node's answer there by ethers / socket / JSON-RPC codes) or
  for a node behind, or a database connection failure / deadlock; a handler
  error whose message merely contains "timeout" or "429" counts and parks.
  "Waits for the endpoint" is not silent: after
  `EVENT_POLLER_STALL_ALERT_AFTER` (30) transient failures of one event, or
  failed reads of one range, the poller logs `STALLED` at error level on every
  further failure and the dead-letter view shows `stalled: true`; it still
  does not park (parking on time would turn an outage into lost events, S7c;
  `S7d_TransientStallIsReported`). `common/utils/poller-retry.ts`,
  `core/dao/poller-dead-letter-dao.ts`,
  `db/migrations/202612070002_poller_dead_letter.sql`,
  `db/migrations/202612070003_poller_transient_and_filled_wins.sql`. Model:
  `specs/PollerProgress.tla` (`S7_ProgressOnlyPastAppliedOrParked`,
  `S7c_OnlyDeterministicFailuresPark`, `L_TransientOnlyIsApplied`,
  `L_EveryEventAppliedOrParked`; `PollerProgress.outage*.cfg`). Tests:
  `common/utils/poller-retry.spec.ts`, `core/dao/poller-dead-letter-dao.dbtest.ts`,
  e2e `15-operations`, `19-pollers`.
* **Marketplace and creator fees are enforced.** `POST orders` / `orders/bulk`
  reject an order whose consideration does not pay `SERVICE_FEE_RATE` to
  `SERVICE_FEE_ADDRESS`, and the creator fee of every collection in the order
  that has one switched on, in the order's currency. Shares are counted in
  basis points, rounded down. Changing a collection's fee settings drops the
  cached asset / collection API answers, so that the next order is built with
  the new fee.
* **Sign-out only clears the cookie.** `POST auth/web3/sign-out` (a GET until review 2 S5) removes the
  session cookie from the browser; the JWT itself stays valid until it expires
  (`JWT_EXPIRES_IN`, default 4 h). There is no revocation list. Whoever copied
  the token before sign-out can use it until then; shorten `JWT_EXPIRES_IN` if
  that matters.

* **Orders stored before the shape check (2026-12-07, review findings R1/R2).**
  Not a new product decision: an implementation consequence of storing only
  the order shapes the client creates (`core/order-shape/order-shape.ts`,
  invariant S19). Open orders that were stored before the check and fail it
  are moved to `invalidated` (the closed state of decision 2, same edge as T7,
  new trigger T13) by `OrderShapeSweepService`, which runs at every start of
  the API and changes nothing once no open order fails. Their makers relist.
  Fee amounts are not re-checked on stored orders (the configured fees may have
  changed since they were made); everything that protects the fulfiller is.
  **Implementation consequence (review 2 S7):** an irreversible change to
  existing listings must not depend on an upgrade happening to run with the
  right configuration. The sweep is a dry-run by default
  (`ORDER_SHAPE_SWEEP=dry-run`: it logs the count, the share and a sample of
  order hashes with the failing rule); an operator enables it with
  `ORDER_SHAPE_SWEEP=enforce`, and even then it changes nothing when the
  chain has no supported currency configured (every order would fail) or when
  more than `ORDER_SHAPE_SWEEP_MAX_SHARE` (default 0.05) of the open orders
  would be invalidated. Rows stored before the validator existed — no
  `item_index` (written by `createOrder` since migration 202612070004, the
  same change) — are checked with `checkOrderShape(.., { legacy: true })`,
  i.e. without the rules about rounding, item order, start skew, duration,
  maker proceeds and fee policy (`LEGACY_EXEMPT_RULES`). The development
  database was swept before this change and 0 orders were invalidated there.
  Test: dbtest `core/order-shape/order-shape-sweep.service.dbtest.ts`.
* **Fees are a share of one unit's price, rounded down, times the quantity**
  (`feeDue`), in decimal arithmetic (R18: 0.29 % used to become 28 bps). The
  client computes them the same way, and every amount of an order is a
  multiple of its quantity, so every partial fill is exact in Seaport.
* **A new order pays each fee recipient exactly its fee, no tolerance**
  (2026-12-07, review 2 S4). Implementation consequence, not a new product
  decision: the client builds its fee items with the same `feeDue` from the
  same configuration, so exact is what it always signs. More than the fee is
  refused for listings and offers alike: on an offer it is a bait (a "fee"
  that eats the seller's proceeds while the offer ranks by its gross). A
  maker who signed against a fee configuration that changed before posting
  re-signs. Stored orders are not re-checked for fees (see above). The best
  offer of an asset or collection is the one that nets the seller most per
  unit (offered amount minus the order's own fee items,
  `core/order-shape/net-price.ts`), not the highest gross. Also new for new
  orders (same date, S2/S13): an offer's NFT is `consideration[0]`, items come
  in the order the client signs them, every number is a uint256. Rule ids and
  the subset applied to stored orders: `LEGACY_EXEMPT_RULES` in
  `order-shape.ts`. Tests: `order-shape.spec.ts` "review 2",
  dbtest `core/order-shape/net-price.dbtest.ts`.
* **Fulfilment approvals are exact.** Buying or accepting approves exactly the
  ERC-20 amount it spends (G3), not an unlimited allowance. Creating an offer
  approves what the maker's open offers in that currency still need plus the
  new offer (`getOfferApprovalAmount`, sdk/marketplace/offer-approval.ts),
  read from the order book; unlimited only when the maker ticks "Approve
  unlimited" in the make-offer modal (default off). The shape check (S19)
  bounds what any fulfilment can take. **Changed in review 3 (T13 / T14):** a
  fulfilment now approves its spend plus what the fulfiller's open offers in
  that token still need, never less than the current allowance; see
  "Approvals (T13 / T14)" above.

## Review 9 (2026-12-08) — orchestrator defaults, NOT yet confirmed by the product owner

* **Open orders per (maker, NFT, side): at most 20** (`MAX_OPEN_ORDERS_PER_MAKER_ASSET_SIDE`,
  S1). Units of an ERC-1155 token are listed as ONE listing with a quantity
  (partial fills); 20 leaves room for price steps. A `POST orders` / `orders/bulk`
  that would exceed it is refused (400) and stores nothing. Not checked: the sum
  of listed units against the units held (backlog).
* **Side re-derivations inside a poller event are bounded** (S1): 20 orders /
  10 s per event, 120 s per round (env `EVENT_POLLER_SIDE_*`); the rest is
  deferred to the `order-revalidate` retry (no attempt counted). Until a
  deferred listing is re-derived it keeps the state it had (offered if it was);
  the retry re-derives 10 rows per Seaport-poller round. Outside a poller round
  (PUT orders/sync, read paths) nothing changes.
* **An order stored `unfunded` gets its LIST / OFFER activity row on its first
  transition to `active`** (R1), written in the transition's transaction, once
  (no row when the order already has a list / offer / collection_offer row). The
  USD value is the cached rate at that moment, not at creation.
* **ERC-721 owner rows** (S3): a write whose read block is unknown (provider
  data, asset import through the gateway) never replaces an owner read from the
  chain at a known block; the migration keeps the most recently updated of
  duplicate rows (reported, `migration_quarantine`) and the next chain read of
  the token replaces it.


## Review 10 (2026-12-08) — orchestrator defaults, NOT yet confirmed by the product owner

* **A stored owner read above the chain head (shallow reorg).** The block it
  was read at may no longer exist on the canonical chain, and an RPC node
  below it may also simply lag. Decision: every chain read of an ERC-721
  owner is made at or past the stored `owner_read_block` as well; a node
  below it is "behind" (transient: the poller's event is retried and NOT
  marked done in Redis) until the chain is mined past that height again, and
  the read made there is accepted as the newest truth (it replaces the
  stored owner). The event is never silently dropped. Cost: while the chain
  is below the stored block (seconds after a shallow reorg) that token's
  ownership sync waits; a stored block above every head for good (a
  development chain re-forked lower) holds the NFT poller at that event
  (STALLED alert) until an operator clears the row's `owner_read_block`
  (backlog).
* **A burn the NFT poller read itself** is written as the zero address valid
  for the head it read the logs up to, unless a newer read is stored; then
  the owner is read from chain (at or past the stored block) like any other.
  *Superseded by review 11 U1 (below).*
* **The provider wallet refresh deletes only unknown-age rows of its wallet**
  that the provider did not list. A chain-read row is never deleted by a
  provider's absence (a lagging provider keeps showing a token the chain
  says the wallet owns until the next chain read; one the wallet no longer
  owns has been rewritten by the poller to the new owner).
* **An `order-revalidate` row is resolved only up to the block its
  re-derivation was required to read at** (compare-and-set); failure upserts
  never lower the row's block. A newer deferral written during the retry is
  re-derived in a later round.

## Review 11 (2026-12-09) — orchestrator defaults, NOT yet confirmed by the product owner

* **A burn log is applied like any transfer** (U1). A whitelisted contract
  may re-mint a burned id (a bridge, a wrapper), and the log proves only the
  burn's own block. The owner is read (`ownerOf`) at or past the poller's
  head and the stored read block (a revert: the zero address at the block
  read), and every open listing of the token is re-derived from the chain
  (`revalidate`, with the per-event side budget): a listing is invalidated
  only when its maker does not own the token at the block read. No path
  closes listings of a token without such a read. Cost: one `ownerOf` call
  per burn log, and one re-derivation per open listing (the former trusted
  path closed them without reads).


### Ethereum collection preset

The builder preset indexes Fidenza only within the shared Art Blocks contract.
A contract-wide criteria offer could settle for an unrelated project, so a
scoped address accepts only exact token orders. Whole-contract background
imports are disabled there. Existing whitelist entries without a suffix
still limit startup work only. Use a fresh database per preset.

### ERC-1155 freshness (backlog 35)

Apply the existing newer-read rule per holder. Zero is an observation too.
Keep the last block outside the visible ownership rows so a late result cannot
recreate a sold balance. Same-height reorg detection remains backlog 36.

The Ethereum operator selected 14 contracts, full range backfill, local curated
badges and OpenSea as the only external volume reference. A badge indicates
directory membership only. Volume does not affect eligibility or execution.

The operator wants per-token metadata fetched only after a Hard Refresh
action in the NFT UI. In the curated preset the background imports, transfer
poller and ordinary asset reads only collect the on-chain identity, URI and
ownership. They preserve any previously stored metadata. OpenSea market
statistics and directory artwork are separate from individual token metadata.

Curated imports always use RPC for wallet and contract enumeration, even
when optional NFT API credentials are present. This keeps the existing
Hard Refresh rule in effect. As in O5, a matching range observation must
still advance an older or unknown ownership block.

For decision 14, a conflicting range owner must be reconciled at or above
the multicall block when available. A node behind that block cannot resolve
the conflict or advance the range checkpoint.
