# Range ownership conflicts on lagging RPC nodes

## What changed

When a range read at block 123 disagreed with a stored owner at block 100,
reconciliation could accept a response at 122 if poller progress was behind.
The poller now requires at least block 123 for the fresh read and listing
checks. A lagging node leaves the checkpoint in place. If reconciliation
reports a missing asset the normal bounded import retries apply.

## Invariants and decisions

- A1, O5, S52 and S58. A conflicting owner is still reconciled on chain.
  The range multicall block now participates in the existing hard minimum
  for the read session. The stored block still protects the row.
- P14 and decision 14. Neither a behind-node exception nor an unsuccessful
  reconciliation can advance the checkpoint past an unresolved token.
- The ReadSession model already distinguishes the hard minimum from observed
  progress. The model comment and ownership statechart document this caller.

## Verification

- [Two failing regressions before the change and 14 passing tests after it](red-then-green.txt)
  in `range-sync.spec.ts`. The lagging-node case retries at the required
  block and checks the resulting checkpoint.
- [22 TLC properties held](tlc.summary.txt) across ReadSession.cfg,
  ReadSession.lag.cfg, ReadSession.stale.cfg and AssetOwnership.cfg.
- [Local quick run](summary.md) via `scripts/verify.sh --quick --label pr12-range`.
- Full verification runs separately against the pushed revision. The
  [PR checks](https://github.com/lootex-io/lootex-core/pull/12/checks)
  include the verify-ci artifact. This change adds no browser flow or migration.
