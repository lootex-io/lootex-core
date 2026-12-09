# Evidence

One folder per change: `verification/evidence/<YYYY-MM-DD>-<slug>/`. A reviewer
reads the folder, then — only where it points — the diff. CI recomputes the
results (`.github/workflows/verify.yml`); the folder says what the author ran
and saw.

## What a change must attach

| always | how |
|---|---|
| `verify.json`, `summary.md`, one log per stage | `scripts/verify.sh --label <slug>` writes them into the folder (stage, exit code, seconds, test counts, commit, number of uncommitted files). Full run for anything touching order / asset state, the pollers, `db/`, `apps/client/src/sdk`; `--quick` is acceptable only for docs and UI-only changes, and `change.md` says so. |
| `change.md` | template below |

| when | attach |
|---|---|
| order / asset state semantics, poller behaviour changed | `tlc.summary.txt` (written by the full verify), the statechart / model diff in `change.md`, and any counterexample TLC produced on the way (`specs/out/now/*.trace.out`), even if fixed |
| a bug fix | `red-then-green.txt`: the new test failing before the fix, passing after |
| e2e scenarios added or changed | their names in `change.md`; the e2e result is `e2e.log` of the full verify |
| lint / architecture rules added or changed | `lint-rule-proofs.md` from `scripts/prove-rules.sh <folder>/lint-rule-proofs.md` |
| UI changed | `screenshots/` of the flow (`e2e/run.sh browser` writes them to `e2e/browser/screenshots/`; `scripts/verify.sh --browser` runs the flows as a stage) |
| a migration | that it was applied to an existing database (the normal stack, `docker compose up migrate`) and its output |

Folders here: `2026-12-07-tlc-baseline/` (the model as found),
`2026-12-07-post-fix/` (the fix pass), `2026-12-07-review-fixes/` (the fixes
of the two independent reviews, R1–R21 and G1–G18: full verify, rule proofs,
red-then-green per area, browser screenshots), and the newest `*-verify/`
folder: the full `scripts/verify.sh` run of the current state.

## `change.md` template

```markdown
# <title>

## What changed and why
…

## Invariants touched (ids from verification/invariants.md)
- S… : how this change keeps / restores it; where it is now enforced

## Transitions / decisions changed (verification/statechart-order.md, decisions.md)
- T… : old guard → new guard        (model updated: specs/…, TLC run: yes / no)

## What I ran
| check | command | result | log |
|---|---|---|---|
| everything | scripts/verify.sh --label <slug> | passed / failed at … | summary.md |
| rules bite | scripts/prove-rules.sh … | n of n | lint-rule-proofs.md |
| browser | e2e/run.sh browser | n passed | screenshots/ |

## What I did NOT run, and why
…

## For a bug fix: the test failed before the fix
red-then-green.txt

## Open questions raised (do not resolve here)
…
```
