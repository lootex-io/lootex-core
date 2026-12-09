# W2 handoff requests (review 4)

Shared pieces W2 added (use them, do not copy them):

- `apps/server/src/core/order-shape/order-shape.ts` (and the byte-identical client copy
  `apps/client/src/sdk/order/order-shape.ts`):
  - `isUsableFeeRecipient(value): value is string` — a 20-byte hex address (any case, checksum not
    checked) that is not the zero address. THE predicate for fee recipients (U2 / B8).
  - `CREATOR_FEE_MAX_BPS` (= 1000n, 10 %).
  - `creatorFeeRule({ isCreatorFee, creatorFee, creatorFeeAddress })`: `null` = no creator fee
    (switched off, 0 / missing percent, or recipient not usable → DISABLED); throws
    `FeePercentError` when on with a usable recipient and a percent that is not canonical 0–10
    (fail closed); else `{ recipient (lower-case), percent (canonical) }`.
- `apps/server/src/core/dao/token-match.ts`: `tokenForms(address)` ([lower, checksum]),
  `SOA_TOKEN_MATCH_SQL` + `tokenMatchReplacements(address)` — compare `seaport_order_asset.token`
  in both stored forms (indexed; right before and after W4's lower-casing).
- `apps/server/src/common/validators/query-bool.pipe.ts`: `QueryBoolPipe` for a raw boolean
  `@Query('x')`; `query-bool.pipe.spec.ts` fails for any controller's raw boolean `@Query` without it.

## To W5 (client)

1. `apps/client/src/sdk/order/helpers.ts` `getCreatorFees`: replace the hand-written gate with
   `creatorFeeRule` from `./order-shape` (same rule as the server's shape context):
   `const rule = creatorFeeRule(info)` → `rule ? [{ percentage: Number(rule.percent), recipient: getAddress(rule.recipient) }] : []`.
   On `FeePercentError` do NOT silently return `[]` (that builds an order the server refuses
   with "creator fee is misconfigured"): surface "this collection's creator fee is misconfigured;
   orders cannot be created" (fail closed). Note: `isCreatorFee` null/undefined counts as ON in
   `creatorFeeRule` (only `=== false` switches off), which is the current client behaviour.
   `getPlatformFees` and the collection-settings dialog: use `isUsableFeeRecipient` for the
   recipient check. Test: an `isCreatorFee: true, creatorFee: '5', creatorFeeAddress: zeroAddress`
   collection yields `[]` and the built order passes `checkOrderShape` with the server context.
2. `apps/client/src/sdk/api/endpoints/order.ts` `VerifyListingOrdersResponse.certification.debug`:
   remove the field (U1: the server no longer sends `debug`). Type-only; nothing reads it.

## To W6 (DTOs)

3. `apps/server/src/api/v3/order/order.dto.ts` `DisableOrdersDTO.contractAddress` (~line 693):
   `@IsString()` only → add `@IsEthereumAddress()` (keep `@IsOptional()`). The service now answers
   400 for a non-address (`disableOrder`), but the DTO is where it belongs. Test: the DTO rejects
   `contractAddress: 'abc'`.

## To W3

4. `apps/server/src/api/v3/collection/collection.controller.ts` PUT collections/:slug (~252-266):
   use `CREATOR_FEE_MAX_BPS` from `@/core/order-shape/order-shape` instead of the local constant
   (~line 79), and replace `isCreatorFee && feeBps > 0n && !creatorFeeAddress` with
   `isCreatorFee && feeBps > 0n && !isUsableFeeRecipient(creatorFeeAddress)` (400
   "creatorFeeAddress must be a non-zero address"); also refuse a body `creatorFeeAddress` that is
   given, non-empty and not usable. Test: PUT with `0x000…0` → 400.
5. FYI offerable guard (`core/dao/offerable-order.spec.ts`): after W2's changes the only offender
   left is `core/order-state/order-state.service.ts:260` (W7's file).

## To W8

6. Boot check of `SERVICE_FEE_ADDRESS` when `SERVICE_FEE_RATE > 0`: `isUsableFeeRecipient` from
   `@/core/order-shape/order-shape`. (`checkFees` now skips a marketplace fee whose recipient is not
   usable = fee disabled, so without the boot check a zero address silently disables the fee.)

## To W7

7. `core/order-state/order-state.service.ts:260` (UPDATE collections … best_collection_offer_order_id
   = (SELECT so.id … WHERE … so.status …)): hand-written status filter flagged by W3's offerable
   guard; use `OFFERABLE_SO_SQL` (and, U13, `SOA_TOKEN_MATCH_SQL` + `tokenMatchReplacements` if it
   compares the token).

## To W4

8. Order of migrations vs. my reads: my token comparisons (`token-match.ts`) accept both the
   lower-case and the checksummed form, so they are right before and after your lower-casing
   migration; after it, the checksummed branch matches nothing and is harmless. Please do not make
   the CHECK reject the lower-case form of `seaport_order_asset.token` (POST orders stores what the
   client posts; the lower-casing on write in `OrderService.createOrder` is mine if you want it —
   tell me / the coordinator).
