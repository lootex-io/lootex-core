# Review fixes (R1–R21 of the Fable review, G1–G18 of the Gemini review)

## What changed and why

Two independent reviews found that the marketplace stored, and its client
fulfilled, orders whose shape nobody checked (a malicious offer or listing
drained the counterparty through the product's own code), plus
authentication, public-endpoint, SSRF, SQL-injection, poller and deployment
defects. Work was split by area; every finding has a test that failed before
the fix (see `red-then-green.txt`) except where stated there.

* **Order shape (R1, R2, R6, R7, R14, R15, R18, G3–G6, G13, G16, R11, G18).**
  One pure validator, `apps/server/src/core/order-shape/order-shape.ts`, with a
  byte-identical client copy `apps/client/src/sdk/order/order-shape.ts`
  (a client test fails when they differ). It accepts only what
  `format-order-params.ts` builds: listing = one ERC-721/1155 for one currency
  to the maker + fee recipients; offer = one ERC-20 for one NFT to the maker +
  fee items in the same token ≤ the offer; collection offer = criteria 0.
  Fixed amounts, PARTIAL_OPEN only, zero zone/zoneHash/conduitKey, sane times,
  non-zero maker, every amount a multiple of the quantity, ≤ 3 consideration
  items, category = shape; fees exact (`feeDue`, decimal, per unit × quantity).
  Server: `OrderService.assertOrderShape` (replaces `assertFeesPaid`), nested
  DTO validation (`@ValidateNested`/`@Type`, itemType `@IsIn`), `ParseArrayPipe`
  + `MAX_BULK_ORDERS` (50) + one Seaport per bulk + all-or-nothing shape check;
  Seaport `validate` fallback called from Seaport's own address (R14); items
  stored with their signed position (`item_index`, migration 0004; G13 re-sort
  broke signatures); orders revalidated right after storing and the best
  collection offer before it is shown (R11). Client: `sdk/order/shape-check.ts`
  (`ShapeCheckedOrder` brand; `assertFulfillTransaction` only takes it, checked
  at run time too); `getFulfillerItems`, native value, approvals and the
  purchase / accept-offer amounts derive from the shape (a listing never asks
  for an NFT approval; fulfilment ERC-20 approvals are exact);
  `strictValidateOrders` refuses other shapes; unitsToFill 0 no longer means
  "all"; `checkOrderStatus` `&&`→`||` (G16); `checkBalancesAndApprovals` no
  longer mutates the orders it is about to sign (G5); bulk offers keep their
  category; make-offer uses the asset's creator fee for item offers (G18).
  Existing rows: `OrderShapeSweepService` (API start, idempotent) invalidates
  open orders failing the validator (T13, decisions.md).
* **Auth (R3, R4, R5, G2, G10, G11, R15 body limit, AuthJwtGuard)** — agent B:
  CORS allow-list (`APP_URL`/`CORS_ORIGINS`), origin middleware, SIWE challenge
  keyed by nonce, secrets boot check, 1 MB body, guard fixes; AuthChallenge.tla.
* **Public endpoints and SQL (G1, R8, R10, R16, R17, R20, R21, G7, G9, G15,
  G16 predicates, certification)** — agent C: `@IsIn` + constant table map,
  lint R7, audit of all raw SQL, `public-endpoints.md` + route test, bounded
  sync/imports/rebuilds, clamped limits, collection update hardening.
* **SSRF (R9, G8)** — agent D: `common/safe-fetch`, lint R8.
* **Pollers (R12, R13, G12, G14, G17)** — agent E: transient vs handler errors,
  cancelAllOf by counter + Seaport, reads at the log's block, multi-Seaport
  progress, migration 0003; OrderLifecycle.tla / PollerProgress.tla.
* **Compose (R19, G18 compose part)** — agent F: 127.0.0.1 binds, frontend
  without server secrets, `FRONTEND_RPC_URL`, `docker-compose.prod.yml`.

## Invariants touched (ids from verification/invariants.md)
- S6 (offers revalidated at creation and before being the best collection offer)
- S7, L1 (transient errors never park; PollerProgress model)
- S9 (qualified: well-shaped orders), S10 (+S10b/S10c), S12, S13, S16
- new: S17 (SSRF), S18 (sessions / origins), S19 (fulfiller never pays more
  than shown), S20 (no stored open order fails the shape check), S21 (no
  request data in SQL text; every unguarded write route is listed)

## Transitions / decisions changed
- T1: new guards (shape, one Seaport per bulk), then T9 revalidation once.
- T13 (new): open → invalidated by the shape sweep; same edge as T7, the TLA+
  model only has well-shaped orders so it is unchanged for T13.
- T4/T5: applyCancel retries instead of dropping; CounterIncremented cancels
  only `counter < new` on the emitting Seaport (model: `S8b_CounterCancelsOnlyOlder`).
- decisions.md: shape sweep, exact fees, exact fulfilment approvals (all
  implementation consequences); retry paragraph; decision 16 (imports).

## What I ran (after the last change)
| check | command | result | log |
|---|---|---|---|
| everything | scripts/verify.sh --browser --label review-fixes | passed: lint 258 + 252 files, types, unit 279 server + 113 client, TLC 144 held / 2 expected violations, 14 DB tests, 81 e2e, 3 browser | summary.md |
| rules bite | scripts/prove-rules.sh verification/evidence/2026-12-07-review-fixes/lint-rule-proofs.md | 27 of 27 | lint-rule-proofs.md |
| migrations on the normal stack | docker compose up -d (migrate) | 202612070004 applied to the existing dev DB (0003 was applied earlier the same day); API, pollers, frontend up; startup sweep invalidated 0 orders there | migrate-normal-stack.log |

## What I did NOT run, and why
- The production profile (`docker-compose.prod.yml`) was booted and checked by agent F (redgreen-F section), not by the final verify.
- The exploit file `16x-exploit-before-fix.test.ts.txt` is the pre-fix demonstration; it is not part of the suite (after the fix its first step, the API accepting the order, no longer happens).
- Red runs not seen: C's `order.force-bounds.spec.ts` and most of `18-public-endpoints` (green only); E's e2e 19 (red seen in unit/db/TLC); the sweep dbtest (new behaviour); D's safe-fetch module tests (module new; the caller tests were red).
- e2e 12 F3 was changed: it now waits for its precondition (API shows the seller as owner) because the tx sync no longer blocks on a receipt; the assertions are unchanged.

## For a bug fix: the test failed before the fix
red-then-green.txt (one section per agent).

## Open questions raised (do not resolve here)
- Migration 202612070003 disables the status trigger for one UPDATE inside its
  transaction to move wrongly `cancelled` rows to `filled` (decision 6). Needs
  an owner's OK as a one-off data repair.
- Offer creation still approves an unlimited WETH allowance (standing offers
  must stay payable); only fulfilment approvals are exact.
