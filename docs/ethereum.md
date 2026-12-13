# Ethereum mainnet starter

This preset indexes 14 curated projects. Blue checks indicate local directory membership.
Run it in a fresh project with its own database, Redis and dependency volumes.
Keep those volumes separate from Soneium even when upgrading an existing installation.

```sh
docker compose -p lootex-ethereum -f docker-compose.yml -f docker-compose.ethereum.yml up -d
curl -fsS http://localhost:2999/api/v3/orders/platform-fee
```

Open [the storefront](http://localhost:3000), then [collections](http://localhost:3000/collections).
First startup installs packages and builds the server. Use the same Compose
command with `ps -a` or `logs -f event-poller-nft-transfer` to track progress.
Use `down` to stop while preserving data. If running both networks on one
host, export distinct `FRONTEND_HOST_PORT`, `API_HOST_PORT`, `POSTGRES_HOST_PORT`
and `REDIS_HOST_PORT` before startup.

**This connects to real Ethereum.** Browsing requires no wallet. Signed orders,
approvals and trades involve real assets. For practice use the [local fork](../e2e/README.md).
The order book starts empty. It does not mirror listings from other marketplaces.

## Import behavior

[The preset](../docker-compose.ethereum.yml) first imports one sample per project,
then rotates through all **167,059 candidate token IDs** in chunks of up to 50.
Two chunks can run at once. The transfer poller runs independently. Use a
dedicated Ethereum RPC for sustained use. Public endpoints can throttle or
refuse requests. Keeping the Docker services running allows the scan to proceed.

Open **Indexing status** under the rankings or expand the status below a
project's market stats to compare indexed NFTs with scanned IDs. Counts refresh about every 20 seconds. The project header also shows
the last scan time and transfer checkpoint. Scan progress only advances when
a chunk finishes. Burns, unminted IDs and unwrapped punks make the two counts
different. The index reads on-chain ownership and token URIs without downloading
per-token metadata. A token can appear with only its ID.

**No preview yet** means no image URL is stored. Select **Hard Refresh**
on that card or below the artwork in the token detail view to fetch metadata. Opening, reloading or scrolling the page
does not trigger the request. A failed refresh keeps the previous data.
The API rate-limits refreshes per token. The collection covers and rankings
are separate, cached OpenSea directory data. The curated profile uses RPC for
wallet and contract imports even if optional NFT API credentials are present.
A token with a confirmed owner can be indexed without a working token URI.

**Image unavailable** means the browser could not display a stored URL.
**Retry image** retries only the file. The default image loader retries a
public ipfs.io content path once through the same Pinata gateway used by the
server. Public gateways can rate limit image requests. Set
`NEXT_PUBLIC_IPFS_GATEWAY` to your public HTTPS gateway base ending in `/ipfs`
when starting Compose for sustained traffic. Never put credentials in that
value. The configured gateway also handles stored ipfs.io URLs. Image counts
measure URL coverage, not successful responses. At equal prices the default
curated grid shows tokens with image URLs first.

A failed import keeps the checkpoint before the first failed token in that
chunk. Later chunks still run. Incomplete chunks are retried on restart and
after a full pass plus a 15 minute pause. Preserve PostgreSQL volumes to resume.
If progress stops, check `docker compose -p lootex-eth-curated -f docker-compose.yml -f docker-compose.ethereum.yml logs --tail 50 event-poller-nft-transfer`
using the same project name as startup. Changing a whitelist does not remove
historical records or revoke existing signatures. Use fresh volumes for a new directory.

- Wrapped CryptoPunks covers ERC-721 wrappers only. Native Punks use a different exchange.
- Fidenza and Chromie Squiggle share their respective contracts with other Art Blocks projects.
  Keep both `@FIRST-LAST` restrictions. Contract-wide offers and imports are disabled for these contracts.
- The homepage ranks by OpenSea 24h ETH volume. The board also offers 7d and 30d. Choose Sales to rank by trade count.
  [OpenSea collection stats](https://docs.opensea.io/reference/get_collection_stats)
  refresh in the background on demand, usually every five minutes. Missing or
  expired observations (one hour) sort last and show a dash. No other market
  is substituted. Current public access can be rate limited. OpenSea does not
  supply the order book, signing terms or ownership.

## Ethereum directory

| OpenSea project | Ethereum contract | Inclusive IDs | Sample |
|---|---|---:|---:|
| [Wrapped CryptoPunks](https://opensea.io/collection/wrapped-cryptopunks) | `0xb7f7f6c52f2e2fdb1963eab30438024864c313f6` | 0–9999 | 4900 |
| [Bored Ape Yacht Club](https://opensea.io/collection/boredapeyachtclub) | `0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d` | 0–9999 | 1 |
| [Azuki](https://opensea.io/collection/azuki) | `0xed5af388653567af2f388e6224dc7c4b3241c544` | 0–9999 | 1 |
| [Pudgy Penguins](https://opensea.io/collection/pudgypenguins) | `0xbd3531da5cf5857e7cfaa92426877b022e612cf8` | 0–8887 | 1 |
| [Doodles](https://opensea.io/collection/doodles-official) | `0x8a90cab2b38dba80c64b7734e58ee1db38b8992e` | 0–9999 | 1 |
| [Cool Cats](https://opensea.io/collection/cool-cats-nft) | `0x1a92f7381b9f03921564a437210bb9396471050c` | 0–9999 | 1 |
| [BEANZ Official](https://opensea.io/collection/beanzofficial) | `0x306b1ea3ecdf94ab739f1910bbda052ed4a9f949` | 0–19949 | 1 |
| [Lil Pudgys](https://opensea.io/collection/lilpudgys) | `0x524cab2ec69124574082676e6f654a18df49a048` | 0–22221 | 1 |
| [Fidenza](https://opensea.io/collection/fidenza-by-tyler-hobbs) | `0xa7d8d9ef8d8ce8992df33d8b8cf4aebabd5bd270` | 78000000–78000998 | 78000000 |
| [Chromie Squiggle](https://opensea.io/collection/chromie-squiggle-by-snowfro) | `0x059edd72cd353df5106d2b9cc5ab83a52287ac3a` | 0–9999 | 1 |
| [Azuki Elementals](https://opensea.io/collection/azukielementals) | `0xb6a37b5d14d502c3ab0ae6f3a0e058bc9517786e` | 0–19999 | 1 |
| [Invisible Friends](https://opensea.io/collection/invisiblefriends) | `0x59468516a8259058bad1ca5f8f4bff190d30e066` | 1–5000 | 1 |
| [Nakamigos](https://opensea.io/collection/nakamigos) | `0xd774557b647330c91bf44cfeab205095f7e6c367` | 0–19999 | 1 |
| [The Currency](https://opensea.io/collection/thecurrency) | `0xaadc2d4261199ce24a4b0a57370c4fcf43bb60aa` | 1–10000 | 1 |

## Configuration and checks

The overlay selects chain 1, short name `eth`, ETH/WETH, Multicall3 and
[Seaport 1.6](https://docs.opensea.io/docs/collection-offers-and-advanced-trading).
The existing migrations already seed Ethereum. The [Ethereum overlay](../docker-compose.ethereum.yml)
uses these public RPCs by default.

| Consumer | Public endpoint | Compose override |
| --- | --- | --- |
| API | `https://ethereum-rpc.publicnode.com` | `ETHEREUM_RPC_URL` |
| Event pollers | Same as the API, including its override | `ETHEREUM_POLLER_RPC_URL` |
| Backup | `https://eth.drpc.org` | `ETHEREUM_BACKUP_RPC_URL` |
| Browser | `https://ethereum-rpc.publicnode.com` | `FRONTEND_RPC_URL` |

A blank backup disables fallback. The browser endpoint is public and must
be keyless. Without this overlay the [base profile](../apps/server/configs/.env.example)
targets Soneium. It uses `https://soneium.drpc.org` for the API and pollers
and `https://rpc.soneium.org` for backup and the browser.

`ETHEREUM_START_BLOCK` applies to a fresh database only. By default the pollers
start near the head. Five confirmations take roughly a minute.

After `pnpm install --frozen-lockfile`, run `pnpm check:ethereum` offline or
`pnpm check:ethereum --live` to read name, ERC-721 support, sample owner and
token URI at one Ethereum block. The live check does not fetch metadata,
submit transactions or validate transfer restrictions. Recheck the directory
before deployment. The full integration suite continues to use a Soneium fork.

After startup, run `pnpm check:ethereum --local` to query the local API on
`API_HOST_PORT` (default 2999). It checks the 14 sample identities and the
Art Blocks collection-offer flag. A missing image is expected before Hard Refresh. A URL does
not guarantee that the browser can render the image. Check the NFT poller
logs if a seed is missing. The poller retries incomplete ranges at startup.

To run alongside the default Soneium stack, use a separate shell and ports.

```sh
export API_HOST_PORT=32999 FRONTEND_HOST_PORT=33000 POSTGRES_HOST_PORT=35432 REDIS_HOST_PORT=36379
docker compose -p lootex-eth-curated -f docker-compose.yml -f docker-compose.ethereum.yml up -d
# Once the API is ready and all 14 initial samples are available
pnpm check:ethereum --local
```

Open [the second storefront](http://localhost:33000/collections). To stop only
this project and retain its database, use
`docker compose -p lootex-eth-curated -f docker-compose.yml -f docker-compose.ethereum.yml down`.
