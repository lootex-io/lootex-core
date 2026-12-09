# Findings F1–F10 fixed; product decisions implemented; model updated

## What changed and why

Every finding of `verification/tlc-findings.md` was reproduced against the
running e2e stack (F8: against Postgres with a forced interleaving), then fixed,
then covered by a regression test. The product decisions of
`verification/decisions.md` and the gaps left by the first e2e pass (fee
enforcement, stale offers, signature domain version, ERC-1155 purchase quantity,
creator-fee UI, collection update DTO, separate e2e ports) were implemented in
the same pass.

The central change is one writer for an order's state:
`apps/server/src/core/order-state/` (`order-state.ts` — the statechart as a pure
function; `order-state.service.ts` — the only code that writes
`seaport_order.status`), backed by a migration
(`db/migrations/202612070001_order_status.sql`: `status`, `version`, a CHECK
tying the three flag columns to the status, a trigger refusing transitions the
statechart forbids, a unique index for history rows per chain log).

## Invariants touched (ids from verification/invariants.md)

All of section A; see its "enforced by" column. In short: S1/S3/S9 by the
statechart + trigger + version check; S2/S4 by `applyFill`; S5b/S5c by
`refreshBestOrders`; S6 by `revalidate` on every transfer; S7/L1/L2 by the
pollers not moving past a failed block; S8 by the emitter check and
`applyCancel`; S10 by the atomic take; new S16 (fees).

## Transitions changed (ids from verification/statechart-order.md)

Every one; the document was rewritten for the new statechart (the old one is in
git history). T11 (`GET orders/sync`) no longer writes flags, it is `revalidate`.

## What I ran (after the last code change)

| check | command | result | log |
|---|---|---|---|
| server build + unit | `cd apps/server && pnpm build && pnpm test` | 11 suites, 44 tests passed | — |
| client types + unit + build | `cd apps/client && npx tsc --noEmit -p . && pnpm test && pnpm build` | 10 files, 76 tests passed; build ok | — |
| e2e from a clean fork stack, then the Postgres-backed tests | `pnpm test:e2e` | 13 files, 51 scenarios passed; then 2 suites, 7 database tests passed | `e2e-final.txt` |
| TLC, code now | `specs/run-tlc.sh` | 116 pairs: 114 held, 2 violated (S5 strict, P2 original form), 24 s | `tlc-now.summary.txt`, `traces-now/` |
| TLC, code as found | `specs/run-tlc.sh --as-found` | 69 held / 47 violated — the baseline's verdicts and state counts | `tlc-asfound.summary.txt` |
| TLC, one guard as found | `specs/run-tlc.sh --as-found-only <guard>` × 11 | each makes at least one property fail | `tlc-one-guard-as-found.txt` |
| TLC mutations | `--set 'HasUniqueIndex = FALSE'`, `'AbsoluteFill = FALSE'`, `'CreateChecksOwner = FALSE'` | S2 / S4 / S5b+S6 fail | `tlc-mutations.txt` |

## For the bug fixes: the tests failed before the fix

* `red-12-findings.as-found.txt` — `12-findings` on the code as found: F1, F1b,
  F2, F3, F4 (both), F5, F6, F7, F9 failed (F10 passed in that run: with an EOA
  the race could not be hit over HTTP).
* `red-12-F10.as-found.txt` — F10 reworked with a contract wallet: 6 of 6
  concurrent requests signed in.
* `red-13-14-06-07.as-found.txt` — decisions 1+4, 2, 3+6, 8, the stale offer, the
  fee checks and the collection update on the code as found. Decision 10's
  scenario passed there by accident (see `decisions.md`).
* `red-F8-asset-extra-dao.as-found.txt` — the F8 database test against the DAO as
  committed in git HEAD.

## What I did NOT run, and why

* A browser. The two client changes (ERC-1155 quantity in the purchase modal,
  the creator-fee dialog on the collection page) were type-checked, unit-tested
  (the pure helpers) and built; nobody clicked through them. The e2e harness
  exercises the same SDK calls (`unitsToFill`, `updateCollection`), not the React
  components.
* `docker compose down -v` on the normal stack (it would delete its database).
  The fresh-install path of the migration was exercised by the e2e stack, which
  uses the same compose file and migration service on an empty database; the
  upgrade path on the normal stack's existing database.
* A real burn of an ERC-721 (the whitelisted collection has none): the "reverting
  `ownerOf` means no owner" rule was checked by hand against anvil and by a unit
  test, not end to end.
* The range-sync retry (ownership question 14): no automated test.

## Open questions raised (do not resolve here)

* Ownership questions 13–17: worker defaults, not confirmed (`decisions.md`).
* A permanently failing event blocks its poller (no retry bound / dead letter).
* Offers nobody looks at are not re-checked when the bidder's balance drops.
