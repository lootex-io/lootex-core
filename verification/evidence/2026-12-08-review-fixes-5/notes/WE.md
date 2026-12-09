# WE notes (review-fixes-5)

Scope: GAP1(b) collection-controls browser flow, V15, V20, orchestrator defaults (a) cheaper-price-no-ack, (b) ERC-1155 transfer quantity.
R5 = /private/tmp/claude-501/-Users-dtsneg-orca-workspaces-lootex-core/4198079c-ba17-47af-9628-9f56ec8c7a0a/scratchpad/r5

## GAP 1(b) / V3 browser flow
- real? yes (V3): priceMin=0.5 -> 400 seen in the browser.
- New flow: e2e/browser/collection-controls.spec.ts (one test; steps: Min 0.5, Max 1.5 (+reload of the ?search= URL, "Clear all"), each of the 4 sorts (the price sorts also check the order of seeded listings #42 0.6 < #45 1.2 < #49 3), status Buy Now / All, a trait checkbox (first trait from the API), search (no match -> "0 results", a real keyword, cleared), infinite scroll to the last page (all cards, no duplicates). Every step waits for its explore/assets request and asserts 2xx + cards rendered; the whole flow fails if ANY response from the frontend or API origin is >= 400 (page.on('response') status guard, in addition to the existing response-guard for disclosed internals). Steps are collected so one run reports every broken control.
- Seeds listings with the harness `list` on token ids 42, 45, 49 (no other scenario/flow uses them); cancels them at the end.
- asset-card.tsx: data-testid="asset-card" + data-token-id (for the flow).
- RED (stack C, before WD's V3 fix): $R5/red/GAP1b-red.txt. What the first run found:
  - priceMin=0.5 -> 400 (V3) and priceMax=1.5 -> 400 (same validator).
  - Everything else passed: the 4 sorts, status Buy Now/All, trait filter, search (incl. no match), infinite scroll (pages 2, 3). No other 4xx/5xx from frontend or API.
  - Page errors in the dev frontend ("Loading chunk app/layout failed", "Invalid or unexpected token", a hydration error): next dev recompiling while workers edit the shared tree; transient, not a product finding.
  - (In that run step 2 also timed out only because its matcher required priceMin in the same URL after step 1's reset; it now needs priceMax only.)
- GREEN: the V3 fix (explore.dto.ts @QueryPrice) was in the tree before WD's notes said so; I ran `rebuild` on stack C (priceMin=0.5 -> 200) and the flow passed: $R5/red/GAP1b-green.txt.
- Flake found and fixed in my flow during the full-suite run: selecting "Price low to high" right after "Clear all" is the same query as the default (React Query key unchanged -> no request to wait for); the sorts are now ordered so each differs from the previous one. Two consecutive reruns + the full suite passed after that.

## V15 ERC-1155 purchase default quantity / unit price label / cart total
- real? yes: clampPurchaseQuantity(undefined, available) returned `available` (modal pre-filled every unit); the input showed `available`; cart total was a float sum rounded to 1e-7 (0.00000001 x 2 -> 0).
- red: client unit tests, $R5/red/V15-red.txt (quantity.test.ts default -> 7n not 1n; checkout.test.ts cartTotals inexact / missing DEFAULT_PURCHASE_UNITS). green: $R5/red/V15-green.txt.
- fix:
  - features/purchase/quantity.ts: DEFAULT_PURCHASE_UNITS = 1n; clampPurchaseQuantity(undefined) -> 1.
  - features/purchase/purchase-modal.tsx: quantity input shows order.unitsToFill (1) instead of `available` ("max N" button still there).
  - features/cart/checkout.ts: cartTotals = exact Σ quantity × unit price (Fraction), a line without quantity counts DEFAULT_PURCHASE_UNITS (the same constant the modal uses); features/cart/cart.tsx uses it.
  - "/ unit" label: components/data-cells.tsx PriceCell `perUnit` prop (tooltip "per unit"); PurchaseButton `perUnit`; used for ERC-1155 (isErc1155Asset) on asset-card.tsx, nft-columns.tsx, cart lines, asset price box. Owner's view of a card / list row now shows the per-unit price (perPrice) too, it showed the listing's total `price`.
- tests: quantity.test.ts (edited, see below), checkout.test.ts (3 new), browser flow review5-trade-defaults.spec.ts "V15" (modal starts at 1, "You will pay" 0.001 not 0.05, price box "/ unit", buys 1 unit, order book shows 49 left) — passed on stack C; written after the fix, NOT seen red in the browser.

## V20 creator-fee dialog
- real? yes (confirmed): in the new browser flow the old request (GET values + fee, with a stored http:// logo) is answered 400 "logoImageUrl must be an https: or ipfs: URL".
- red: client unit test creator-fee-form.test.ts "V20" (body contained bannerImageUrl/logoImageUrl/name/...), $R5/red/V20-red.txt; green $R5/red/V20-green.txt.
- fix: features/collection-browser/creator-fee-form.ts `creatorFeeUpdate(collection, settings)` returns only slug (path) + isCreatorFee, creatorFee, creatorFeeAddress (typed, so nothing else can be added silently); creator-fee-dialog.tsx uses it and no longer GETs the collection first. Server keeps fields the body does not carry (collection.controller.ts, checked, unchanged).
- browser flow review5-trade-defaults.spec.ts "V20": sets the collection's logo_image_url to http://legacy.example/logo.png via SQL, shows the old-style PUT is 400, saves 2% through the dialog, asserts the PUT body keys are exactly the 3 fee fields, the fee is saved, the logo untouched; restores fee off and the logo (NULL). Passed on stack C (after the fix).

## Default (a): cheaper price needs no explicit acceptance (orchestrator default, NOT yet confirmed by product owner)
- red: $R5/red/DEFAULT-a-cheaper-red.txt (trade-intent-shown.test.ts new + edited; offer-intents.test.ts new).
- fix:
  - sdk/order/trade-intent.ts priceDifference(): result gets `needsAcceptance` — false only for a change in the user's favour in the same currency (listing now cheaper; offer now higher); other currency / unreadable shown price / worse -> true. assertTradeIntents unchanged (SDK still refuses any price other than the one the intent carries).
  - features/purchase/purchase-steps.ts seenPriceChanges(changed, accepted): accepted ∪ cheaper lines; the modal passes it to purchaseIntents, so a cheaper line goes to the SDK with the checked price it SHOWED.
  - purchase-modal.tsx: pendingChanges only for needsAcceptance; new info alert "The price dropped since you clicked" (#id: shown X, now Y each — you pay the new price), Continue enabled.
  - accept-offer-modal.tsx: same for offers ("The offer went up since you clicked"); a lower offer still needs "Accept new price".
- B7 flow (b7-list-changes.spec.ts): NOT changed. Its case 3 is a dearer price (shown 0.001, charges 0.03) and still needs acceptance under the default. The cheaper case is a new flow: review5-trade-defaults.spec.ts "(a)" (list shows 0.002 for a 0.001 listing; dropped alert with both prices, no "Accept new price", Continue enabled, bought at 0.001) — passed on stack C (after the fix).

## Default (b): ERC-1155 transfer quantity (orchestrator default, NOT yet confirmed by product owner)
- red: $R5/red/DEFAULT-b-transfer-qty-red.txt (b11-batch-transfer.test.ts new tests: single safeTransferFrom always sent 1n; bulk items amount 1n; more than held not refused; transfer-amounts.test.ts missing module).
- fix:
  - sdk/asset/batch-transfer.ts: `amounts?: bigint[]` (parallel to assets, default 1 each); checked: >= 1, ERC-721 exactly 1, ERC-1155 <= balanceOf(from, id) read on chain (refused otherwise); used in safeTransferFrom value and in the bulkTransfer items; BatchTransferAction carries `amounts`. NOTE: sdk/asset/** is not in my listed areas; the brief's task 4(b) ("the server/SDK path for transfer must send that amount") needs it and no other worker lists it — coordinator please confirm.
  - features/transfer/transfer-amounts.ts (new): typed quantities -> amounts, default 1, clamped to [1, held], ERC-721 always 1.
  - features/transfer/transfer-modal.tsx: per ERC-1155 item a "Quantity of #id" field (default 1, "max N" button from the on-chain balance, clamped on blur), amounts passed to batchTransfer.
  - server: nothing to change — a transfer is a plain on-chain tx; the NFT poller applies TransferSingle/Batch values (the new flow checks the API shows the recipient as a holder afterwards).
- browser flow review5-trade-defaults.spec.ts "(b)": anvil account 9 (unused elsewhere) gets 5 fresh units; user page, select card, Transfer: field shows 1, "max 5", 9 -> clamped to 5, 3 typed; transfers 3 to buyer; on chain holder 2, buyer +3; API lists the buyer as a holder. First run: card not found on the user page (ownership not yet indexed when the page loaded); added a waitFor on the API owners before opening the page; second run passed.

## H7 (WG handoff, decision 49): creator-fee form deny-list (coordinator request)
- red: creator-fee-form.test.ts "decision 49" ($R5/red/H7-red.txt: WETH / Seaport / collection contract accepted as recipient); green $R5/red/H7-green.txt.
- fix: sdk/exports/order.ts exports deniedFeeRecipient + type FeeRecipientDenyList (from order-shape.ts); creator-fee-form.ts creatorFeeForm(input, deny = {}) -> recipientError "This address is <reason>; a fee sent there is lost." when a usable recipient is on the list; creator-fee-dialog.tsx passes { exchanges: [SEAPORT_ADDRESS], currencies: lib/tokens addresses (native + WETH), collectionContract: collection.contractAddress }. The server's list stays the authority.

## Existing tests edited (and why)
- apps/client/src/features/purchase/quantity.test.ts: "buys everything available when nothing was requested" (asserted the hazardous V15 default 7n) -> "buys one unit when nothing was requested" (1n).
- apps/client/src/sdk/order/trade-intent-shown.test.ts: the toEqual of a priceDifference result now includes `needsAcceptance: true` (new field; that case is a dearer price).
- Existing browser flows (b7-list-changes, flows.spec): not edited.

## Files changed
apps/client/src/components/data-cells.tsx; features/purchase/{quantity.ts,purchase-modal.tsx,purchase-button.tsx,purchase-steps.ts,quantity.test.ts}; features/cart/{checkout.ts,cart.tsx,checkout.test.ts}; features/collection-browser/{asset-card.tsx,nft-columns.tsx,creator-fee-dialog.tsx,creator-fee-form.ts,creator-fee-form.test.ts}; features/asset/price-box.tsx; features/accept-offer/{accept-offer-modal.tsx,offer-intents.test.ts}; features/transfer/{transfer-modal.tsx,transfer-amounts.ts (new),transfer-amounts.test.ts (new)}; sdk/order/{trade-intent.ts,trade-intent-shown.test.ts}; sdk/asset/{batch-transfer.ts,b11-batch-transfer.test.ts} (outside listed areas, see above); e2e/browser/{collection-controls.spec.ts,review5-trade-defaults.spec.ts} (new).

## Product-owner questions (new)
- (a) and (b) are orchestrator defaults, NOT yet confirmed by the product owner (as briefed).
- Should the cheaper-price rule also apply when the shown price was in another currency symbol but the same token? (Implemented: no — another currency always needs acceptance.)

## Dependencies / migrations / env vars: none.

## Checks run (client)
- client unit tests: 401/401 passed (final run; an earlier run had an architecture.test.ts failure from WG's gap2 test file, gone by the final run).
- client lint (biome): clean. client check-types: clean.
- Full browser suite on stack C (all 10 flows incl. b7 and flows.spec a-d, plus my collection-controls and review5-trade-defaults x4): 10 passed, $R5/red/WE-browser-full-green.txt. Screenshots: $R5/tmp-WE/shots-full/ (41 files).
- Not run: server tests (I changed no server file), pnpm verify.

STATUS: DONE
