# Builder README and operations reference

The [README](../../../README.md) introduces the storefront, fork setup, two
network profiles, the first index scan, an API example and customization
points. The [operations guide](../../../docs/operations.md) preserves the
detailed configuration, deployment, verification and maintenance material.
No runtime settings, state transitions, decisions or invariants changed.

## Checks

- [Quick verification](summary.md) passed with `scripts/verify.sh --quick --label builder-readme`.
- Captured the [collection](../../../docs/images/collection.png) and
  [rankings](../../../docs/images/rankings.png) in Chromium from a populated
  local Ethereum storefront at revision 3fe1530. The screenshots show one
  point in time. The preview used a Filebase IPFS gateway and existing token
  metadata. A new install can show fewer images.
- Rendered both Mermaid blocks with Mermaid 11 in Chromium. Checked 75 local
  links, image paths and anchors across the README, operations, Ethereum,
  client and server guides.
- Validated both Compose profiles with `config --quiet` and ran
  `pnpm check:ethereum`. The existing preview passed
  `API_HOST_PORT=32999 pnpm check:ethereum --local`. The example fee endpoint
  and Swagger returned HTTP 200. The example board request returned five
  rows with distinct local and external slugs and the documented counts.

## Scope

For this documentation-only change the full trading suite was skipped.
The examples were checked against the existing local deployment on custom
ports. No new mainnet stack was started and no transaction was signed.
