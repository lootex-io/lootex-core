# Marketplace storefront

Start a [local stack](../../README.md#choose-a-network) from the repository root.
Use the [Ethereum directory](../../docs/ethereum.md) for sample assets.
The development frontend runs on port 3000. Compose forwards public chain
settings and the app name from the server profile.

| Task | Entry point |
|---|---|
| Change navigation, footer and logo | [Brand config](src/lib/config.ts) |
| Connect a custom UI | [API and SDK initialization](src/lib/lootex.ts) |
| Read collections | [Collection endpoints](src/sdk/api/endpoints/collection.ts) |
| Review a seller payout | [Sell modal](src/features/sell/sell-modal.tsx) |
| Build transactions | [Marketplace SDK](src/sdk/marketplace/marketplace.ts) |

The SDK currently lives inside the client workspace. Start from
`src/sdk/exports`. Use `buyListings` and `acceptOffers` with the displayed
trade intent. Keep provider credentials out of browser configuration.
Run `pnpm --filter @lootex-core/client test` from the repository root.
