# Trust pyramid — plan for the remaining layers

> **Status (2026-12-07, later): landed.** The drafts in `verification/proposed/`
> were adapted to the current tree and moved to their places:
> `apps/server/.eslintrc.cjs`, `apps/client/biome.json` +
> `apps/client/src/architecture.test.ts`, `scripts/verify.sh`, `AGENTS.md`,
> `.github/workflows/verify.yml`; `scripts/prove-rules.sh` shows every rule
> rejects a violation. The numbers below are those of the plan, not of today.

For the worker who picks this up after the code freeze. The method is the one
from Lauren Tan's talk: make the wrong thing impossible in the **design**, reject
what is left with **static analysis**, **verify** properties with tests and
models, keep **rules for agents** for what no machine can check, and let a
**human review evidence**, not diffs. A mistake should move *down* this list: a
bug found in review becomes a test, a test that keeps being needed becomes a lint
rule or a type.

What exists today (2026-12-07): statecharts, invariants, three TLA+ models with a
one-command runner, a baseline of TLC results. `apps/server` has ESLint installed
but **no config** (`apps/server/package.json:20` runs `eslint --fix` with nothing
to enforce), `strictNullChecks` off (`apps/server/tsconfig.json:24`); `apps/client`
has Biome with the recommended set and 9 vitest files; `e2e/` has 10 test files
(scenarios 1–11) against an anvil fork (`e2e/run.sh`); there is no CI workflow and no
`scripts/` directory.

All numbers below are from dry runs on the snapshot of 17:42 (see
`evidence/2026-12-07-tlc-baseline/eslint-proposed-dry-run.txt`); paths are relative
to `apps/server/src/` unless they start with `apps/`.

## 0. Order of work (value per effort)

| # | step | fixes / prevents | effort |
|---|---|---|---|
| 1 | Three one-line guards: emitter check in client sync (F3), `ownerOf` instead of `to` (F2), compare with the fresh amount (F1b) | the three findings anyone can trigger from the public API | S |
| 2 | `scripts/verify.sh` + server ESLint config with R1, R3, R6 as errors, the rest as warnings; CI job that runs it | stops new raw order writes and un-awaited handlers from landing | S |
| 3 | e2e scenarios for F2, F3, F6 and a poller-outage scenario (section 3) | turns the model's counterexamples into regression tests against the real stack | S–M |
| 4 | D1 order-state module + property-based tests of the pure transition function | F1, S1, S3; makes R3 enforceable | M |
| 5 | D4 event inbox (replaces "log and skip", the Redis key and history-as-marker) | F4, F5, F9; S7 and L1 become true by construction | M–L |
| 6 | D5 single-statement best-order recompute; fix the cron's `LIMIT 1000` (C1) | F8, C1 | S |
| 7 | D3 Seaport gateway, D2 chain facts, D6 checked transactions in the client | removes the loose-address / loose-owner API shapes | M each |
| 8 | Product answers to questions 1–12 / 13–17, then make the chosen answers invariants | P1–P14 | depends |

Steps 1–3 do not need any product decision. Step 4 needs question 3 answered if
a `status` column is wanted.

## 1. Codebase design — make the wrong thing impossible

**D1. One place that changes an order's state.** *(M)*
Now: 10 raw writes of the four flags in 5 files, each with its own idea of a guard —
`api/v3/order/order.service.ts:2102`, `:2725`, `:3955`, `:4133`, `:4505`;
`microservice/event-poller/event-poller.service.ts:432`, `:467`;
`core/dao/order-dao.ts:483`; `core/dao/asset-dao.ts:723`;
`api/v3/asset/asset.service.ts:996`. The one at `:2725` writes all four flags from
a snapshot (F1).
Proposed: `core/order-state/` with a **pure** function
`next(state, event): state | Rejected` that is the transition table of
`statechart-order.md` (events: `Filled{remaining}`, `Cancelled`, `CounterBumped`,
`MakerDisabled`, `OwnerChanged{holdsRemaining}`, `Expired`, `Resynced{chainStatus}`),
and one `applyOrderEvent(orderId, event)` that runs
`SELECT … FOR UPDATE` → `next` → `UPDATE` in a transaction and returns the affected
asset ids. Cancelled and Filled are absorbing in `next`; nothing else may write the
columns (lint R3). If the product wants the states told apart (question 3), add a
`status` + `inactive_reason` column in the same step.

**D2. Chain facts carry the block they were read at.** *(M)*
Now: the ERC-721 owner is written from a caller-supplied `toAddress`
(`api/v3/asset/asset.service.ts:2195-2309`, `core/dao/asset-dao.ts:731-843`), and
there is a third, unused copy of the same function at `core/dao/order-dao.ts:199`.
Proposed: delete the `toAddress` parameter for ERC-721; one
`OwnerStore.setFromChain(asset, { owner, atBlock })` whose UPDATE has
`WHERE observed_block <= :atBlock` (new column on `asset_as_eth_account`). The type
`ChainFact<T> = { value: T; atBlock: number }` can only be produced by the RPC
gateway, so "owner from an event argument" does not type-check.

**D3. Seaport is one object bound to the configured address.** *(S–M)*
Now: the contract address and chain id travel as loose values from the request to
the RPC call — `SyncOrderDTO.exchangeAddress` (`api/v3/order/order.dto.ts:524`) →
`order.service.ts:2542` → `new ethers.Contract(exchangeAddress, Seaport_ABI, …)`
(`core/dao/order-dao.ts:501`); `getOrderHash` builds its own (`order.service.ts:1260-1284`);
receipt logs are matched by `topics[0]` only (`:3051`, `:3081`). `assertOrderTarget`
(`:214`) fixes creation but each new call site has to remember it.
Proposed: `SeaportGateway` (constructed from `ActiveChainConfig`, no address
parameter anywhere) with `orderStatus(hash)`, `orderHash(components)`,
`validate(orders)` and `parseReceipt(receipt): SeaportEvent[]` that drops logs of
other emitters. Remove `exchangeAddress` and `chainId` from `SyncOrderDTO` and from
the internal signatures (single chain); keep them in responses only.

**D4. Events go through an inbox, not through "try, log, move on".** *(M–L)*
Now: three overlapping mechanisms decide whether an event was handled — the Redis
key set *before* the work (`event-poller.service.ts:357-365`), the SALE history row
written *before* the order update and used as an early return
(`order.service.ts:3635`, `:3896`), and `saveProgress` after a `.catch` that
swallows failures (`:325-332`).
Proposed: table `seaport_event (chain_id, tx_hash, log_index UNIQUE, kind, payload,
status pending|applied|failed, attempts, last_error)`. Poller and client sync only
**insert** (idempotent by the unique key) and the poller advances its checkpoint
after the inserts committed. One worker applies pending rows: history row + D1
transition + `status='applied'` in one transaction; failures stay `pending` with a
backoff and become visible (`failed` after N attempts, a metric, an admin list).
The Redis key and the early return go away. `PollerProgress.tla` with
`{"retry","keyAfterHandle"}` is the model of the target behaviour.

**D5. Derived values are recomputed by one statement, and callers cannot forget.** *(S)*
Now: `updateAssetExtraBestOrderByAssetId` is a SELECT then an UPDATE
(`core/dao/asset-extra-dao.ts:147-184`), called without `await` from four places
(`order.service.ts:611`, `:2749`, `:4088`, `:4517`) and skipped by others
(expiry sweep, `asset.service.ts:1003`, `order-dao.ts:478`).
Proposed: `applyOrderEvent` (D1) returns `AffectedAssets`; the only way to commit
is `orderState.commit(affected)`, which runs
`UPDATE asset_extra SET best_listing_order_id = (SELECT … LIMIT 1), … WHERE asset_id = ANY(:ids)`
in the same transaction. The cron keeps a safety net but selects by
`asset_extra` join instead of `LIMIT 1000` over all dead orders (C1).

**D6. The client can only send transactions that were checked.** *(S–M)*
Now: the SDK builds and asserts the fulfilment
(`apps/client/src/sdk/marketplace/marketplace.ts:303-309`,
`fulfill-orders.ts:146-165`), but what goes to the wallet is whatever
`buildTransaction()` returned, passed to `useSendTransaction` in 7 feature files
(17 call sites, e.g. `apps/client/src/features/purchase/purchase-modal.tsx:218,254`),
and three features call the sync endpoint by raw path (`purchase-modal.tsx:260`,
`accept-offer-modal.tsx:281`, `transfer-modal.tsx:148`).
Proposed: a branded type `CheckedTransaction` that only the SDK's asserting
builders can create (approve: spender is the configured Seaport; fulfil: target and
value; cancel: target), one hook `useSendChecked(tx: CheckedTransaction)` in
`sdk/`, and `apiClient.misc.syncTxHash` as the only way to report a transaction.

## 2. Static analysis — reject what is left

### Server: `apps/server/.eslintrc.cjs`

The full proposed file is `verification/proposed/server.eslintrc.cjs`; it was run
against the tree without `--fix` (3.9 s, 211 files).

| rule | snippet | existing violations |
|---|---|---|
| R1 no un-awaited promise | `'@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: true }]` | **89** |
| R2 no `process.env` outside the config module | `'no-restricted-properties': ['error', { object: 'process', property: 'env', message: 'Read configuration through @/configuration.' }]` + `overrides: [{ files: ['src/configuration/**'], rules: { 'no-restricted-properties': 'off' } }]` | **21** (13 of them in `common/utils/chain.config.ts`, which should move into `configuration/`) |
| R3 no direct order-state write | `'no-restricted-syntax'`: `CallExpression[callee.property.name=/^(update\|bulkCreate\|upsert)$/][callee.object.property.name='seaportOrderRepository']` and `AssignmentExpression[left.type='MemberExpression'][left.property.name=/^(isFillable\|isCancelled\|isExpired\|isValidated)$/]`, off for `src/core/order-state/**` | **11** (the 10 writes of D1 + 1 false positive: a where-clause object at `api/v3/asset/asset.service.ts:1220`) |
| R4 no address literal outside constants | `'no-restricted-syntax'`: `Literal[value=/^0x[0-9a-fA-F]{40}$/]`, off for `**/constants.ts`, `chain.config.ts`, `model/seeders/**` | **22** |
| R5 no chain id literal | `BinaryExpression[operator=/^[!=]==?$/][left.property.name=/^chain_?[iI]d$/][right.type='Literal']`, `Property[key.name=/^chain_?[iI]d$/][value.type='Literal']` | **2** |
| R6 no Seaport contract object outside the gateway | `NewExpression[callee.object.name='ethers'][callee.property.name='Contract'][arguments.1.name=/^(Seaport_ABI\|SEAPORT_ABI)$/]` | **3** |
| R7 no `console.*` | `'no-console': 'error'` | **30** |
| R8 `core/`, `model/`, `common/` do not import from `api/` | `overrides: [{ files: ['src/core/**','src/model/**','src/common/**'], rules: { 'no-restricted-imports': ['error', { patterns: [{ group: ['@/api/*','**/api/v3/*'] }] }] } }]` | **13** |
| R9 pollers and tasks do not import controllers or DTOs | same with `group: ['@/api/**/*.controller','@/api/**/*.dto']` for `src/microservice/**`, `src/tasks/**` | **0** (locks it in) |

Adoption: R3, R6, R9 as `error` at once with the existing sites listed in an
`overrides` allow-list that only shrinks; R1 as `error` after one pass through the
89 (each is either a missing `await` or needs `void` with a reason — the un-awaited
recompute calls are part of F8); R2, R4, R5, R7, R8 as `warn` until D3 and the
config move are done. Remove `--fix` from the `lint` script: a check must not edit.

### Client: Biome 1.9.4 (`apps/client/biome.json`)

Dry run with `verification/proposed/client.biome.json`:

| rule | snippet | existing violations |
|---|---|---|
| B1 no `process.env` outside config/constants | `"nursery": { "noProcessEnv": "error" }` + `overrides` turning it off for `src/lib/config.ts`, `src/sdk/chains/constants.ts`, `src/sdk/seaport/constants.ts`, `src/sdk/token/constants.ts` | **8** (in `lib/image.ts`, `lib/lootex.ts`, `components/ui/infinte-scroll.tsx`) |
| B2 no `console.*` | `"suspicious": { "noConsole": "error" }` | **16** |

Biome 1.9 cannot restrict imports by path pattern (`noRestrictedImports` takes
exact module names). Dependency boundaries therefore go into one vitest file,
`apps/client/src/architecture.test.ts`, which needs no new dependency:

```ts
import { readFileSync } from 'node:fs';
import { globSync } from 'node:fs';           // Node >= 22; else a 10-line walker
import { describe, expect, it } from 'vitest';

const imports = (dir: string) =>
  globSync(`src/${dir}/**/*.{ts,tsx}`)
    .filter((f) => !f.includes('.test.'))
    .flatMap((f) =>
      [...readFileSync(f, 'utf8').matchAll(/from ['"](@\/[^'"]+)['"]/g)].map(
        (m) => ({ file: f, target: m[1] }),
      ),
    );
const offenders = (dir: string, banned: RegExp) =>
  imports(dir).filter((i) => banned.test(i.target)).map((i) => `${i.file} -> ${i.target}`);

describe('dependency boundaries', () => {
  it('sdk/ imports nothing from the app', () =>
    expect(offenders('sdk', /^@\/(features|components|app|hooks|lib)\b/)).toEqual([]));
  it('components/, hooks/, lib/, utils/ do not import features/', () =>
    expect(['components', 'hooks', 'lib', 'utils'].flatMap((d) => offenders(d, /^@\/features\b/))).toEqual(ALLOWED));
  it('only sdk/ talks to the wallet and builds /v3 paths', () => { /* grep sendTransaction|writeContract|`/v3/ */ });
});
```

| boundary | existing violations |
|---|---|
| `sdk/` → `features/`, `components/`, `app/`, `hooks/`, `lib/` | **0** (lock it in) |
| `components/` → `features/` | **7** |
| one feature → another feature | **7** (e.g. `features/asset/listings/columns.tsx:4` → `purchase`) — allow via an explicit list, or move the shared modals to `components/` |
| `sendTransaction` / `writeContract` outside `sdk/` | **17** in 7 feature files (becomes 0 with D6) |
| raw `/v3/…` path outside `sdk/` | **3** |

### Types

* Server `strictNullChecks` is off. Turning it on is the single biggest static
  win and also the biggest diff; do it per directory with a second tsconfig that
  CI type-checks (`core/order-state/**` first, since it will be new code), not as a
  flag day.
* New code in `core/order-state` takes `OrderEvent` as a discriminated union and
  ends its `switch` with `const _: never = event` so that a new event without a
  transition does not compile.

## 3. Verification — which property is checked where

Property-based testing: **no library is present** in either package; add
`fast-check` (devDependency of `apps/server`, works with the existing jest). Unit
tests run without database or chain; e2e is the existing anvil-fork harness.

| property | unit | property-based (fast-check) | e2e | stays in TLA+ |
|---|---|---|---|---|
| S1 no resurrection | transition table rows of `next()` | any sequence of events, with duplicates and reorderings: once Cancelled/Filled, never Active | new: cancel while a `GET orders/sync` is in flight (delay injected through a test-only RPC proxy) | yes — the interleaving (F1) |
| S2 no double record | handler called twice → one row (needs Postgres: jest with the e2e DB, or keep in e2e) | — | exists: `01-listing` (both writers) | yes |
| S3 no stale overwrite | `OwnerStore.setFromChain` ignores an older block | random `(owner, block)` write orders → final row = max block | new: replay an old tx hash through `PUT orders/sync`, listing still offered (F2) | yes |
| S4 filled ≤ amount | — | random start amount, random fill sequence, replays: `available = start − ⌊start·filled/size⌋`, never negative, never increases | exists: `10-erc1155` | yes (small) |
| S5b / S5c best listing | comparator: price, platform, end time | random sets of orders: result of the single SQL statement = cheapest active | exists: `08`, `11`; new: create-while-recompute is not testable e2e | yes — F8 |
| S6 nothing unbuyable offered | — | — | exists: `08` (ERC-721 transfer, expiry, sibling listing); new: ERC-1155 maker moves units (F6); new: partial fill then page view keeps the listing (F7) | yes |
| S7 / L1 progress and delivery | poller loop with a fake DAO: handler throws once → checkpoint not advanced, second pass applies; restart within the key TTL | random fault schedule over N events → every event applied exactly once | new: stop the RPC container for 20 s during a cancel, then the order must become Cancelled without any client call | yes — `PollerProgress` |
| S8 no phantom facts | `SeaportGateway.parseReceipt` drops foreign emitters | — | new in `09-api-abuse`: a helper contract in `e2e/contracts/` emits `OrderCancelled` / `OrderFulfilled` for a real order hash; after `PUT orders/sync` the order is still Active and no SALE row exists (F3); same for `GET orders/sync?exchangeAddress=<helper>` (C2) | yes |
| S9 no false delisting | — | covered by the S1/S3 generators (assert the converse: an untouched valid order stays Active) | the F2, F7 scenarios above | yes |
| S10 challenge once | two concurrent `verifyOneTimeChallengeEth` on a cache double with a delay → one transport | — | — | yes (tiny) |
| S11–S13 | exist (`fulfill-orders.test.ts`) | amounts / fees in `fulfill-orders`: sum of native consideration = value for random carts | exist: `05`, `06`, `07`, `09` | no |
| P1–P14 | after the product answers | | | P1, P2 |

Rule of thumb used above: a property of a **pure function** gets a
property-based test; a property of **one process against the real stack** gets an
e2e scenario; a property that depends on **how several processes interleave**
stays in TLA+, with at most one deterministic regression test for the trace TLC
found.

### `scripts/verify.sh`

Proposed file: `verification/proposed/verify.sh`. Stages and what to expect:

| stage | command | expected runtime |
|---|---|---|
| lint server | `eslint 'src/**/*.ts'` (typed rules) | ~4 s (measured dry run: 3.9 s) |
| lint client | `biome lint ./src` | ~1 s (measured) |
| typecheck server | `tsc --noEmit -p tsconfig.build.json` | ~2 s (measured) |
| typecheck client | `tsc --noEmit` | ~4 s (measured) |
| unit server | `jest --runInBand` (6 spec files today) | not measured — est. < 30 s; a few seconds more with fast-check |
| unit client | `vitest run` (9 files) | not measured — est. < 10 s |
| TLC | `specs/run-tlc.sh --fixed`, fail on any `VIOLATED`/`ERROR` outside `product` and `strict` | 11 s once the fixes are in (measured on the model); 60 s for the as-found suite |
| e2e (`--e2e`) | `pnpm test:e2e` | ~5 min of tests + a few minutes to bring the stack up (`e2e/README.md:18`) |

Until the fixes of section 0 are implemented the TLC stage would be red if it ran
the as-found model. Two options: gate on `--fixed` from day one (the model then
states the target, and the fix switches are removed from the model one by one as
the code catches up), or keep a checked-in list of known violations that may only
shrink. The first is simpler; the second is more honest about the code. I would
take the second until step 5 of section 0 is done.

### CI outline (`.github/workflows/verify.yml`)

```yaml
on: [pull_request, push]
jobs:
  static:        # lint + typecheck, both apps            ~1 min incl. install
  unit:          # jest + vitest                           ~1 min
  tlc:           # specs/run-tlc.sh; only when specs/**, verification/**,
                 # apps/server/src/{api/v3/order,core,microservice,tasks}/** changed
    steps: [checkout, cache specs/.tools, run, upload specs/out as artifact]
  e2e:           # e2e/run.sh on the paths above, and nightly on main   ~10 min
    steps: [checkout, pnpm install, e2e/run.sh, upload junit + docker logs]
  evidence:      # needs: [static, unit, tlc]; fails when the PR touches the
                 # order paths and adds no verification/evidence/<date>-*/change.md
```

## 4. Rules for agents

Draft: `verification/proposed/AGENTS.md` (61 lines). It contains only what the
layers above cannot enforce: do not claim checks you did not run; change the
statechart and the model together with the code; do not answer product questions
by implementing; treat request data as claims about the chain; do not hide errors
from the pollers. It points at `scripts/verify.sh` and the evidence folder. Every
time a rule in it becomes mechanically checkable, delete it there.

## 5. Evidence — what a change must attach

```
verification/evidence/<YYYY-MM-DD>-<slug>/
  change.md            what changed, why, which invariants (S…/L…/P…) it touches,
                       what was run, what was NOT run, known gaps
  lint-*.log types-*.log unit-*.log     from scripts/verify.sh --evidence
  tlc.summary.txt      HELD / VIOLATED per property and scenario
  traces/              any counterexample TLC produced on the way, even if fixed
  e2e.junit.xml        + the names of the scenarios added or changed
  statechart.diff      when a transition or guard changed
  red-then-green.txt   for a bug fix: the new test failing before the fix
  screenshots/         for UI changes (asset, collection, user pages)
```

The reviewer checks, in this order: does `change.md` name the right invariants;
is there a test or a model property for each; are the results green and from this
commit (`commit.txt`); is anything listed under "not run" that should have been.
The diff is read last and only where the evidence points. The baseline of this
work is `evidence/2026-12-07-tlc-baseline/`.

A known weakness of evidence written by the same agent that wrote the change:
it chooses what to show. Two cheap counters: the invariant list is fixed in
`invariants.md` (the agent cannot quietly drop one), and CI recomputes the results
instead of trusting the attached files.

## 6. What I would not do for a codebase of this size

* **Lean / theorem proving.** There is no algorithm here whose correctness is the
  product; the risk is in interleavings and trust boundaries, which TLC and e2e
  cover at a fraction of the cost.
* **Refinement checking or generated conformance tests between TLA+ and the code**
  (trace validation, model-based test generation). Valuable, but it needs the
  event inbox (D4) to exist first so that there *is* a trace to validate. Revisit
  after step 5.
* **Modelling everything.** Three models is enough: order lifecycle, poller
  checkpoint, challenge. Fees, pricing, search and metadata are better served by
  example and property-based tests. The collection caches (question 8) are not
  worth a model until the product says what the floor is.
* **A statechart runtime (XState) on the server.** The pure `next()` function and
  the Markdown statechart give the same guarantee without a dependency.
* **`strictNullChecks` as a flag day**, or splitting `order.service.ts` (4.5k
  lines) for its own sake. D1 and D3 take the state-changing 600 lines out; the
  rest is query code where the risk is low.
* **Mutation testing tools, UI property-based testing, visual regression.** The
  manual "break one guard" runs in `tlc-findings.md` section 3 give the signal
  that matters here; the UI is thin.
* **TLC on every commit.** Path-filter it (CI outline). The models change rarely.
* **Auto-merge or a multi-agent "factory".** The talk's own ordering applies:
  until layers 1–3 are in place, more autonomy only produces more of what the
  findings list already contains.
* **More rules in AGENTS.md.** If it grows past a page, something in it should
  have been a lint rule.
