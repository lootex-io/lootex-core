# Ethereum directory, complete ID scan and explicit NFT metadata

## Outcome

The operator selected 14 curated projects, blue checks for this local allowlist,
OpenSea volume as the only external market reference, full backfill and
explicit UI-triggered token metadata. See [the directory and commands](../../../docs/ethereum.md).
The opt-in Ethereum project uses its own volumes. Existing Soneium defaults
and the previous preview database were retained.

At 18:27 Taipei time on 13 December 2026 the preview had visited 167,059
candidate IDs across 14 ranges with zero chunks pending. PostgreSQL had
149,767 unique (contract, token) pairs and 149,767 distinct assets with a
holding. There were no unresolved poller dead letters. Counts will change
as transfers arrive. Candidate IDs include burned, unminted and unwrapped
tokens. These are index counts, not an independent audit of supply.

## Invariants and transitions

- P14, S29 and S31. Independent 50-ID chunks reuse the existing owner write
  and range checkpoint under a renewable lock. An unsuccessful import keeps
  its chunk incomplete. A scan marker never permits skipping a retry. Both
  range and scan markers are excluded from observed chain height.
- S18 and S65. The scoped Fidenza and Chromie Squiggle contracts disallow
  whole-contract offers. Wrapped CryptoPunks represents ERC-721 wrappers.
- See [ownership transitions](../../statechart-asset-ownership.md),
  [order transitions](../../statechart-order.md), [decisions](../../decisions.md)
  and [the earlier branch changes](../2026-12-13-ethereum-final/change.md).
  CollectionScope and HolderBalance were checked in the complete run.
  The chunk scheduler and external service availability are outside those models.
- Background imports and the live transfer path in the Ethereum preset keep
  on-chain identity, owner and URI without dereferencing the URI. Previously
  loaded metadata is retained. Only the per-token Hard Refresh action requests
  new metadata. Existing throttling, address restrictions and safe-fetch apply.
  The final 1,669 stored image URLs predate the UI-only switch. No token
  created after 06:46 UTC had a populated image URL at the final check.

## What was tested

- [All 20 stages](summary.md) using scripts/verify.sh --browser --label ui-refresh,
  [rule proofs](prove-rules.md), [gate probes](prove-gates.md), [TLC](tlc.summary.txt),
  [upgrade](upgrade-test.log) and [browser flows](browser.log).
  The previous run lost a frontend connection during scenario 11. The fresh
  full run passed all four scenario 11 cases and all nine scenario 28 cases.
- [Regression](red-then-green.txt) for a Fidenza token ID blocking the transfer
  checkpoint, reproduced on Postgres and corrected. New tests cover the
  directory sort, incomplete chunks, and single and batch metadata gating.
- [Pinned Ethereum samples](ethereum-live.log) and [post-backfill local API](ethereum-local.log).
  A Chromium read-only check at 1280 and 390 pixels confirmed all 14 badges,
  full progress indicators, Fidenza 999 and no metadata sync on navigation.
  Desktop 1d, 7d and 30d each displayed 14 rows in descending ETH volume.
  The first cold-page text wait timed out. A fresh check using the actual
  progress elements passed at both widths. See [screenshots](screenshots/).
- [Hard Refresh interaction](refresh-browser.log) used mocked sync responses.
  No live per-token refresh or Ethereum wallet action was performed.
  OpenSea data is refreshed in the background and can be absent on a cold
  load or when the upstream is unavailable. Missing observations rank last.
  Transactional flows ran on the Soneium fork. No hosted CI or publication.
