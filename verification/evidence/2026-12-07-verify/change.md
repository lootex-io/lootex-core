# Trust pyramid: static analysis, verify, CI, agent rules, dead letters

## What changed and why
- Static analysis that runs and fails: `apps/server/.eslintrc.cjs` (type-aware;
  floating promises, `process.env`, order-state writes, address / chain-id
  literals, removed providers), client `architecture.test.ts` (sdk boundary,
  literals, one checked transaction path) + Biome clean; `CheckedTransaction`
  in the client SDK. Proof that each rule bites: `lint-rule-proofs.md`.
- `scripts/verify.sh` (this folder is its output), `.github/workflows/verify.yml`,
  `AGENTS.md`, `CLAUDE.md`.
- Poller poison pill: bounded retry with backoff, then parked in
  `poller_dead_letter` (migration `202612070002`), operator endpoint
  `GET api/v3/orders/event-poller/dead-letters`, SQL re-queue.
- Tests for decision 14 (range sync) and ERC-721 burn (e2e 15); browser flows.
- UI fix found by the browser flows: stray "0" in the asset price box.

## Invariants touched
- S7: progress only past events applied **or parked** (was: applied).
  Enforced by `common/utils/poller-retry.ts`; tests `poller-retry.spec.ts`,
  `poller-dead-letter-dao.dbtest.ts`, e2e `15-operations`.
- L1: every event eventually applied or parked and visible; the poller is
  never held up for good.
- P13 / P14: new tests (e2e burn, `range-sync.spec.ts`).

## Transitions / decisions changed
- Order statechart unchanged. Poller semantics changed ("Other choices" in
  `decisions.md`); model `specs/PollerProgress.tla` updated first, new configs
  `PollerProgress.poison{,.live}.cfg`, new guard `park`.
- Decisions 13–17 marked confirmed by the product owner (2026-12-07).

## What I ran
| check | command | result | log |
|---|---|---|---|
| everything | `scripts/verify.sh --browser` | passed | `summary.md`, `verify.json` |
| rules bite | `scripts/prove-rules.sh <this folder>/lint-rule-proofs.md` | 20 of 20 | `lint-rule-proofs.md` |
| browser | stage `browser` of the run above | 3 passed | `browser.log`, `screenshots/` |
| model can fail | `specs/run-tlc.sh --as-found-only park PollerProgress.poison.live.cfg`; `--set 'MaxAttempts = 1' PollerProgress.cfg` | L_EveryEventAppliedOrParked, L_PollerReachesHead violated; S7_ProgressOnlyPastApplied violated | `verification/tlc-findings.md` 0a |
| migration on an existing DB | `docker compose up -d --force-recreate` (normal stack) | goose: migrated to 202612070002 | — |

## For a bug fix: the test failed before the fix
`red-then-green-price-box.txt` (the old expression inside `isAssetOwner`: 1
failed; restored: 2 passed).

## What I did NOT run
- The GitHub workflow on GitHub (validated with actionlint 1.7.7 only).
- The first full run failed at `db-tests` (run right after stack-up, before the
  NFT poller had imported assets); fixed in `e2e/run.sh up` (waits for assets),
  then this run.
