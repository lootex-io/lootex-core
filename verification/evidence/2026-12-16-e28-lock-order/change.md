# applyFill and revalidate lock a sold order in the same order

## What changed and why

e2e scenario 28 failed on `main` (CI run 48999815808): a sale had a resolved
`poller_dead_letter` row with 0 attempts, a transient failure that a retry
fixed. One sale reaches two writers: the Seaport poller (`applyFill`) and the
NFT poller (`revalidate`, after the transfer). applyFill locked the item rows
and then the order row; revalidate the order row and then the items. When both
ran at once Postgres ended one with a deadlock (40P01). The retry applied it,
so no wrong state was stored.

`writeRemaining` now bumps the order's version before it writes the items, so
both take the order row first. The statements and their values are unchanged.

The CI run did not record the error text. The event key, attempts and final
status match this deadlock; that it was this one is an inference.

## Invariants touched

- S7: kept. A healthy sale no longer needs the retry path for this reason.

## Transitions / decisions changed

None. No model change; TLC was run as part of the full verify.

## What I ran

| check | command | result | log |
|---|---|---|---|
| everything | `scripts/verify.sh --browser --label e28-lock-order` | passed, 20 stages | [summary.md](summary.md) |
| red then green | new DB test; probe on the e2e stack | 1 failed -> 1 passed; 12 deadlocks -> 0 | [red-then-green.txt](red-then-green.txt) |

An earlier full run failed at db-tests (`order-state.review6` X18), and one
separate run of the DB suite failed there and in `order-state.review5` V1.
Three runs of the suite with the fix and three without it then passed. Both
tests store `next_attempt_at` with the database clock and `applyRound`
compares it with the host clock: with the host clock set 50 ms behind, both
fail at the same lines (7 tests in all). The skew at the time of the failures
was not measured. Not changed here.

## What I did NOT run, and why

- `PUT orders/sync` racing the NFT poller. It uses the same applyFill, so it
  could have answered 503 for the same reason; not reproduced.
