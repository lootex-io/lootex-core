# Ethereum starter and marketplace review follow-up

## What changed

- Added an opt-in, isolated Ethereum Compose project and a directory of 25 curated ERC-721 samples. The original default profile remains Soneium. The preset deliberately lists public contract addresses outside application code. The checker pins the shared Art Blocks contract to prevent moving its restriction to a different project.
- Documented clean installation and contributor checks. The quick CI job checks the preset and Compose merge offline. Homepage cards show up to 25 collections. Missing remote media falls back to initials.
- The listing preview is the source of the signed fees. A changed rate or recipient requires another review. The SDK rejects invalid fulfillment batch sizes and empty batches.
- A failed fork run retrieves its Compose logs using the fork block file. Scenario 28 retains its original assertion and reports more dead-letter context. This does not establish the cause of the historic CI failure.

## Invariants and transitions

- S18, S65 and P14. A seed is only an initial import range. An optional project range limits new token imports, transfer handling and item orders. Contract-wide criteria and bulk sync are disabled for scoped collections. See CollectionScope, statechart-order and decisions.
- S31 and S64. A per-holder observation and its ERC-1155 holding now change in one transaction. Zero removes the holding but preserves the observation. Older reads and later undated provider results cannot override a dated read. See HolderBalance and statechart-asset-ownership. Same-height reorganizations remain open (#36).
- The order status machine, confirmation depth and expected TLC violations are unchanged.

## Validation

- See [the run summary](summary.md), [rule probes](prove-rules.md), [gate probes](prove-gates.md) and [model results](tlc.summary.txt).
- [Ethereum RPC reads](ethereum-live.log) at block 26618851 and [local API](ethereum-local.log) cover all 25 samples. Nakamigos and CrypToadz returned no image URL. Public gateways can fail even for nonempty URLs. The initial candidate Clone X returned HTTP 404 for metadata and was replaced with Captainz.
- Local Chromium checked 25 cards at 390 and 1280 pixels with no horizontal overflow. See [screenshots](screenshots/). Frontend lint and types were rerun after the card updates. The new offline CI commands and workflow policy were also checked locally.
- Browser scenario added in flows.spec.ts covers a creator fee change after preview. Legacy live-chain scenario 28 now emits additional diagnostics.
- The first run had an incomplete hash-test mock and one timing failure. See [the first summary](../2026-12-13-ethereum-builders/summary.md). The mock now includes the NFT. No timing threshold changed.

## Limits

No real wallet actions or mainnet trades. The transactional suite uses a Soneium fork. Ethereum bootstraps one sample per project, without a historical backfill or external listings. The collection directory is editorial. Native CryptoPunks and arbitrary Art Blocks tokens are excluded. No complete two-replica soak or hosted GitHub Actions run.
