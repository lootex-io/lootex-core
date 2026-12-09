# W2 handoffs (round 8)

Exact edits for files W2 does not own. Paths from the repo root.

## H1 (coordinator) — `specs/run-tlc.sh`: run the new configs and guards, recognise a violated step property

Why: W2 added `OrderLifecycle.infra.cfg`, `OrderLifecycle.infra.step.cfg`, `ReadSession.lag.cfg` and the as-found guards `infraNoVerdict`, `continuousLag`, `strictNoClamp`. The default run (and `scripts/verify.sh`) does not run the new configs until they are listed; `--as-found` does not put the new guards back until they are in `ALL_GUARDS`. TLC reports a violated ACTION property as "Action property X is violated"; the script's pattern does not match it, so `--as-found-only infraNoVerdict OrderLifecycle.infra.step.cfg` ends in an ERROR line instead of `VIOLATED ... S10_InfraErrorChangesNothing` (the raw TLC output is in `red/A2-tlc-asfound-infraNoVerdict-S10.trace.txt`). Default runs (all HELD) are not affected.

1. old (line 71):
```
        OrderLifecycle.lag.cfg OrderLifecycle.lag.live.cfg OrderLifecycle.create.cfg
```
new:
```
        OrderLifecycle.lag.cfg OrderLifecycle.lag.live.cfg OrderLifecycle.create.cfg
        OrderLifecycle.infra.cfg OrderLifecycle.infra.step.cfg
```
2. old (line 81):
```
        ReadSession.cfg ReadSession.revert.cfg ReadSession.stale.cfg
```
new:
```
        ReadSession.cfg ReadSession.revert.cfg ReadSession.stale.cfg ReadSession.lag.cfg
```
3. In `ALL_GUARDS`, old:
```
"logDriven", "offerNeedsIndex", "serveNeedsIndex", "conflictSafe"}'
```
new:
```
"logDriven", "offerNeedsIndex", "serveNeedsIndex", "conflictSafe", "infraNoVerdict", "continuousLag", "strictNoClamp"}'
```
(if another worker appended guards to that line first, append these three to the end of the set instead)
4. old (line 141):
```
    bad="$(grep -oE '(Invariant [A-Za-z0-9_]+ is violated|Temporal property [A-Za-z0-9_]+ was violated|Temporal properties [A-Za-z0-9_]+)' "$log" | head -1 | sed -E 's/^(Invariant|Temporal property|Temporal properties) ([A-Za-z0-9_]+).*/\2/' || true)"
```
new:
```
    bad="$(grep -oE '(Invariant [A-Za-z0-9_]+ is violated|Action property [A-Za-z0-9_]+ is violated|Temporal property [A-Za-z0-9_]+ was violated|Temporal properties [A-Za-z0-9_]+)' "$log" | head -1 | sed -E 's/^(Invariant|Action property|Temporal property|Temporal properties) ([A-Za-z0-9_]+).*/\2/' || true)"
```
After 1–4: `specs/run-tlc.sh` (default) should still give exactly the two expected violations (W2 ran the 24 OrderLifecycle / ReadSession configs incl. the new ones explicitly: only `OrderLifecycle.product P2_…` and `OrderLifecycle.strict S5_…_Strict` violated), and `specs/run-tlc.sh --as-found-only infraNoVerdict OrderLifecycle.infra.step.cfg` should print `VIOLATED OrderLifecycle.infra.step S10_InfraErrorChangesNothing`.

## H2 (coordinator / owner of `apps/server/src/core/exception/all-exception.filter.ts`) — A2/A3: any infrastructure error is a 503, never a 500

Why: the filter maps only Redis failures to 503. A raw `TransientError` (RPC node / network, "node behind") or a Postgres outage (Sequelize `ConnectionError`, SQLSTATE 08/53/57…) that reaches it from a path without its own mapping is a 500. `isInfrastructureError` / `asUnavailable` (W2, `common/errors/infrastructure-errors.ts`) classify by type and give a 503 with `retryAfterSeconds` (the filter already sends that as `Retry-After`).

old:
```
    const exception =
      !(thrown instanceof HttpException) && isRedisUnavailable(thrown)
        ? new StateStoreUnavailableError('command', thrown)
        : thrown;
```
new:
```
    const exception =
      !(thrown instanceof HttpException) && isRedisUnavailable(thrown)
        ? new StateStoreUnavailableError('command', thrown)
        : !(thrown instanceof HttpException) && isInfrastructureError(thrown)
          ? asUnavailable('request', thrown)
          : thrown;
```
plus the import:
```
import { asUnavailable, isInfrastructureError } from '@/common/errors/infrastructure-errors';
```
(Test: `errorResponseBody` / filter spec with `new TransientError('x')` and `new ConnectionRefusedError(new Error('x'))` → 503 + Retry-After.)

## H3 (coordinator; `apps/server/src/common/utils/poller-retry.ts` has no owner this round) — Z15 at the RPC boundary

Why: Z15 is fixed for every order-state decision (`OrderStateService.isRevert` → `isContractRevert`; a non-revert in `pinnedCall` / `callAt` is wrapped as `TransientError`). The RPC boundary classifier `isNodeFailure` still uses `REVERT_TEXT = /execution reverted|\brevert/i` anywhere in the node's text: a gateway error that mentions "revert" ("upstream reverted to standby", "reverted by rate limiter") passed through `fromRpc` (the pollers' own reads) is "deterministic", counts toward EVENT_POLLER_MAX_ATTEMPTS and can PARK a healthy event. Suggested: the same rule as `isContractRevert` (JSON-RPC code 3, revert data, or a message that STARTS with "execution reverted").

old:
```
const REVERT_TEXT = /execution reverted|\brevert/i;
```
new:
```
// review 8 Z15: only a message that STARTS with "execution reverted" (a
// gateway text that merely mentions "revert" is the node's failure)
const REVERT_TEXT = /^\s*execution reverted\b/i;
```
and in `isNodeFailure`, the `nodeSaid` test must look at each part on its own and at the JSON-RPC error inside an HTTP `body` (it currently joins the parts and tests the raw body text). Simplest: replace the CALL_EXCEPTION block's last line
```
    return !revertData && !REVERT_TEXT.test(nodeSaid);
```
with
```
    return !revertData && !isContractRevert(callException);
```
importing `isContractRevert` lazily (`require('@/common/errors/infrastructure-errors')` inside the function, the module imports `TransientError` from here). Existing tests that must stay green: `poller-retry.spec.ts` "tells an RPC / network failure from a handler failure", `poller-retry.s17.spec.ts` (W2 checked the fixtures: all of their reverts start with "execution reverted" or carry revert data). Add: `{ code: 'CALL_EXCEPTION', data: '0x', error: { body: '{"error":{"code":-32000,"message":"gateway: request reverted by rate limiter"}}' } }` is transient.

## H4 (coordinator) — `verification/public-endpoints.md` lines (W2's measured / stated bounds)

`POST api/v3/orders` and `POST api/v3/orders/bulk` (append to their cost column):
> Review 8 Z6: one read session and at most one confirmation at a newer block per REQUEST (shared by all orders of a bulk); RPC calls at most `creationRpcBound(n)` = 2·(HEAD_ATTEMPTS + CALL_ATTEMPTS) + n·(2·(2 + 2·items)·CALL_ATTEMPTS + 8) + 1 for n orders of one offer item each (n = 1: 57; n = 50: 2,017) — measured: 12 unfunded offers in one bulk, 115 calls / 3.5 s (e2e 36; as found 159 calls with 54 `eth_blockNumber` / 10.9 s for the same request, and ~1 s more per unfunded order); at most 20 open `unfunded` orders per maker (400, nothing stored; implementer's choice `MAX_OPEN_UNFUNDED_PER_MAKER`); no LIST / OFFER activity row for an order stored `unfunded`; a state store / RPC / Postgres failure is 503 + Retry-After, never the 400 "Order(s) not accepted" (A2).

`GET api/v3/orders/collection-offer`:
> Review 8 Z11 / Z12(a): `force=true` has the strict throttle (a tenth of the global limit; the plain read keeps the global one) and writes its key only for an existing, not blocked collection (unknown slug: 404, nothing written; as found the key was written first and the 404 was swallowed into 200 `none`); a state store / RPC / Postgres failure is 503 + Retry-After (as found 200 with no best offer, `collections.best_collection_offer_order_id` set NULL and `none` cached for 15 s).

`POST api/v3/auth/challenge/get`:
> Review 8 Z12: a global cap of `MAX_LIVE_CHALLENGES` = 50,000 live challenges (implementer's choice, ~40 MB of the 256 MB state store): past it 503 + `Retry-After` (seconds until the older 180 s window ends), nothing stored.

`POST api/v3/auth/web3/sign-in`:
> Review 8 A2: an RPC failure during the ERC-1271 check is 503 + Retry-After, not "invalid signature".

State-store inventory (the table "What a stranger's requests add"), rows to set / add:

| key | written by | TTL | size | bound |
|---|---|---|---|---|
| `LOOTEX_ID_CHALLENGE:ETH:nonce:<nonce>` (the table calls it `auth:challenge:<nonce>`) | `POST auth/challenge/get` | 180 s | ~0.7 KB | ≤ 180 per client address at the strict limit; **globally ≤ 50,000 live (`MAX_LIVE_CHALLENGES`), ~40 MB** |
| `LOOTEX_ID_CHALLENGE_COUNT:<window>` (new) | `POST auth/challenge/get` | 360 s | < 0.1 KB | 2 keys live (current and previous 180 s window) |
| `collection:best:collection_offer:<slug>:force` | `GET orders/collection-offer?force=true` | 30 s | < 0.1 KB | one per EXISTING collection (checked before the write), strict throttle |
| `order:revalidate:<id>` | read paths that re-check an order (incl. the best collection offer) | 15 s | < 0.1 KB | one per existing open order (unchanged) |

and in the prose under it, replace "Not bounded by construction: the number of distinct client addresses; 256 MB holds the strict-limit traffic of roughly 1,000 addresses sustained for the challenge TTL." with:
> The challenges are bounded by construction (review 8 Z12: at most 50,000 live, ~40 MB); the other request-written families are bounded per existing row (collection, open order) or per client address with a short TTL.

## H5 (coordinator) — PUT orders/sync and the progress-ahead clamp (Z10, not done)

`GET orders/sync` and POST orders now read `strictly` (never clamped). `PUT orders/sync/:chainId/:txHash` names the event's block (`atBlock`), which is never lowered; the clamp could still lower only the "latest observed" part of its requirement, after a continuous lag of 2 min. Making it strict too needs a `strict` flag through `OrderService.handleOrderFulfilledEvent` / `handleOrderCancelledEvent` (W2's) and `AssetDao.syncOwnershipFromChain` (`core/dao/asset-dao.ts`, no owner this round) down to `revalidateListingsOfAsset`. Not done; listed as an open item.

## H6 (coordinator) — e2e numbering

W2 added `e2e/tests/36-bulk-create-bounds.test.ts` (34 and 35 were taken by other workers this round). Rename if another worker also used 36.
