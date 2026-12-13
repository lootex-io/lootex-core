# Lootex Core

[繁體中文](./README.CHINESE.md)

A self-hosted, single-chain NFT marketplace with its own order book. Users
browse whitelisted collections, list, buy (also several items, and part of an
ERC-1155 listing), make and accept offers, and cancel; the server keeps every
order's state in line with the chain. Trades settle on **Seaport 1.6**; there
is no closed-source contract on the path.

Runtime dependencies: **PostgreSQL, Redis, one RPC endpoint** for the
configured chain, and a public IPFS gateway for media. Nothing else is on the
critical path; optional services (keyed NFT data APIs, an image CDN, the USD
price feed) are optional. The USD feed defaults to public Ethereum RPCs.

## Choose a network

| Goal | Start here |
|---|---|
| Browse 14 curated Ethereum projects | [Ethereum mainnet guide and contract directory](docs/ethereum.md) |
| Launch the original Soneium demo | [Quick start](#quick-start) |
| Try a trade with test funds | [Local Anvil fork](e2e/README.md) |
| Build a storefront or change the API | [Client guide](apps/client/README.md) · [Server guide](apps/server/README.md) |
| Submit a patch | [Contributing](CONTRIBUTING.md) |

Each deployment follows one chain. Start Ethereum in a **separate Compose project**.
The preset scans all configured IDs for 14 projects including BAYC, Azuki, Wrapped CryptoPunks,
Fidenza and Chromie Squiggle. Cards show import progress and rank by OpenSea 24h volume. It starts an independent
order book. Signing and trading on mainnet involves real assets.

```bash
git clone https://github.com/lootex-io/lootex-core.git
cd lootex-core
docker compose -p lootex-ethereum -f docker-compose.yml -f docker-compose.ethereum.yml up -d
```

Open [Collections](http://localhost:3000/collections) after the first build.
[Custom ports, RPC settings and import ranges](docs/ethereum.md#import-behavior).

## Contents

- [Quick start](#quick-start)
- [What runs](#what-runs)
- [Configuration reference](#configuration-reference)
- [Fees, creator fees, whitelist](#fees-creator-fees-whitelist)
- [Order state architecture](#order-state-architecture)
- [Operator notes](#operator-notes)
- [Changing the chain](#changing-the-chain)
- [Development and verification](#development-and-verification)
- [Repository layout](#repository-layout)

## Quick start

Needs Docker with Compose v2.

```bash
cp apps/server/configs/.env.example apps/server/configs/.env   # defaults: Soneium mainnet, public RPC
docker compose up
```

This is the **development** stack. The first start installs dependencies
and compiles the server inside containers (several minutes); the API runs
with `NODE_ENV=development` (Swagger on), the frontend with `next dev`
(compiles pages on first visit), and Postgres / Redis use the dev
credentials `lootexpassword` / no password unless `POSTGRES_PASSWORD` /
`REDIS_PASSWORD` are set. Then:

- Frontend: http://localhost:3000
- API: http://localhost:2999/api — Swagger UI: http://localhost:2999/api/doc
- The NFT poller imports the whitelisted collection (default: token ids
  0–6665 of one Soneium collection) in the background; items appear as they
  are imported.

The JWT and cookie secrets of the dev stack are generated on first start
(service `dev-secrets`, 64 random characters each, kept in the `dev_secrets`
volume, read through `JWT_SECRET_FILE` / `AUTH_COOKIE_SECRET_FILE`); a
`change-me-…` value left in an old `configs/.env` is replaced by them. A weak
or placeholder secret set explicitly is accepted only while the API is
reachable from this machine alone: with `NODE_ENV=production`, a non-loopback
`BIND_ADDRESS` / `LISTEN_HOST`, or a non-localhost `PUBLIC_APP_URL` /
`APP_URL`, the API refuses to start (`apps/server/src/configuration/auth-secrets.ts`).
Upgrading a running stack: recreate the server containers (`docker compose up -d`,
not `restart`), since they need the new `dev-secrets` volume and variables;
sessions signed with the old secret end.

Every published port listens on `127.0.0.1` only. `BIND_ADDRESS` (default
`127.0.0.1`) moves the API and frontend ports to another interface, e.g.
`BIND_ADDRESS=0.0.0.0`; Postgres and Redis always stay on `127.0.0.1`. Host
ports move with `FRONTEND_HOST_PORT`, `API_HOST_PORT`, `POSTGRES_HOST_PORT`,
`REDIS_HOST_PORT`. When the browser reaches the API or the site under another
address than `localhost`, set `PUBLIC_API_BASE_URL` (e.g.
`https://example.com/api`) and `PUBLIC_APP_URL`. These compose variables are
read from the shell or `docker compose --env-file <file>`, not from
`apps/server/configs/.env`.

The frontend container does not get the server env file: a one-shot
`frontend-config` service copies only the public chain values (`CHAIN_ID`,
`CHAIN_SHORT_NAME`, `CHAIN_EXPLORER_URL`, first `CHAIN_SEAPORT_ADDRESS`,
`APP_NAME`, `FRONTEND_RPC_URL`) out of it, and the frontend mounts only
`apps/client`. The browser's RPC is `FRONTEND_RPC_URL` (default: the chain's
public RPC, `https://rpc.soneium.org`; empty = viem's public RPC for
`CHAIN_ID`; a value in the shell overrides the env file). It is never
`CHAIN_RPC_URL_*`, so those may carry an API key.

### Production

```bash
cp apps/server/configs/.env.example apps/server/configs/.env   # chain settings (production forces AUTH_LOCAL_COOKIE=false)
# secrets: outside the checkout, readable only by you (any file name)
umask 077; cat > /srv/marketplace/secrets <<EOF
JWT_SECRET=$(openssl rand -hex 32)
AUTH_COOKIE_SECRET=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
REDIS_PASSWORD=$(openssl rand -hex 24)
SSR_FORWARD_SECRET=$(openssl rand -hex 32)
PUBLIC_APP_URL=https://example.com
PUBLIC_API_BASE_URL=https://example.com/api
EOF
docker compose --env-file /srv/marketplace/secrets \
  -f docker-compose.yml -f docker-compose.prod.yml up -d
```

`docker-compose.prod.yml` runs the compiled server (`node dist/main` and both
pollers) and the frontend (built once per `up` by the one-shot
`frontend-build` service, then served by `next start`) with
`NODE_ENV=production` (no Swagger UI, `/api/doc` is 404), and does not publish
Postgres and Redis on the host. It refuses to start unless `JWT_SECRET`,
`AUTH_COOKIE_SECRET`, `SSR_FORWARD_SECRET` (32+ characters each, all three
different), `POSTGRES_PASSWORD` and `REDIS_PASSWORD` (16+ characters) are set
to non-placeholder values (placeholders such as `change-me…` are refused in
any letter case): the `prod-check` service names the bad variable and nothing
else starts. `REDIS_PASSWORD` may not contain a double quote, a backslash or a
control character such as a newline (it is written into `redis.conf`; the
redis service and prod-check refuse it); `openssl rand -hex 24` is fine.
`SSR_FORWARD_SECRET` is passed to the API, both pollers and the frontend's
runtime environment from this one variable (never to `frontend-build`, so it
can not be built into the bundle). The API trusts one reverse-proxy hop
(`THROTTLER_TRUST_PROXY=1`, overridable from the shell or `--env-file`; behind
a CDN plus a proxy set 2). The values given this way override the ones in
`apps/server/configs/.env`.
`POSTGRES_PASSWORD` is applied only when the database volume is created. The
API and frontend still listen on `127.0.0.1`: put a TLS reverse proxy in front
(`/api` → port 2999, the rest → port 3000). `NEXT_PUBLIC_*` values are built
into the frontend by `frontend-build`, so run `up -d` again (not only
`restart frontend`) after changing chain settings or `FRONTEND_RPC_URL`. In
production the API, both pollers and the frontend run as the unprivileged
`node` user and mount the checkout read-only, never read the dev stack's
generated secret files, and `backend-api` / `frontend` have health checks
(`/api/v3`, `/`). Redis reads its password from a config file inside its
container, not from its command line. Known and not changed: the images are
pulled by tag, not pinned by digest; `migrate` installs goose with
`go install …@v3.18.0` on its first run (verified against the Go checksum
database, `GOSUMDB` is set explicitly); secrets passed as environment
variables are visible to whoever can run `docker inspect`.

**No development default in production (review 6, X13).** `apps/server/configs/.env.example`
holds development defaults and the production profile loads it too, so
`docker-compose.prod.yml` overrides what has no production meaning
(`AUTH_LOCAL_COOKIE=false`, `APP_URL` from the now required `PUBLIC_APP_URL`), and with
`NODE_ENV=production` every server process refuses to start on `AUTH_LOCAL_COOKIE=true`, a
plain-http (non-loopback) `APP_URL` / `API_PUBLIC_URL` / `CORS_ORIGINS` entry,
`THROTTLER_TRUST_PROXY=true`, or a mistyped `ORDER_SHAPE_SWEEP` / `ORDER_SHAPE_SWEEP_MAX_SHARE`
(`configuration/production-settings.ts`). Frontend and API on sibling subdomains
(`app.example.com` + `api.example.com`) must set `AUTH_COOKIE_SAMESITE` (`lax` when
`example.com` is your domain). The effective environment of every service of the production
profile is listed in `scripts/prod-profile/expected-env.tsv`; a variable added to or changed in
`docker-compose.yml`, `docker-compose.prod.yml` or `.env.example` fails the `prod-config` stage
(quick mode too, no containers: `PRODCHECK_ONLY=config scripts/prod-profile-check.sh`) until the
table says what production gets. Redis runs as two instances of the same image (one
dependency, two roles; see "Redis: two roles" under Operator notes): `redis`, the state store,
limited to `REDIS_MAXMEMORY` (production default 256mb, stated in `docker-compose.prod.yml`) with
policy `noeviction`, and `redis-cache`, the cache store, limited to `REDIS_CACHE_MAXMEMORY`
(default 128mb) with policy `allkeys-lru` and no persistence. The production profile does not
create the development secret generator `dev-secrets`.

`scripts/prod-profile-check.sh` (the `prod-profile` stage of `pnpm verify`;
skipped by `--quick` and `--no-prod`) boots this profile as compose project
`lootex-prodcheck` on ports 22999/23000 with throwaway secrets that are never
written to a file, checks it (API health and one read, `/api/doc` 404,
placeholder secrets refused, `next start`, home page 200, no secret in the
frontend's environment or bundle, Postgres/Redis unpublished, read-only
checkout, non-root processes, the frontend never builds on restart, the Redis
password off the command line, prod-check refusing placeholder and malformed
passwords and a short `SSR_FORWARD_SECRET`, the same `SSR_FORWARD_SECRET` in
API and frontend, `THROTTLER_TRUST_PROXY=1`, an unknown route answering 404
with `X-Correlation-Id` and no echo; review 6: the effective environment of every container
(`docker inspect`) against the expected table, the session cookie's flags from a real wallet
sign-in, and the production refusals above) and removes it with its volumes.

## What runs

`docker-compose.yml` starts:

| service | what it does |
|---|---|
| `postgres` | order book, assets, accounts |
| `redis` | state store: job locks, sign-in challenges, throttling locks, queues, poller bookkeeping (`noeviction`) |
| `redis-cache` | cache store: cached answers only (`allkeys-lru`, no persistence); a second instance of the same Redis |
| `migrate` | applies `db/migrations/*.sql` with goose, then exits |
| `dev-secrets` | generates the JWT and cookie secrets once into the `dev_secrets` volume and the SSR forward secret into its own `ssr_forward_secret` volume (the frontend mounts only that one), then exits |
| `deps`, `backend-build` | install the workspace and compile the server once, then exit |
| `backend-api` | NestJS API (`apps/server`, port 2999) |
| `event-poller` | Seaport poller: `OrderFulfilled`, `OrderCancelled`, `CounterIncremented`, `OrderValidated` of the configured Seaport → order state |
| `event-poller-nft-transfer` | NFT poller: transfers of whitelisted collections → owners, balances, the listings that depend on them; imports the whitelisted token id ranges at start |
| `frontend-config` | copies the public chain settings out of the server env file for the frontend, then exits |
| `frontend` | Next.js client (`apps/client`, port 3000); `next dev`, or `next start` of the `frontend-build` output with `docker-compose.prod.yml` |
| `prod-check` | only with `docker-compose.prod.yml`: refuses missing, short or placeholder secrets |

Without Docker: `pnpm install`, a local Postgres and Redis, apply the
migrations with goose, then `pnpm dev` (API and frontend) plus
`pnpm --filter @lootex-core/server event-poller` and
`... event-poller-nft-transfer`; the client reads `apps/client/.env.local`
(template: `apps/client/.env.example`).

## Configuration reference

All server settings live in `apps/server/configs/.env` (template with comments:
`apps/server/configs/.env.example`). Under Docker Compose the frontend takes
only `CHAIN_ID`, `CHAIN_SHORT_NAME`, `CHAIN_EXPLORER_URL`, the first
`CHAIN_SEAPORT_ADDRESS`, `APP_NAME` and `FRONTEND_RPC_URL` from that file.
Compose-level variables (shell or `--env-file`): `BIND_ADDRESS`, the
`*_HOST_PORT`s, `PUBLIC_API_BASE_URL`, `PUBLIC_APP_URL`, `FRONTEND_RPC_URL`
(overrides the file), `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, and for
production `JWT_SECRET`, `AUTH_COOKIE_SECRET`, `SSR_FORWARD_SECRET`,
`THROTTLER_TRUST_PROXY` (default 1 there; see [Production](#production)).

| group | variables | notes |
|---|---|---|
| chain | `CHAIN_ID`, `CHAIN_NAME`, `CHAIN_SHORT_NAME`, `CHAIN_CURRENCY_SYMBOL`, `CHAIN_CURRENCY_DECIMALS`, `CHAIN_BLOCK_TIME_MS`, `CHAIN_EXPLORER_URL` | `CHAIN_NAME` must be a key of the `Chain` enum in `apps/server/src/common/libs/libs.service.ts` |
| RPC | `CHAIN_RPC_URL_MAIN`, `CHAIN_RPC_URL_BACKUP`, `CHAIN_RPC_URL_EVENT_POLLER` (comma-separated, rotated on failure), `FRONTEND_RPC_URL` | server-only, may carry a key; `FRONTEND_RPC_URL` (browser RPC, default the chain's public RPC) is visible to every visitor: use a key-less endpoint there |
| contracts | `CHAIN_SEAPORT_ADDRESS`, `CHAIN_SEAPORT_VERSION` (`1.6`), `CHAIN_MULTICALL_ADDRESS` | the frontend trades on the first Seaport address |
| collections | `NFT_POLLER_WHITELIST_<CHAIN_NAME>` | see [whitelist](#fees-creator-fees-whitelist) |
| pollers | `EVENT_POLLER_START_BLOCK`, `EVENT_POLLER_CONFIRMATIONS` (5), `EVENT_POLLER_MAX_CATCH_BLOCK_NUMBER`, `EVENT_POLLER_MAX_ATTEMPTS` (20), `EVENT_POLLER_RETRY_MAX_BACKOFF_MS` (60000), `EVENT_POLLER_STALL_ALERT_AFTER` (30), `EVENT_POLLER_SIDE_MAX_PER_EVENT` (20), `EVENT_POLLER_SIDE_EVENT_BUDGET_MS` (10000), `EVENT_POLLER_SIDE_ROUND_BUDGET_MS` (120000), `EVENT_POLLER_MAX_RUN_MS` (1200000) | `EVENT_POLLER_CONFIRMATIONS` is both the distance behind the head and the depth of the second read of every range (range finality); `EVENT_POLLER_SIDE_*` bound how many open listings of a token that changed hands are re-derived inside the event (the rest is deferred to the `order-revalidate` retry, review 9); see [operator notes](#operator-notes) |
| order shape sweep | `ORDER_SHAPE_SWEEP` (`dry-run` / `enforce`, default `dry-run`), `ORDER_SHAPE_SWEEP_MAX_SHARE` (0.05) | failing orders are hidden in both modes; see [operator notes](#operator-notes), "Order shape sweep" |
| fees | `SERVICE_FEE_ADDRESS`, `SERVICE_FEE_RATE` (percent, at most 2 decimals, 0–100) | empty / 0 = no marketplace fee; a value such as `2.555` or `1e-1` stops the API at start, and so does a fee rate above 0 with a `SERVICE_FEE_ADDRESS` that is not a usable fee recipient (zero address, not an address, or a marketplace contract) |
| auth | `JWT_SECRET`, `JWT_ALGORITHM`, `JWT_EXPIRES_IN` (4h), `AUTH_COOKIE_SECRET`, `AUTH_JWT_COOKIE_KEY`, `AUTH_LOCAL_COOKIE`, `AUTH_COOKIE_DOMAIN`, `APP_NAME`, `JWT_SECRET_FILE`, `AUTH_COOKIE_SECRET_FILE` | unset outside production: generated (compose) or random per process (`pnpm dev`); weak values are refused in production and whenever the API is reachable beyond loopback |
| listen | `LISTEN_HOST` (`.env.example`: 127.0.0.1; compose: 0.0.0.0 in the container), `PUBLISHED_BIND_ADDRESS` (set by compose from `BIND_ADDRESS`) | empty `LISTEN_HOST` = every interface, which counts as reachable from other machines |
| origin | `APP_URL` (default `http://localhost:3000`; under Compose taken from `PUBLIC_APP_URL`), `CORS_ORIGINS` (default: the origin of `APP_URL`), `API_PUBLIC_URL` (the API's public URL; production compose sets it from `PUBLIC_API_BASE_URL`; required in production), `AUTH_COOKIE_SAMESITE` (`lax` / `none`; empty = derived) | `APP_URL` must be the frontend's public URL: the wallet sign-in message (EIP-4361) is bound to its host, and only allowed origins may use the login cookie. The production session cookie is `SameSite=Lax` when `APP_URL` and `API_PUBLIC_URL` are certainly the same site (same host, or one host under the other) and `None` (+ `Secure`) when they are certainly not; for sibling hosts (`app.example.com` + `api.example.com`) the server cannot tell without the Public Suffix List, and a production process with `AUTH_LOCAL_COOKIE=false` refuses to start until `AUTH_COOKIE_SAMESITE` is `lax` (your own domain) or `none` (rule in `.env.example`; review 5, V12); there is no session revocation list: a session cookie stays valid until it expires |
| API | `PORT`, `EVENT_POLLER_PORT`, `EVENT_POLLER_NFT_PORT`, `THROTTLER_TTL`, `THROTTLER_LIMIT`, `THROTTLER_TRUST_PROXY`, `ORIGIN_GUARD_ALLOW_SAME_SITE` (default off), `SSR_FORWARD_SECRET` (`SSR_FORWARD_SECRET_FILE`), `READ_ONLY_GUARD` (`throw` / `log` / `off`), `OPERATOR_TOKEN` (operator views; unset = 404), `ADMIN_WALLET` | `THROTTLER_TRUST_PROXY`: empty = trust no proxy (X-Forwarded-For ignored); production compose sets 1 (one TLS reverse proxy); behind a CDN plus a proxy set 2. `ORIGIN_GUARD_ALLOW_SAME_SITE=true` lets a cookie-carrying write without Origin / Referer pass with `Sec-Fetch-Site: same-site` (sibling subdomains); default only `same-origin`. `SSR_FORWARD_SECRET`: shared with the frontend server; with it, server-rendered requests are rate-limited per visitor; at least 32 characters, different from the JWT / cookie secrets; required in production. `READ_ONLY_GUARD`: default `throw` with `NODE_ENV` development / test, `off` otherwise. `IS_VERIFY_ORDER` no longer exists (the order hash is always checked) |
| database / cache | `POSTGRES_*`, `REDIS_*`, `REDIS_CACHE_HOST`, `REDIS_CACHE_PORT` | set by `docker-compose.yml` under Compose (passwords from the compose variables `POSTGRES_PASSWORD` / `REDIS_PASSWORD`; dev defaults, required in production). `REDIS_*` is the state store, `REDIS_CACHE_*` the cache store (a second Redis; same password); compose-level sizes `REDIS_MAXMEMORY` (256mb) and `REDIS_CACHE_MAXMEMORY` (128mb) |
| optional | `PRICE_FEED_RPC_URL` (Chainlink USD prices, Ethereum mainnet RPC), `ALCHEMY_API_KEY`, `MORAILS_API_KEY`, `NFTSCAN_API_KEY` | empty price feed uses public RPCs. Empty provider keys disable those providers |

Client-only settings (`apps/client/.env.example`): `NEXT_PUBLIC_LOOTEX_API_BASE_URL`,
`NEXT_PUBLIC_CHAIN_ID` (a chain known to viem), `NEXT_PUBLIC_CHAIN_SHORT_NAME`,
`NEXT_PUBLIC_RPC_URL`, `NEXT_PUBLIC_SEAPORT_ADDRESS`,
`NEXT_PUBLIC_WRAPPED_NATIVE_ADDRESS` (required on chains viem does not know a
wrapped token for), branding (`NEXT_PUBLIC_APP_NAME`, `…_DESCRIPTION`,
`…_URL`), `NEXT_PUBLIC_IPFS_GATEWAY`, optional image CDN; server-only (never
`NEXT_PUBLIC_*`): `API_INTERNAL_BASE_URL` (the API as seen from the Next.js
server) and `SSR_FORWARD_SECRET` (same value as the API's; unset = no visitor
headers). The frontend takes the visitor address from the rightmost
`X-Forwarded-For` entry (else `X-Real-IP`), so it must run behind exactly one
reverse proxy and not be reachable directly. The frontend reads
`SSR_FORWARD_SECRET`, or else the file named by `SSR_FORWARD_SECRET_FILE`
(the development compose stack mounts a generated one).

**Secrets never reach the logs (review 6, X1 / X10).** Every server process redacts each line once,
at the logger's destination: URLs lose user info, query and key-like path segments; credential
fields (`password`, `authorization`, `privateKey`, …) lose their whole value — a non-string JSON
value becomes the string `"<redacted>"`, so a JSON log line stays valid JSON; JWTs, `Bearer`
tokens and PEM private keys are removed anywhere; and every configured secret value (every
variable named like a key, secret, password, token or service URL) is removed as written,
JSON-escaped and URL-encoded. Only `CHAIN_RPC_URL_MAIN`, `CHAIN_RPC_URL_BACKUP`,
`CHAIN_RPC_URL_EVENT_POLLER` and `PRICE_FEED_RPC_URL` are comma-separated lists; any other value
is one secret, commas included. Class instances (database rows, DTOs, errors with extra fields)
are shaped like plain objects before they are logged. At start each process (and the operator
scripts) sends canaries built from each of its own secrets through the real logger; with
`NODE_ENV=production` it refuses to start when a canary survives, the secret list cannot be
loaded, or a secret is shorter than 8 characters (development prints a loud warning instead).
The message names the variable, never its value.

**Optional NFT data providers (review 6, X12).** Alchemy (`ALCHEMY_API_KEY`), Moralis
(`MORAILS_URL=https://deep-index.moralis.io`, `MORAILS_API_KEY`, optional `MORAILS_API_BACKUP_KEY`)
and NFTScan (`NFTSCAN_API_KEY`, optional `NFTSCAN_URL`) only speed up bulk NFT lookups on the chains
they serve. Without a key nothing is called and the server reads the chain directly. Every request
goes through one module (`core/third-party-api/gateway/provider-fetch.ts`); a provider failure is
logged with the provider name and HTTP status only; the key never appears in logs or Redis key
names; an unsupported chain is the error "<provider> does not serve chain <id>".

## Fees, creator fees, whitelist

- **Marketplace fee.** `SERVICE_FEE_RATE` percent of every sale goes to
  `SERVICE_FEE_ADDRESS`. The frontend reads it from
  `GET api/v3/orders/platform-fee` and adds it to every new order; the API
  rejects new listings and offers that do not pay it (a share of one unit's
  price, rounded down, times the quantity; integer basis-point arithmetic).
  Fee percentages (this one and creator fees) have at most 2 decimals and are
  0–100.
- **Coinciding fee recipients.** A fee due to the order's own maker is not
  charged (no item is built; an offer that pays its maker a "fee" is refused).
  An address due both the marketplace and the creator fee gets their sum, each
  rounded on its own, in one item. When the fees changed between signing and
  posting, the API answers 400 with a `fee-changed:` reason and the modal asks
  the maker to review and sign again.
- **Creator fee.** The owner of a collection's contract (its `owner()` on
  chain) sets it on the collection page ("Creator fee"; the wallet signs in
  first). Every new order for that collection must then pay it, in the order's
  currency, to the chosen address; the API rejects orders that do not.
  Changing it drops the cached collection and asset answers. The owner is read
  from the chain uncached on every change, and at most 10 % can be set.
- **Collection floor.** The lowest active, unexpired listing that pays in the
  chain's native currency or its wrapped token (ETH and WETH count as one
  unit) and does not fail the shape check; listings in other currencies take
  no part. One definition (`apps/server/src/core/dao/floor-price.ts`) serves the
  floor endpoint, the collection page and the trading board.
- **Sorting by price.** Listings sort by the gross price (what the buyer
  pays), offers by what they net the seller (offered amount minus the order's
  own fee items), in the API and in the client.
- **Order shapes.** The API stores, and the frontend fulfils, only the
  shapes the frontend itself creates (`apps/server/src/core/order-shape/order-shape.ts`,
  copied byte for byte to `apps/client/src/sdk/order/order-shape.ts`): a
  listing is one NFT for one currency (native or a currency of the `currency`
  table) paid to the maker and the fee recipients; an offer is one ERC-20 for
  one NFT (always `consideration[0]`) plus fee items in the same token; a
  collection offer is the same with criteria 0. Every fee recipient is paid
  exactly its fee, items come in the order the client signs them, every amount
  is a uint256, amounts are fixed, there is no zone or conduit, and at most 50
  orders go in one `POST orders/bulk` (all or none are stored). A maker may
  have at most 20 open listings of one item, and at most 20 open offers for one
  item (a collection offer: for the collection); a request beyond that is
  refused with 400 and stores nothing. Several units of an ERC-1155 token are
  listed as ONE listing with a quantity (it can be partly filled), not as one
  listing per unit (review 9; the sum of listed units against the units held is
  not checked). `counter` is a
  canonical decimal, `salt` a uint256 (decimal or `0x` + hex), and the order
  hash is always checked. The best offer is the one that nets the seller most,
  not the highest gross. At every start the API checks stored open orders
  against the same rules; by default it only reports them and hides them
  (`ORDER_SHAPE_SWEEP=dry-run`, log line "order shape sweep DRY-RUN"), with
  `enforce` it invalidates them (see "Order shape sweep" in the operator
  notes). The frontend fulfils an order only together with what the modal
  showed for it (contract, token id, units, currency, amounts), and the SDK
  refuses when they differ. Buying, accepting or making an offer approves the
  ERC-20 the trade spends plus what the wallet's open offers in that token
  still need, never less than the current allowance (unlimited only when the
  maker ticks "Approve unlimited"); when the open offers can not all be read
  the modal asks before going on.
- **Whitelist.** `NFT_POLLER_WHITELIST_<CHAIN_NAME>` lists the collections the
  marketplace indexes: `ADDRESS:START:END` imports that token id range at start
  and tracks transfers; a bare `ADDRESS` only tracks transfers. With a
  whitelist set, asset rows are only created for those contracts, and
  whitelisted collections are never suspended after metadata failures.

## Order state architecture

An order is `active`, `unfunded` (valid, but the maker currently lacks the NFT
units, the currency or the approval — offered again once that changes),
`expired`, `disabled` (by its maker), `invalidated` (the NFT left the maker),
`filled` or `cancelled` (column `seaport_order.status`; the old flags
`is_fillable` / `is_cancelled` / `is_expired` are derived from it).

- **One writer.** `apps/server/src/core/order-state/` is the only code that
  changes an order's state: a pure transition table (`order-state.ts`) and
  `OrderStateService.transition`, one conditional `UPDATE … WHERE status IN
  (allowed sources)`. Closed and final states are never left. A database
  trigger and CHECK constraint refuse anything else, and lint rejects direct
  writes elsewhere.
- **Facts come from the chain.** Ownership, balances, fills and cancels are
  read from the configured chain and Seaport contract, never taken from a
  request; public sync routes can only write what the chain says.
- **Specification.** Statechart `verification/statechart-order.md`
  (ownership: `statechart-asset-ownership.md`), properties
  `verification/invariants.md`, product decisions `verification/decisions.md`,
  TLA+ models in `specs/` (results: `verification/tlc-findings.md`). Change the
  model first when you change the semantics (see `AGENTS.md`).

## Operator notes

- **Dead letters (poison pills).** An event a poller can not apply (RPC,
  database or a bug) is retried with backoff (1 s, 2 s, 4 s … up to
  `EVENT_POLLER_RETRY_MAX_BACKOFF_MS`) and the poller does not move past it
  meanwhile. After `EVENT_POLLER_MAX_ATTEMPTS` failures it is **parked** in the
  table `poller_dead_letter`, logged once with `PARKED`, and the poller moves
  on; until someone acts, that order (or owner) can be out of date. List them:

  ```bash
  # only with OPERATOR_TOKEN set in apps/server/configs/.env (404 otherwise)
  curl -H "X-Operator-Token: $OPERATOR_TOKEN" \
    'http://localhost:2999/api/v3/orders/event-poller/dead-letters?status=parked'
  # or, with all columns:
  docker compose exec postgres psql -U lootex -d dex-mainnet -c \
    "SELECT id, poller, block_number, tx_hash, attempts, last_error FROM poller_dead_letter WHERE status = 'parked'"
  ```

  After fixing the cause, re-queue one; the poller applies it on its next
  round and marks it `resolved`:

  ```bash
  docker compose exec postgres psql -U lootex -d dex-mainnet -c \
    "UPDATE poller_dead_letter SET status = 'retrying', attempts = 0, next_attempt_at = now() WHERE id = <id>"
  ```

  A failure of the RPC endpoint, the network or the database never parks an
  event (it is told apart by the error's type where the request is made, not
  by its message): the poller waits for it. After
  `EVENT_POLLER_STALL_ALERT_AFTER` (30) such failures in a row it logs
  `STALLED` at error level on every further failure, and the event's row in
  the dead-letter list shows `stalled: true`. Alert on `STALLED` and `PARKED`.
- **Confirmation delay.** `EVENT_POLLER_CONFIRMATIONS` (default 5, confirmed
  by the product owner 2026-12-08) keeps the pollers that many blocks behind
  the head: a sale or cancel is reflected about 10 s after its transaction on a
  2 s L2. `PUT orders/sync/:chainId/:txHash` answers
  `{ status: 'unconfirmed', confirmations, required }` until then; the purchase
  and accept-offer modals show "Confirming on chain (n of 5 blocks)…" and the
  cancel flow "Confirming the cancellation…". You may lower it for faster
  updates (less reorg / node-lag margin; `0` follows the head) or raise it on
  chains that reorganise deeper.
- **Range finality of the pollers (`poller_range_read`).** Each block range is
  read in one JSON-RPC batch together with the header of its last block, so a
  lagging node is not taken for "no events". A poller applies a range as soon
  as it has read it once (`last_polled_block` = read checkpoint) and records
  the answer in `poller_range_read`. Once the range is
  `EVENT_POLLER_CONFIRMATIONS` blocks deeper it is read again: same logs → the
  row is deleted (final); other logs → the read checkpoint goes back to the
  start of that range, the range is read and applied again, and an ERROR
  "… on the second read" is logged. This catches a load balancer that split a
  batch across nodes. Final checkpoint of the Seaport poller:

  ```sql
  SELECT p.chain_id, coalesce(min(r.from_block) - 1, p.last_polled_block) AS final_block
    FROM poller_progress p
    LEFT JOIN poller_range_read r
      ON r.poller = 'seaport' AND r.scope = p.chain_id::text AND r.from_block <= p.last_polled_block
   GROUP BY p.chain_id, p.last_polled_block;
  ```

  (NFT poller: `poller_progress_project`, `poller = 'nft-transfer'`,
  `scope = project_name`.) Repeated `STALLED … finality` errors mean the second
  read keeps failing: the read checkpoint goes on, the final one waits. Do not
  delete rows of `poller_range_read` by hand: a missing row counts as final.
  **Reorgs are still not undone:** a fill or cancel already applied from a
  block that is later replaced stays recorded.
- **Error answers.** Every error answer has the shape
  `{ statusCode, code, message, error?, correlationId }` and an
  `X-Correlation-Id` header (exposed to the browser through CORS). A 5xx never
  carries its cause; look it up in the API log by the id:
  `docker compose logs backend-api | grep <id>`. URLs in that log line are cut
  to scheme://host (RPC keys in a URL path are never logged). `message` is our
  own text, or the reason phrase ("Bad Request") when the text looked like SQL,
  a stack, a path, an ethers dump or a JS runtime error; validation errors keep
  their field list; an order refused for changed fees keeps its `fee-changed:`
  reason.
- **Job locks.** Every scheduled job (crons, both poller rounds, the whitelist
  range sync at start) takes `job-lock:<name>` in Redis with a random owner
  token, renewed every third of its TTL; only its holder extends or deletes
  it, so several replicas never run one job at once. A run whose lock was lost
  logs `job lock lost while running` and stops at its next check. A lock of a
  crashed replica disappears after its TTL (at most 30 min, the weekly /
  monthly view refresh). Without Redis the lock is per process (run one
  replica). A lock the state store can not give (Redis down, full, or not
  answering within 2 s) skips the round: logged at error level as `job lock
  could not be taken ... this round did NOT run`, attempted again after 1 s,
  2 s, 4 s ... (at most 60 s), and the first lock taken resets that.
- **Redis: two roles (review 7, Y1).** Both are the `redis:7-alpine` image
  with the one `REDIS_PASSWORD`; the server reads `REDIS_HOST` / `REDIS_PORT`
  (state) and `REDIS_CACHE_HOST` / `REDIS_CACHE_PORT` (cache; set by compose).

  | | `redis` (state store) | `redis-cache` (cache store) |
  |---|---|---|
  | holds | job locks, sign-in challenges, throttling / import locks, Bull queues, poller bookkeeping (event de-duplication, counters) | cached answers (`@Cacheable`, asset / collection info, best-order and count caches, view de-duplication) |
  | memory | `REDIS_MAXMEMORY`, default 256mb, `noeviction`: nothing is ever evicted | `REDIS_CACHE_MAXMEMORY`, default 128mb, `allkeys-lru`, no persistence |
  | size | small by construction: values ≤ 16 KB (larger ones are refused and logged), every key has a TTL, queues are capped (verification/public-endpoints.md, "Redis memory") | whatever crawlers ask for, bounded by its limit; a value ≤ 512 KB, a TTL ≤ 24 h |
  | full | a write fails: sign-in answers 503 with `Retry-After: 5`, a poller round is skipped and logged at error level (see Job locks), nothing is evicted | Redis evicts the least recently used answers; nothing fails, those answers are computed again |
  | down / not answering | a request that needs it answers 503 with `Retry-After` within about 2 s (never a 500, never "unknown challenge"); poller rounds are skipped and logged, and resume by themselves | every read is a miss, every write is dropped, at once (no queueing, 300 ms command timeout): answers come from the database; `response cache read failed` is logged at most once a minute |

  The two must be different instances: `REDIS_CACHE_*` pointing at the state
  store turns the response cache off (logged at boot); an empty
  `REDIS_CACHE_HOST` turns it off as well. Size the state store for its queues
  and locks, the cache store for the answers you want to keep warm; watch
  `redis-cli -h redis info memory` (`used_memory` against `maxmemory`) and, for
  the cache, `evicted_keys` in `info stats`. Recovery from a full state store:
  raise `REDIS_MAXMEMORY` (or `CONFIG SET maxmemory`) and find what grew
  (`redis-cli --bigkeys`); the server recovers by itself once writes succeed.
- **Dependency outages: what the service does (review 8, class A).** Every
  outbound client is built in one place (`apps/server/src/core/clients/`) with
  explicit timeouts and bounded retries, and an infrastructure failure is
  never turned into an answer: it is a 503 with `Retry-After` (a poller
  retries the round), never a 500, never "not found", never a changed order or
  best-order pointer. The public routes, measured by the fault-injection suite
  (`e2e/run.sh fault`, verify stage `fault`) on every route of the route
  matrix; the bounds are in `verification/public-endpoints.md`
  ("Dependency outages"):
  - *State Redis (`redis`) down:* sign-in and the routes that write state
    answer 503 + `Retry-After` within about 2 s; cached pages are served from
    the cache store at once (their refresh is queued without waiting); other
    reads come from Postgres (each state command gives up after 2 s). Pollers
    and jobs skip the round (error log) and catch up when it is back. Bound 5 s.
  - *Cache Redis (`redis-cache`) down:* every cache read is a miss at once;
    pages come from Postgres / RPC (slower, same content). Bound 3 s.
  - *RPC failing or not answering:* a chain read gives up after 12 s in all
    (`@RpcCall`: 2 tries; each library 10 s per request); routes that must
    read the chain answer 503 + `Retry-After`, the rest answer from the
    database. Pollers keep their progress and catch up. Bound 15 s.
  - *RPC lagging (a balanced endpoint with a backend behind):* decisions are
    pinned to a block the node has; a read that can not reach it is retried,
    then 503. POST orders, GET / PUT orders/sync are never decided from a head
    below what the pollers already processed. Bound 10 s.
  - *Postgres:* connect 5 s, a pooled connection 10 s, a statement 30 s
    (`POSTGRES_STATEMENT_TIMEOUT_MS`, 0 = off); unreachable = 503.
  - `GET /health` answers 503 naming the dependency that is out (what Docker
    and a balancer read). After any outage no restart is needed.
- **Start-up jobs (review 8, Z5).** At every start the API runs its start-up
  steps as jobs: `signed-item-order-repair`, `signed-order-hash-check`,
  `shape-sweep` (these three in that order), `collection-offer-targets`,
  `quarantined-orders`, `counter-check`, `creator-fee-recipients`. A job that
  could not run - another replica holds its lock, a stopped process's lock has
  not expired yet (up to 60 s), Redis failed, the step failed or left work (a
  deferred order) - is retried every 30 s; no restart is needed. Each change
  is logged as `STARTUP_JOB <name> state=<pending|running|done|failed>
  attempt=<n> progress=<json> [reason=...]`: `reason=lock-held` is normal
  (info); `reason=state-store-error` (error) means the state Redis did not
  answer and the step did NOT run; `state=failed` (error) carries the error.
  Status: `GET /api/v3/operator/startup-jobs` with `X-Operator-Token` (404
  without `OPERATOR_TOKEN`), or `SELECT name, state, attempts, progress,
  last_error, run_started_at, finished_at, runner FROM startup_job ORDER BY
  name;`. A legacy order whose signed item order search keeps hitting its time
  box is retried; after 5 attempts the log has `STARTUP_JOB_ALERT
  signed-item-order-repair order=<hash>` (error) and `SELECT * FROM
  order_signed_item_deferral WHERE alerted_at IS NOT NULL` lists it; it stays
  hidden (not offered, not fillable) and is tried once more at each start.
  Repaired orders get their best-order pointers recomputed (Z9).
- **GET is read-only (`READ_ONLY_GUARD`).** Every GET handler declares what it
  writes (`@ReadOnly()` or `@Refreshes('why', refreshScope(…))`). In
  development and tests the API refuses any other write made while a GET runs
  (including work it starts in the background) and answers 500; the log line
  starts with `READ_ONLY_GUARD`. Production defaults to `off`; `log` there
  reports such writes without refusing them. Bull job consumers and crons are
  not requests and are not checked.
- **Rate limiting and the SSR secret.** The API counts requests per peer
  address; X-Forwarded-For is believed only from the hops in
  `THROTTLER_TRUST_PROXY` (empty = nobody; production compose: 1). Server-side
  rendered pages send `X-Visitor-IP` and `X-SSR-Auth`; the API counts them
  under the visitor only when `X-SSR-Auth` equals its `SSR_FORWARD_SECRET`
  (otherwise both headers are ignored). Set the same secret for the API and
  the frontend; rotate both together.
- **Sign-out only clears the cookie.** The session JWT stays valid until it
  expires (`JWT_EXPIRES_IN`, default 4 h); there is no revocation list.
  Shorten `JWT_EXPIRES_IN` if that matters.
- **Expiry lag.** Read paths filter on the end time at once; the stored state
  becomes `expired` within about 30 s (cron).
- **Offers.** There is no chain event for a bidder spending the offered
  currency; an offer is re-checked when the token's offers or its asset page
  are read.
- **NFT metadata fetching.** A tokenURI is chosen by whoever deployed the
  contract, so the server fetches it only over `https:` (or `ipfs://`, `ar://`
  through the public gateways, or a `data:` URI decoded locally), only from
  public addresses (never loopback, private, link-local / cloud metadata or
  CGNAT, checked again on every redirect), with a 10 s deadline and a 2 MB
  limit (`apps/server/src/common/safe-fetch/`). Metadata served over plain
  `http:` or from a host on your own network is treated as unavailable; host
  it on IPFS or a public `https:` URL. There is no setting to relax this.
- **Stored links.** Links users store (collection banner, logo, featured
  image / video, external links, account avatar) must be `https:`; image and
  video fields may also be `ipfs:`. No `http:`, no `mailto:`. Links stored
  before this rule are not re-checked; find them with
  `SELECT id, slug FROM collections WHERE external_links::text ~* '"url": *"(http|mailto):'`.
- **Logs carry no secrets.** Every log line of every process (API, both
  pollers, scripts) goes through one redactor inside the logger
  (`apps/server/src/core/log/redact.ts`): URLs are cut to scheme://host,
  configured secret values and `key` / `apikey` / `token` / `secret`
  parameters are removed, also inside ethers / viem error objects. Server code
  may not use `console.*` (lint). API answers never carry an error object,
  `debug` field, SQL, stack frame or RPC URL (lint, and the e2e response guard
  checks every answer of the suite).
- **Imported metadata is bounded.** A token's metadata is stored with at most
  200 traits, names and trait texts of at most 256 characters, a description
  of at most 10,000 characters; over-long URLs are dropped. A public request
  never suspends a collection's imports (only the pollers' own failures count).
- **Unknown request fields are refused.** A query or body field a route does
  not declare is answered 400 (scripts that send extra fields must drop them);
  a boolean query value must be `true`, `false`, `1` or `0`.
- **Request size bounds.** Before any parsing or validation the API refuses
  oversized requests with a constant body that does not echo the input: JSON
  body over 256 KB (413; it was 1 MB), more than 10,000 nodes, nesting deeper
  than 16, a key over 64 or a string over 16 KB (400); a query string over
  12 KB, a query key over 128, a value over 4 KB or more than 256 pairs (400);
  a header value over 8 KB, headers over 16 KB or more than 100 header lines
  (431). The full table: `verification/public-endpoints.md` "Request size
  bounds". Validation messages quote at most 40 characters of a key.
- **Order re-derivation failures (`order-revalidate` dead letters).** When a
  transfer or sale makes the pollers re-derive the token's other open
  listings, each order is re-derived on its own; one that fails is recorded in
  `poller_dead_letter` with poller `order-revalidate` (key = order id), retried
  by every Seaport poller round, and parked / `STALLED` like any event. The
  event itself is applied and the pollers move on. Re-queue a parked one as
  above.
- **Checks at every start (review 5).** The API invalidates open orders that
  migration 202612080042 quarantined for an impossible counter or salt
  (log "quarantined orders …"), and open orders whose stored counter is above
  their maker's on-chain counter (log "counter check …"; changes nothing when
  more than `ORDER_SHAPE_SWEEP_MAX_SHARE` of the open orders would be
  invalidated). Both are idempotent (decisions 44, 45).
- **Order shape sweep: reading the dry-run.** At every start the API checks
  stored open orders against the order shape rules and logs
  "order shape sweep DRY-RUN (ORDER_SHAPE_SWEEP=enforce invalidates them): …"
  with the count, the share of open orders, the count by rule and up to 20
  order hashes with the failing rule. In every mode those orders are marked
  `seaport_order.shape_failing` and left out of the floor, best listings /
  offers and every list of fillable orders, so they are not advertised even in
  dry-run; an order that passes again is unmarked. List them:
  `SELECT id, hash FROM seaport_order WHERE shape_failing AND status IN ('active', 'unfunded')`.
  Orders stored before the check existed (no `item_index`) are judged only by
  the rules that protect the buyer / seller who fills them; fee amounts are
  never re-checked on stored orders. A legacy order whose `salt` is spelled
  differently (short hex) is also marked. **When to enable enforce**
  (decision 27, product owner 2026-12-08: off by default, the operator decides
  at deployment): when the sample consists of orders you do not want listed
  (look up a few hashes) and the share is what you expect, set
  `ORDER_SHAPE_SWEEP=enforce` and restart the API; it moves them to
  `invalidated` for good and their makers relist. Enforcement changes nothing
  (and logs `ABORTED`) when the chain has no supported currency configured or
  when more than `ORDER_SHAPE_SWEEP_MAX_SHARE` (default 0.05) of the open
  orders would be invalidated. Independently of this setting, every start
  also invalidates, once, open collection offers whose target is not an NFT
  collection this marketplace imports (one warning per offer; a target the
  chain did not answer for is kept and checked at the next start).
- **Upgrading.** `docker compose up` re-runs `migrate`, which applies new
  migrations to the existing database before the server starts.
  - *Migrations of review 3 (2026-12-08).*
    `202612080010_collection_creator_fee_decimals.sql` (CHECK: creator fee has
    at most 2 decimals);
    `202612080020_order_uint_text.sql` (stored order counters rewritten to
    canonical decimals, CHECKs on counter and salt). Since review 4 neither
    stops on existing rows; the rows they used to stop on are handled by the
    migrations below; `202612080021_order_shape_failing.sql` (column
    `seaport_order.shape_failing`); `202612080030_poller_range_read.sql` (table
    `poller_range_read`; history before it counts as final). **Apply
    202612080030 before starting the new poller images**: without the table
    every round fails (`relation "poller_range_read" does not exist`) and the
    pollers stop moving. Compose's `migrate` does it; a deployment that runs
    goose separately must run it first.
  - *Migrations of review 4 (2026-12-08). An upgrade never stops on user
    data any more:* a value the new constraints refuse is normalised when it
    means the same thing, otherwise the row is quarantined, and every changed
    row is recorded. `202612080040_migration_quarantine.sql` (report table
    `migration_quarantine`); `202612080041_collection_creator_fee_quarantine.sql`
    (creator fee with more than 2 decimals: rounded half-down to 2 when within
    0–10; anything else, and a zero / invalid fee recipient, disables that
    collection's creator fee; CHECKs: 0–10, 2 decimals, recipient not zero);
    `202612080042_order_uint_quarantine.sql` (counters / salts spelled
    differently are canonicalised, e.g. `007` → `7`; a value that is not a
    uint256 keeps its text, gets `legacy_quarantined = true` and
    `shape_failing = true` — hidden, still expires; the CHECKs are then
    validated); `202612080043_address_canonical.sql` (every address column
    lowercased and held so by a CHECK `<table>_<column>_canonical`; rows that
    collide after lowercasing under a unique key: the canonical, else oldest,
    row keeps the address, the others are flagged; inventory in
    `verification/sql-inventory.md`); `202612080044_legacy_schema_defaults.sql`
    (new collections default to not verified; `seaport_order_history.seller_inferred`);
    `202612080050_poller_range_target.sql` (table `poller_range_target`, **apply
    before starting the new NFT poller**, which fails every round without it).
    **After the upgrade read the report:**
    `SELECT * FROM migration_quarantine ORDER BY id;` (old value, new value,
    reason per row). A row with `legacy_quarantined = true` was kept as it was
    and is exempt from the canonical-form CHECKs; fix it by hand and clear the
    flag to put it back under them. `scripts/upgrade-test.sh` (a `verify`
    stage) rehearses this on a throwaway database seeded with such rows.
  - *Migrations of review 5 (2026-12-08).* Run them with the API and pollers
    stopped (the compose `migrate` service runs before them).
    `202612080043_address_canonical.sql` is ONE transaction: its ALTER TABLEs
    hold ACCESS EXCLUSIVE locks on `contract`, `currency`, `collections`,
    `user_wallets`, `asset_as_eth_account`, `collection_trading_data`,
    `seaport_order`, `seaport_order_asset` and `seaport_order_history` until it
    commits (reads of those tables wait), and it rewrites every row whose
    address is not lowercase — with data written by the pre-change code that is
    every order item and activity row. Downtime grows with the number of those
    rows (one UPDATE pass per address column; not measured on a
    production-sized database — time it on a copy first). Its 18 CHECKs are
    added NOT VALID; `202612080052_address_checks_validate.sql` validates each
    in its own short transaction (SHARE UPDATE EXCLUSIVE: reads and writes
    continue; if interrupted, `goose up` retries it).
    `202612080051_legacy_quarantine_review5.sql`: hex salts of 1–63 digits
    (written by 202612080042 or the old API) become the 32-byte word
    (0x + 64 digits, same number; reported `202612080051 salt normalised`); a
    quarantined order is always hidden (trigger); databases that ran the
    review-4 text of 0043 converge to the rule below.
    `202612080070_order_sync_cursor.sql` (table `order_sync_cursor`, index
    `seaport_order_start_time_id_index`): the 30 s order-sync task keeps its
    started-orders position in the database instead of process memory, so an
    order whose start time falls in a downtime is still ranked; the first runs
    after the upgrade go once through every offerable order, 500 per run; the
    index is created without CONCURRENTLY (short write lock on
    `seaport_order`).
    **Duplicates after lowercasing** (decision 50, orchestrator default, NOT
    yet confirmed by the product owner): when two rows of `contract`,
    `currency`, `collections` or `user_wallets` are the same address once
    lowercased, the earliest-created row keeps the address (lowercased); the
    others are flagged `legacy_quarantined` and never merged. An ETH wallet
    whose lowercase address is already another chain family's wallet text is
    flagged (the other row is not changed). The application never writes the
    flag and never re-canonicalises such a row on save. The old default
    `owner_address = 'eth'` is set to NULL without a report row (one NOTICE
    with the count).
    **Collections verified only by the old default** (decision 51): they can
    not be told apart from collections the metadata provider confirmed, so
    they are NOT reset. To review and decide:
    `SELECT id, slug, chain_id, contract_address, created_at, updated_at FROM collections WHERE verified_collection ORDER BY created_at;`
    then `UPDATE collections SET verified_collection = false WHERE id IN (…);`.
    **Creator fee recipients now refused** (decision 49: any currency contract
    of the chain): stored settings are not changed; find them with
    `SELECT c.slug, c.creator_fee_address FROM collections c JOIN currency cu ON lower(convert_from(cu.address, 'utf8')) = lower(c.creator_fee_address) WHERE cu.deleted_at IS NULL;`.
    **Databases that ran an earlier text of an edited migration**
    (decision 53): 202512180084, 202612080010, 202612080020 (edited in
    review 4) and 202612080043 (edited in review 5) were changed after they had
    run on the maintainers' development and e2e databases; their earlier texts
    are in `scripts/upgrade-test/applied-before-edit/`, and the upgrade test's
    leg "edited migrations" shows that such a database reaches the same schema
    and rows after the current migrations. To see which text a database ran:
    `SELECT version_id, tstamp FROM goose_db_version WHERE version_id IN (202512180084, 202612080010, 202612080020, 202612080043) ORDER BY 1;`
    — 0084 / 0010 / 0020 applied before 2026-12-07 19:00 UTC and 0043 applied
    before 2026-12-07 21:36 UTC ran the earlier text.
    **Settings:** production compose now requires `PUBLIC_API_BASE_URL` (it
    used to fall back to localhost) and installs dependencies with
    `--frozen-lockfile`; a production deployment whose app and API are sibling
    subdomains must set `AUTH_COOKIE_SAMESITE=lax` (or `none`) before
    upgrading, or the server processes refuse to start with a message saying
    so; the JSON body limit is 256 KB.
  - *Removed and changed settings.* `IS_VERIFY_ORDER` is gone (the order hash
    is always checked; delete it from your env file). `THROTTLER_TRUST_PROXY`
    empty now trusts no proxy (it used to trust loopback and private networks):
    behind a reverse proxy set the number of hops (production compose sets 1).
    `SERVICE_FEE_RATE` with more than 2 decimals now stops the API at start.
    Production compose requires `SSR_FORWARD_SECRET`.
    `AUTH_LOCAL_COOKIE=true` still sets a `Secure` cookie when `APP_URL` is https.
  - *Contracts recorded before this round.* A contract row is now created only
    for a contract that declares ERC-721 / ERC-1155 through ERC-165; existing
    rows are not re-checked (an ERC-20 may have been recorded as an NFT
    contract by the old probe). Audit them with the read-only script
    `apps/server/src/scripts/audit-contract-standards.ts` (ERC-165
    `supportsInterface` through the configured RPC, in a READ ONLY
    transaction; never run automatically; built:
    `node dist/scripts/audit-contract-standards.js [--all]`; its header says how
    to run it); it reports mismatches and changes nothing.
  - *Confirmations.* `EVENT_POLLER_CONFIRMATIONS` defaults to 5 when it is
    unset or empty (it was 0 before review 2). An explicit `0` keeps following
    the head. See "Confirmation delay" above.
  - *Routes now POST.* `api/v3/auth/web3/sign-out`, `api/v3/auth/challenge/get`,
    `api/v3/assets/fetch` and `api/v3/assets/syncCollection` are POST; no GET
    changes state any more, and a cookie-carrying write needs an allowed
    `Origin` (or `Sec-Fetch-Site: same-origin`; `same-site` only with
    `ORIGIN_GUARD_ALLOW_SAME_SITE=true`). Scripts that called them with GET
    must switch. `GET explore/assets_old` is removed.

- **Signed order hash (start-up, review 6, X7).** Orders stored before item positions were
  recorded (`item_index`, 2026-12-07) are repaired at the first start of this version: for each
  one the server tries the orders of its items until the stored parameters hash to the stored
  order hash, and records that order. Orders for which no item order matches (or whose stored
  values are not an order Seaport can carry) are reported and, when still open, invalidated —
  unless more than `ORDER_SHAPE_SWEEP_MAX_SHARE` of the open orders would be (then nothing is
  invalidated and an error is logged). Then every open order is checked: its stored parameters
  must hash to its stored hash; `ORDER_SHAPE_SWEEP=dry-run` (default) reports, `enforce`
  invalidates. Results: `SELECT outcome, count(*) FROM order_signed_item_repair GROUP BY 1;` and
  the log lines "signed item order repair" / "signed order hash check".
- **First start after an upgrade: the signed item order repair (review 7, Y2 / Y5 / Y7).** The
  repair runs in the background at every start, on one replica at a time (job lock). Until an
  order is repaired it is **not shown as buyable and its parameters are not handed out for
  filling** (`seaportOrder: null`, `isFillable: false` in order answers); a recoverable listing
  reappears as soon as the repair reaches it. Read the API log line

  ```
  signed item order repair: N order(s) without item_index looked at, M recovered from the order hash (R not in the order read),
  P not recoverable (Q open), D deferred to the next start; C open unrecoverable order(s) in the log, I invalidated
  ```

  - `M recovered`: fixed, offered again. `R not in the order read`: their items were stored in
    another order than signed (these were unfillable before).
  - `P not recoverable`: no order of the items hashes to the stored hash; open ones are
    invalidated (`I`). If the line says **ABORTED (share limit)**, more than
    `ORDER_SHAPE_SWEEP_MAX_SHARE` of the open orders would have been invalidated: nothing was
    changed, those orders stay open but hidden; look at them before raising the limit.
  - `C open unrecoverable order(s) in the log`: includes orders a previous start found but did not
    get to invalidate (it stopped, or aborted); they are invalidated now (the list is read from
    `order_signed_item_repair` at every start, so a restart in the middle loses nothing).
  - `D deferred`: an order whose search hit its 30 s time box; it stays hidden and is searched
    again at the next start. The search tries the stored order first, then only orders of tied
    items, and yields the event loop as it goes.
  - `signed item order repair: running on another replica (job lock held); skipped here`: normal
    with several API replicas (that replica also skips the hash check and the shape sweep).

  Details: `SELECT outcome, count(*) FROM order_signed_item_repair GROUP BY 1;` and
  `SELECT r.*, o.status FROM order_signed_item_repair r JOIN seaport_order o ON o.id = r.order_id WHERE r.outcome <> 'matched';`
- **Best-order pointers (review 7, migration 202612080095).** `asset_extra.best_listing_order_id`,
  `best_offer_order_id` and `collections.best_collection_offer_order_id` are foreign keys
  (ON DELETE SET NULL; deleting an order also clears the stored best figures). The migration first
  clears pointers that name a deleted order and lists each in `migration_quarantine`
  (`migration = '202612080095'`, `action = 'cleared'`); the next recompute fills them again.
- **Rows attached to a quarantined duplicate (review 6, X21).** When two contract / currency /
  collection rows are one address once lowercased, the upgrade keeps the earliest and flags the
  others; rows that refer to a flagged row by id (assets, order items, traits) stay attached to
  it. List them with `SELECT * FROM legacy_quarantine_children;` and re-point them by hand if they
  belong to the kept row.

- **Chain reads are pinned to a block (review 6, X2).** Every chain read that decides an order's
  state (ownership, balance, approval, Seaport status, counter) is made at an RPC node that has
  reached the block it must be valid for: the event's block, the latest block the pollers have
  saved, and the block the order's current state was derived from
  (`seaport_order.chain_read_block`). A node that is behind gives "try again", never a verdict:
  the pollers record and retry, `POST orders` answers 503, `GET orders/sync` leaves the order as it
  is. The counter-ahead settle time (120 s) is measured in chain time from the block of the
  creation-time counter read (X17); rows stored before that was recorded get it from their first
  re-derivation that finds their counter current (review 7).
- **One read session per derivation; load-balanced RPC endpoints (review 7, Y3 / Y4 / Y9).** A
  derivation of an order's state reads the head once (retried with a jittered backoff, about 1 s
  at most) and pins every read to that block; a backend that has not got the block ("header not
  found") is retried at the same block, a revert is the contract's answer at once. A listing
  derivation costs 1 `eth_blockNumber` + 4 `eth_call` (was 4 + 4); one `POST orders` for a listing
  8 RPC calls (was 18). `POST orders` derives the order's state **before** storing it and stores
  it with that state (`active`, or `unfunded` when the maker has not approved / can not pay):
  there is no re-derivation after the insert any more whose failure left an order `active`. A
  refusal or an `unfunded` verdict is confirmed once at a newer block when a node has one (the
  maker's own approval or purchase may be newer than the block a lagging backend answered). Behind
  a load-balanced endpoint whose backends are a block apart, list / offer / buy / accept / cancel
  work without a 5xx (e2e scenario 31).
- **Saved poller progress above the chain head (review 7, Y6).** A re-forked dev chain, a future
  `EVENT_POLLER_START_BLOCK` or a stale `poller_progress` row leaves a poller with nothing to poll.
  Both pollers log at error level ("the saved progress (block …) is ABOVE the chain head") at the
  first round and every 5 minutes, and never move the progress themselves. Decision reads treat
  it as "node behind" for 2 minutes, then use the highest head seen for the observed part (logged
  at error level each time; the event's block and the order's own last read are never lowered).
  Fix the progress row or the start block.
- **Failed side re-derivations (review 6, X16 / X18).** A listing that could not be re-derived
  after a transfer / sale is in `poller_dead_letter` (poller `order-revalidate`), retried after
  each Seaport poller round's event range (at most 10 rows / 30 s per round; a contract whose reads
  time out is skipped for 10 minutes and logged as "circuit breaker open"). Once parked, the order
  is hidden (not offerable) until an operator re-queues the row and the retry succeeds:
  `UPDATE poller_dead_letter SET status = 'retrying', attempts = 0, next_attempt_at = now() WHERE poller = 'order-revalidate' AND event_key = '<order id>';`
- **Creator fee recipients refused by the deny-list (review 6, decision 58).** At every start the
  API switches off the creator fee of a collection whose stored recipient is the Seaport contract,
  a currency contract of the chain or the collection's own contract (a fee paid there is lost).
  Each such collection is logged (`CreatorFee` warning) and listed:
  `SELECT row_id AS collection_id, old_value AS recipient, reason, created_at FROM migration_quarantine WHERE migration = 'api-start:creator-fee-recipient' ORDER BY id;`
  The fee and recipient stay stored; the owner turns the fee on again with another recipient
  (`PUT collections/:slug` refuses the stored one while the fee is active).
- **Rows a migration kept as they were (`legacy_quarantined`, review 6 X8).** No query fails on
  them any more: every cast or decode of a stored value goes through
  `apps/server/src/core/dao/castable.ts` (a value that is not a number / address reads as NULL and
  is left out; guard `castable.spec.ts`). The same holds for NFT trait values that are not numbers.
- **Quarantined wallets confer nothing (review 9 S2, invariant S57w).** A `user_wallets` row a
  migration flagged `legacy_quarantined` (a later duplicate of another account's address, or not an
  address) is, as an address, the other account's: it cannot sign in, a session naming it is refused
  (401), it gives no order, offer or collection rights and is not shown on the account. The server
  reads wallets only through the `Wallet` model's default scope and `ACTIVE_USER_WALLETS_SQL`
  (`apps/server/src/model/entities/wallet.entity.ts`; guard `wallet-quarantine.review9.spec.ts`).
  An operator resolves such a row by deciding which account the address belongs to: if it is the
  quarantined row's account, move the kept row there (`UPDATE user_wallets SET account_id = … WHERE id = <kept row>`);
  in either case delete the quarantined row (`DELETE FROM user_wallets WHERE id = … AND legacy_quarantined`).
- **API behaviour changes (review 6).** `PUT collections/:slug` by a signed-in account that does
  not own the collection answers **403** (decision 60). Enum query values (`category`:
  listing/offer/auction/bundle/other; `offerType`: Normal/Collection/Specify; any letter case)
  that are not one of them, and a `limit` that is not a positive integer, answer **400** (they
  used to be ignored or defaulted). `page` / `limit` may be omitted on every list endpoint:
  defaults page 1, limit 20 (decision 61). `PUT orders/sync/:chainId/:txHash` takes an optional
  body `{ type?: 'swap'|'sync', data?: { tokenIn, tokenOut, amountIn, amountOut } }` (strings, at
  most 80 characters); anything else is a 400. One query value may be as long as the whole query
  string (12 KB; it was 4 KB, which refused a legitimate trait filter of ~31 CJK traits); the
  collection sidebar accepts at most 50 trait filters (10 KB encoded) and says so.
- **Client: paths, URL state, accepting offers (review 6).** Every API path is built by
  `apiPath(...)` from fixed words and `segment.<kind>(value)` (`apps/client/src/sdk/api/path.ts`):
  each value (collection slug, chain short name, address, token id, chain id, transaction hash) is
  checked against its pattern and encoded as exactly one path segment, so a URL a visitor types can
  never make the server-side renderer request another API route; `src/architecture.test.ts`
  (rule h) refuses any other way of writing a path in `sdk/api/endpoints/**`; an invalid route
  value is a 404. `?search=` holds only the visitor's own filters: what the page owns (the
  collection of a collection page, the chain, the wallet of an account page) is applied last and
  cannot be set from the URL. The accept-offer modal hands over the item you clicked (an item offer
  opened without its item is refused). An offer counts as "better than shown" (no extra click) only
  when it nets you more after fees, and the banner states that net; an offer whose fees exceed the
  marketplace + creator fee policy is refused, in the modal and by the SDK; a different currency
  symbol always needs an explicit "Accept new price" (decision 62). A typed ERC-1155 quantity that
  is not a whole number of at least one is refused with a message (it used to become 1).

## Changing the chain

1. In `apps/server/configs/.env` set `CHAIN_ID`, `CHAIN_NAME` (a key of the
   `Chain` enum in `apps/server/src/common/libs/libs.service.ts`; add one if
   missing), `CHAIN_SHORT_NAME`, `CHAIN_CURRENCY_*`, `CHAIN_BLOCK_TIME_MS`,
   `CHAIN_EXPLORER_URL`, the RPC URLs, `CHAIN_SEAPORT_ADDRESS` (Seaport 1.6 on
   that chain), `CHAIN_MULTICALL_ADDRESS`, and the whitelist under the new
   `NFT_POLLER_WHITELIST_<CHAIN_NAME>`.
2. The chain and its currencies must exist in the database: the rows for
   Soneium come from `db/migrations/202512180080_insert_blockchain_data.sql`
   and `…0081_insert_currency_data.sql`. For another chain add a migration that
   inserts its `blockchain` row and its native and wrapped-native `currency`
   rows.
3. The frontend must be a chain viem knows (`NEXT_PUBLIC_CHAIN_ID`); set
   `NEXT_PUBLIC_WRAPPED_NATIVE_ADDRESS` if the client has no built-in wrapped
   token for it (`apps/client/src/sdk/token/constants.ts`).
4. Start with an empty database or set `EVENT_POLLER_START_BLOCK`; poller
   progress is stored per chain.

## Development and verification

```bash
pnpm install
pnpm verify:quick   # lint, types, unit tests, Compose config (no containers)
pnpm verify         # + TLA+ model check, Postgres-backed tests, e2e on a fork (needs Docker and RPC access, allow 45–60 min)
```

`scripts/verify.sh` stops at the first failing stage and writes
`verification/evidence/<date>-<label>/verify.json` and `summary.md` (flags:
`--quick`, `--no-tlc`, `--no-e2e`, `--no-fault`, `--no-upgrade`, `--no-prod`, `--no-prove-rules`, `--browser`, `--label`; the
full run also proves the lint rules (`prove-rules`), fails when the fork RPC is unreachable (`fork-rpc`, before
the e2e stack) and ends with the `upgrade-test` and `prod-profile` stages, `scripts/prod-profile-check.sh`; the
`ci-workflow` stage, quick mode too, checks the CI workflow is pinned and runs the full gate). CI runs
`scripts/verify.sh --label ci` itself (`.github/workflows/verify.yml`). Individually:

| command | what |
|---|---|
| `pnpm lint`, `pnpm check-types` | both apps (ESLint with boundary rules in `apps/server`, Biome + `src/architecture.test.ts` in `apps/client`) |
| `pnpm --filter @lootex-core/server test`, `pnpm --filter @lootex-core/client test` | unit and property tests |
| `specs/run-tlc.sh` | TLA+ models (Docker; `specs/README.md`) |
| `pnpm test:e2e` | clean e2e stack on an anvil fork, scenarios, Postgres-backed tests, teardown (`e2e/README.md`) |
| `e2e/run.sh up` / `test` / `db-test` / `browser` / `fault` / `down` | the same in steps; `browser` runs the Playwright flows in `e2e/browser/`; `fault` runs the fault-injection suite `e2e/fault/` (every public route under each single-dependency outage; stops and starts services of the stack; verify stage `fault`, not in `--quick`) |
| `scripts/prove-rules.sh` | shows every lint / architecture rule rejects a violation |
| `scripts/upgrade-test.sh` | upgrade rehearsal: the baseline commit `7791f4c4c3d7`'s schema + hostile legacy rows → all migrations → server boot, sweep, expiry; asserts no abort, no loop, and the quarantine report; second leg: the edited migrations' earlier texts then the current ones give the same schema and rows as the direct path (compose project `lootex-upgrade`, ports 25432 / 26379 / 24999; verify stage `upgrade-test`, skipped by `--quick` and `--no-upgrade`) |

**Gates that cannot pass vacuously (review 6, X22).** The full `scripts/verify.sh` runs
`scripts/prove-gates.sh` (stage `prove-gates`, not in `--quick`), which breaks every gate on
purpose (a missing TLC config, an empty test file, zero tests collected, an e2e stack that cannot
start, a corrupt upgrade fixture, a production container that exits, an unreadable lint config,
no fork RPC) and requires each to go red; report `prove-gates.md` in the evidence folder. Every
stage with a count (tests, properties, checks, files) must count more than 0; stages
`lint-config` and `prod-config` run in quick mode too. `E2E_FORK_URL` is a comma-separated list
tried in order (default `https://rpc.soneium.org,https://soneium.drpc.org`,
`scripts/fork-rpc.sh`); an endpoint counts only when it answers for the configured `CHAIN_ID`.
When none answers, verify fails at `fork-rpc`.

Rules for agents and contributors: [`AGENTS.md`](./AGENTS.md).

## Repository layout

```
apps/client/        Next.js frontend; src/sdk is the marketplace SDK (Seaport orders, checked transactions)
apps/server/        NestJS API and the two pollers (src/core/order-state: order state)
db/migrations/      SQL migrations (goose)
e2e/                end-to-end scenarios on an anvil fork, browser flows
specs/              TLA+ models and the TLC runner
verification/       statecharts, invariants, decisions, findings, evidence
scripts/            verify.sh, prove-rules.sh
docker-compose.yml  the full stack; docker-compose.e2e.yml is the fork override
```
