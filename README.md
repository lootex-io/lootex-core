# Lootex Core

[繁體中文](README.CHINESE.md) · [Quick start](#quick-start) · [Architecture](#architecture) · [Customize your fork](#customize-your-fork) · [Operations](docs/operations.md)

Build a single-chain NFT marketplace with your own storefront, collection index and order book.
Lootex Core includes a Next.js storefront, a TypeScript SDK and a NestJS API. Users sign orders
with their wallets and settle trades directly on **Seaport 1.6**.

![Azuki on the Ethereum storefront showing collection statistics, filters and six NFT cards](docs/images/collection.png)

The Ethereum preset includes **14 curated projects**. Browse without a wallet, or
connect one to list NFTs, buy several items, fill part of an ERC-1155 listing and make
or accept offers. Each deployment starts with its own empty order book. Indexing a
collection makes it visible, and sellers supply the listings.

## Quick start

You need **Git** and **Docker with Compose 2.24.4 or newer**. Docker installs the app
dependencies, runs database migrations and starts both indexers.

[Fork Lootex Core](https://github.com/lootex-io/lootex-core/fork) on GitHub, then replace
`YOUR-USERNAME` with the owner of your fork. Keep the full Git history for upgrade tests.

```sh
git clone https://github.com/YOUR-USERNAME/lootex-core.git
cd lootex-core
git remote add upstream https://github.com/lootex-io/lootex-core.git
```

### Choose a network

Use **one** of these options per deployment. Both storefront presets connect to mainnet.
For practice trades with test funds, use the [isolated Anvil fork](e2e/README.md).

**Ethereum** · To run the marketplace shown above, start the [curated preset](docs/ethereum.md).

```sh
docker compose -p lootex-ethereum -f docker-compose.yml -f docker-compose.ethereum.yml up -d
```

**Soneium** · For the default single-collection example, start the base stack.

```sh
docker compose up -d
```

The first build takes several minutes. Open [Collections](http://localhost:3000/collections)
or the [development API explorer](http://localhost:2999/api/doc). To check that the API is
ready, run the following from the host and look for a JSON fee response.

```sh
curl -fsS http://localhost:2999/api/v3/orders/platform-fee
```

Both examples use the same host ports. To run them together, use [separate ports and
Compose projects](docs/ethereum.md#configuration-and-checks). Keep each chain's database
and Redis volumes separate.

### Follow the first import

![Ethereum collections ranked by daily trading volume, with sales, owners and indexed token counts](docs/images/rankings.png)

The Ethereum indexer imports one sample per project, then scans the configured ID ranges.
Open **Indexing status** under the rankings to follow progress. Expand the status on a
collection page to compare scanned IDs, indexed tokens and image URLs.

- **Volume and sales** come from OpenSea. A dash means the statistic is unavailable.
  Blue checks indicate membership in your local directory.
- **Indexed** counts local assets. The scan can finish before cards have artwork.
  Select **Hard Refresh** on a token to fetch its metadata. **Retry image** reloads an
  existing image URL.
- **Slow imports** can indicate public RPC rate limits. Check the NFT poller logs below.
  The Ethereum guide covers [RPC overrides](docs/ethereum.md#configuration-and-checks)
  and [IPFS gateways](docs/ethereum.md#import-behavior).

```sh
docker compose -p lootex-ethereum -f docker-compose.yml -f docker-compose.ethereum.yml logs --tail 50 event-poller-nft-transfer
```

## Architecture

The API and [two pollers](docs/operations.md#what-runs) share PostgreSQL. The Seaport
poller tracks fills and cancellations. The NFT poller indexes transfers and updates
holdings. One Redis instance holds queues, locks and sign-in challenges. A second
Redis instance caches responses that can be discarded.

```mermaid
flowchart TB
    subgraph Server[" "]
        Events["Seaport poller"]
        API["NestJS API"]
        NFTs["NFT transfer poller"]
    end
    UI["Next.js storefront + SDK"] -->|Sign orders| W["Wallet"]
    UI -->|Browse and post orders| API
    OS["OpenSea · optional"] -.->|Market data| API
    W -->|Settle| Chain["Seaport 1.6 + NFTs"]
    Server -->|Read via RPC| Chain
    Server --> DB[("PostgreSQL")]
    Server --> R[("Redis · state")]
    Server --> C[("Redis · cache")]
    classDef client fill:#ffedf4,stroke:#eb4789,color:#5c1031
    classDef data fill:#edf6ff,stroke:#6594c6,color:#113760
    classDef service fill:#fff,stroke:#9398a1,color:#20293a
    class UI,W client
    class DB,R,C data
    class Events,NFTs,API,OS,Chain service
    style Server fill:#f6f7f9,stroke:#c7cdd5,color:#303745
```

### From listing to sale

A listing is a signed order stored off chain. The buyer submits the settlement transaction
from their wallet. The server checks the resulting chain state before updating the order book.

```mermaid
sequenceDiagram
    participant S as Seller
    participant M as Marketplace
    participant B as Buyer
    participant C as Chain
    S->>M: Submit signed listing
    M->>C: Check ownership and approvals
    M->>M: Validate and store order
    B->>M: Request listing
    M-->>B: Return signed order
    B->>C: Fulfill via Seaport
    C-->>B: Transaction receipt
    M->>C: Poll for fills and transfers
    C-->>M: Events and updated balances
    M->>M: Update orders and holdings
```

The [order state service](apps/server/src/core/order-state/) is the sole writer of order
status. The [statechart](verification/statechart-order.md) describes partial fills,
cancellations and orders that become fillable again.

## Customize your fork

For a first change, replace [`logo.svg`](apps/client/public/logo.svg) with your own SVG
and reload the development storefront. The [header](apps/client/src/app/%28header%29.tsx)
shows the configured name as text when you set a custom `APP_NAME` in your
[local server override](docs/operations.md#quick-start) and rerun your Compose command.

To build your own collection page, try the same read-only request as the Ethereum
[rankings component](apps/client/src/features/collections/indexing.tsx).

```sh
curl -fsS 'http://localhost:2999/api/v3/collections/trading-board?chainId=1&timeRange=one_day&isAllCollection=true&page=1&limit=5'
```

Each entry in `tradingBoard` has a local `slug` for `/collections/{slug}`.
Use `indexing.indexed` for the local token count and `imageCount` for stored image URLs.
The separate `openSeaSlug` identifies the project on OpenSea.

| I want to… | Start here |
| --- | --- |
| Change the name, links and layout | [Brand settings](apps/client/src/lib/config.ts) · [Collection browser](apps/client/src/features/collection-browser/) |
| Pick my own collections | [Ethereum preset](docker-compose.ethereum.yml) · [Contract directory and ranges](docs/ethereum.md#ethereum-directory) |
| Build a different frontend | [SDK initialization](apps/client/src/lib/lootex.ts) · [SDK exports](apps/client/src/sdk/exports/) · [API routes](apps/server/src/api/v3/) |
| Set marketplace fees | [Fee settings](docs/operations.md#fees-creator-fees-whitelist) · [Seller preview](apps/client/src/features/sell/sell-modal.tsx) |
| Index another chain | [Chain configuration](docs/operations.md#changing-the-chain) · [Database migrations](db/migrations/) |
| Change how orders or transfers are processed | [Pollers](apps/server/src/microservice/) · [Ownership rules](verification/statechart-asset-ownership.md) · [Invariants](verification/invariants.md) |

For a custom Ethereum directory, keep `NFT_POLLER_WHITELIST_ETH` and `NFT_CURATED_PROJECTS`
in sync. The first defines contracts and inclusive ID ranges. The second supplies names,
OpenSea slugs and sample IDs. Preserve the project boundaries on shared Art Blocks contracts.
The [preset check](scripts/check-ethereum.mjs) tests the bundled 14 projects, so update its
expectations and the directory together when changing membership.

## Verify your changes

With **Node.js 22** and **pnpm 9**, run these checks from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm check:ethereum
pnpm verify:quick
```

For changes to the SDK, order or asset state, pollers or migrations, run the full suite
with Docker running and a reachable Soneium RPC. Allow about an hour.

```sh
pnpm exec playwright install chromium
scripts/verify.sh --browser --label my-change
```

Results go to `verification/evidence/<date>-my-change/summary.md`.
See [Contributing](CONTRIBUTING.md) for the review checklist and [Operations](docs/operations.md#production)
for the production deployment profile. Keep credentials out of Git and browser configuration.

[Client guide](apps/client/README.md) · [Server guide](apps/server/README.md) · [Configuration reference](docs/operations.md#configuration-reference) · [Apache 2.0 license](LICENSE)
