# End-to-end trading tests

Real trades on a local fork, driven through the product's own code: the tests
create, sign, fulfil and cancel orders with the client SDK
(`apps/client/src/sdk`) in the order the UI modals call it, talk to the real
HTTP API, and check both the chain and the order book (API and database).

## Run

```bash
pnpm test:e2e            # clean stack on an anvil fork -> tests -> teardown
```

Needs Docker and `pnpm install` on the host. The e2e stack is its own compose
project (`lootex-e2e`) on its own host ports, so it runs next to the normal
`docker compose up` stack:

| | normal stack | e2e stack |
|---|---|---|
| frontend | 3000 | 13000 |
| API | 2999 | 12999 |
| Postgres | 5432 | 15432 |
| Redis | 6379 | 16379 |
| anvil fork | — | 18545 |
| RPC proxy (control) | — | 18546 |

(`E2E_FRONTEND_PORT`, `E2E_API_PORT`, `E2E_POSTGRES_PORT`, `E2E_REDIS_PORT`,
`E2E_ANVIL_PORT`, `E2E_RPC_PROXY_PORT` move them; with `E2E_PROJECT=<name>` as
well, a second stack runs next to the first, e.g. for parallel work:
`E2E_PROJECT=lootex-e2e-b E2E_API_PORT=13099 … e2e/run.sh up`. Its fork block is
kept in `e2e/.fork-block-<name>`.) The first run downloads the
Foundry image and installs/builds the workspace in its own volumes (a few
minutes); the scenarios take about nine minutes.

While working on a failure, keep the stack up:

```bash
e2e/run.sh up                      # clean database, cache and fork; left running
e2e/run.sh test                    # all scenarios
e2e/run.sh test tests/05           # one file (arguments go to vitest)
e2e/run.sh test tests/12 -t F4     # one test
e2e/run.sh browser                 # Playwright flows in a headless browser with an injected wallet (e2e/browser)
                                   # screenshots: e2e/browser/screenshots (E2E_SCREENSHOT_DIR); pnpm test:browser runs the same
e2e/run.sh db-test                 # the server's Postgres-backed tests (apps/server, *.dbtest.ts)
e2e/run.sh rebuild                 # after a server change: migrate, recompile, restart
e2e/run.sh down                    # remove the stack and its volumes
```

`up` starts from an empty database and a fresh fork but keeps the dependency and
build volumes; `down` removes those as well. The scenarios can be run again on
the same stack: they move the tokens they need back to the test wallets, mint
fresh ERC-1155 ids, and do not assume that no earlier order exists. (After a run
that was interrupted in the middle of a fault-injection test, `e2e/run.sh up` is
the quickest way back to a known state.)

## What runs

`docker-compose.e2e.yml` is an override for `docker-compose.yml`, started as a
separate compose project (`lootex-e2e`), so its database and volumes never mix
with the normal stack. It adds:

- `anvil` (Foundry image): a fork of Soneium mainnet at a recent block, chain
  id unchanged (1868), one block per second, on `localhost:8545`;
- `rpc-proxy` (`helpers/rpc-proxy.mjs`): every server process reaches the fork
  through it, each under its own path (`/api`, `/poller`, `/nft`), so that a
  scenario can inject an RPC failure or a stale answer into one process (see
  "Fault injection");
- server and pollers pointed at the fork, `EVENT_POLLER_START_BLOCK` at the
  fork block, the whitelist narrowed to token ids 0-49 of the default
  collection (40-49: scenario 15 and the browser flows) plus an ERC-1155
  fixture (`contracts/E2E1155.sol`) and a burnable ERC-721 fixture
  (`contracts/E2E721.sol`), both placed on the fork with `anvil_setCode`
  (compiled runtime bytecode in `fixtures/`).

`E2E_FORK_URL` selects the RPC endpoint(s) to fork from: a comma-separated list
tried in order (default `https://rpc.soneium.org,https://soneium.drpc.org`,
`scripts/fork-rpc.sh`). The first one that answers `eth_chainId` with the configured
`CHAIN_ID` and `eth_blockNumber` is used; when none does, `e2e/run.sh up` fails
(it never runs against nothing). `E2E_PROVE_BREAK=stack` is for
`scripts/prove-gates.sh` only: the stack's first `compose up` then asks for an image
that does not exist.

Test wallets are anvil's default funded accounts. NFTs are taken from their
mainnet holders with `anvil_impersonateAccount`, WETH comes from `deposit()`.
`helpers/global-setup.ts` refuses to run against anything that is not anvil.

## Scenarios

| File | Covers |
| --- | --- |
| `01-listing` | listing for ETH bought as a single order; the same without the client's `orders/sync` call (pollers only) |
| `03-offer` | WETH offer accepted by the owner; `orders/account/received-offer` |
| `04-cancel` | on-chain cancel, with and without `orders/sync`; buying afterwards fails cleanly |
| `05-cart` | two sellers in one `fulfillAvailableAdvancedOrders`; one of the two cancelled first; bulk-signed listings |
| `06-marketplace-fee` | `SERVICE_FEE_RATE=2.5` on a listing and an offer (the API is restarted with the fee); orders that omit or underpay the fee are rejected; no fee item when it is 0 |
| `07-creator-fee` | creator fee set by the collection owner through the API, paid on a listing and an offer; a listing without it is rejected; the update route accepts what the read route returns |
| `08-stale-orders` | NFT transferred away after listing; offer surviving a change of owner; two listings of one NFT; expiry |
| `09-api-abuse` | tampered signature, foreign Seaport address, token not owned, replay, other chain id: all 4xx, nothing stored |
| `10-erc1155` | ERC-1155 listing filled partially, then completely |
| `11-frontend` | asset, user and collection pages answer 200; the API calls their order panels make return the right prices |
| `12-findings` | one scenario per finding F1–F10 of `verification/tlc-findings.md` (F8 is a Postgres-backed test, `e2e/run.sh db-test`): stale `orders/sync`, replayed and forged transactions, failed and interrupted poller handlers, ERC-1155 listings and balances, concurrent sign-in |
| `13-decisions` | the product decisions of `verification/decisions.md`: disable by id and final, no revival, filled wins over a later cancel, one floor, orders dead on chain rejected |
| `14-gaps` | an offer whose bidder no longer has the WETH is not shown, and is shown again when funded |
| `15-operations` | poison pill: an event either poller can not apply is retried, parked in `poller_dead_letter` (pollers restarted with `EVENT_POLLER_MAX_ATTEMPTS=3`), the poller moves on, the operator endpoint lists it, a re-queue applies it; an ERC-721 burn seen by the NFT poller invalidates the burned token's listing |
| `16`–`27` | order shape, auth, public endpoints, pollers, API surface, poller lag, hostile input, order-sync bounds, error disclosure, ERC-1155 offer seller, fee recipients, route × field matrix (see each file's header) |
| `28-legacy-live-chain` | legacy rows (the upgrade test's spellings, brought to their post-upgrade state by running the Up SQL of migrations 0040–0044 over them, `helpers/legacy-seed.ts`) on the live fork: sale, cancel, transfer, expiry and `incrementCounter` touching them; both pollers keep advancing, every event is applied; counter-ahead and quarantined orders are invalidated, a wallet collision kept apart (review 5 V1, GAP 1c) |
| `29-size-bounds` | oversized body / query / header requests answered at once with a constant body (a 1 MB JSON key, a 200 KB parsed key) while a concurrent request is served; nothing echoed in the answer or the log (review 5 V2) |
| `30-client-contract` | every request the client's API layer can send (`apps/client/src/api-contract/client-requests.ts`: every endpoint, every sort / filter option, decimals, booleans, lists, omitted optionals) is accepted by the real server (2xx or its documented 4xx); a new endpoint or option is a type error / red test until it has a sample (review 5 V3, GAP 1a) |
| `31-lagging-backend` | the RPC endpoint balanced round robin over a backend at the head and one a block behind (rpc-proxy `lag` rule for the API and both pollers): list, offer (also an unpayable one: stored `unfunded` by POST orders itself), buy, accept and cancel with zero 5xx, every order as the chain says, the pollers advance; also prints the RPC calls of one POST orders / one GET orders/sync (review 7 Y3 / Y4) |
| `32-redis-roles` | the cache store full or down and the state store full: sign-in, the pollers and the asset / collection pages keep working; a full state store answers 503 with `Retry-After` and recovers (review 7 Y1) |

Browser flows (`e2e/browser/`, `e2e/run.sh browser`): `flows.spec.ts` (list, buy, offer, cancel through the UI), `b7-list-changes.spec.ts` (the trade the modal shows is the trade signed), `collection-controls.spec.ts` (every collection page control — decimal price range, each sort, status, trait, search, infinite scroll, a reloaded filtered link — renders rows and no response is 4xx/5xx; token ids 42, 45, 49), `review5-trade-defaults.spec.ts` (ERC-1155 purchase starts at 1 unit, a cheaper price needs no acceptance, the creator-fee dialog sends only its fields, ERC-1155 transfer quantity; anvil account 9).

Measured delays (poller reaction times) are printed as `[scenario N] ...`.

## Fault injection

`helpers/rpc-proxy.mjs` sits between the server processes and anvil. A scenario
adds a rule through `rpcFault` (`helpers/harness.ts`):

```ts
const rule = await rpcFault.add({
  client: 'poller',               // 'api' | 'poller' | 'nft': which process
  method: 'eth_call',             // JSON-RPC method
  dataIncludes: GET_ORDER_STATUS_SELECTOR, // optional: part of the call data
  action: 'fail',                 // 'fail': JSON-RPC error; 'hold': answer kept back
  times: 1,                       // optional: only the first N matching requests
});
// ...
await rpcFault.remove(rule);      // also delivers what a 'hold' rule kept back
```

`hold` asks anvil at once and delivers the answer when the rule is removed: the
process gets a correct but stale read. `lag` (no method / data match; `blocks`, default 1)
plays a load-balanced endpoint whose second backend is `blocks` behind the head:
the client's requests go to the two backends in turn, and the one behind answers
`eth_blockNumber` with its own head, a call pinned to a block it lacks with
`header not found`, a newer header / receipt with `null` and no logs above its
head (scenario 31). `afterEach(() => rpcFault.clear())` keeps
a failed test from leaving a rule behind. Hostile fixtures (`LOG_EMITTER`, a
contract that emits any log it is told to; `FAKE_SEAPORT`, a contract that
answers "cancelled") are placed on the fork by `installHostileContracts()`.

## Dependency outages (`e2e/fault/`, review 8)

`e2e/run.sh fault` runs `fault/33-fault-injection.test.ts` on the running
stack (its own verify stage `fault`; not part of `e2e/run.sh test`, because it
stops services). For each outage - state Redis stopped, cache Redis stopped,
every RPC call failing (proxy `fail`), every RPC call held (proxy `hold`), RPC
lagging 3 blocks (proxy `lag`) - it sends every public route of
`fixtures/route-matrix.json` once with valid samples plus a signed listing to
`POST orders`, moves a token on chain, and checks: each answer within the
outage's bound (`BOUND_MS`, = `verification/public-endpoints.md` "Dependency
outages"), status 2xx, 503 + `Retry-After`, or the 4xx the same request gets
with everything up; never 500. After the dependency is back: the pollers show
the moved token's owner and reach the head, sign-in works, and no order status
or best-order pointer changed unless its order ended by the clock (S54).
`FAULT_REPORT=<file>` writes one JSON line per outage with every answer.
