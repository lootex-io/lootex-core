# Review-fixes-6: shared rules for every worker

Repo: /Users/dtsneg/orca/workspaces/lootex-core/conch. Read `AGENTS.md` first and follow it.
Findings: /private/tmp/claude-501/-Users-dtsneg-orca-workspaces-lootex-core/4198079c-ba17-47af-9628-9f56ec8c7a0a/scratchpad/review6-findings.md
Gemini report (exact lines): /private/tmp/claude-501/-Users-dtsneg-orca-workspaces-lootex-core/4198079c-ba17-47af-9628-9f56ec8c7a0a/scratchpad/out/final6_neon.md
Previous round's record (style to follow): verification/evidence/2026-12-08-review-fixes-5/change.md and notes/W*.md.

## Hard rules
* Do NOT `git commit`, `push`, `stash`, switch/create branches, `git add` anything. Never open or create a file whose name starts with `.env` except `.env.example`.
* Edit ONLY the files your brief says you own. For anything in a file you do not own, append a precise request (file, what, why, exact code if small) to `notes/<YOU>-handoff.md`; the coordinator applies or forwards it. Do not wait for it — continue.
* Targeted edits only. Never leave temporary baseline copies under `src/` (to show a red, copy the OLD version of a file to the scratchpad, or temporarily revert your change in place, run, and restore — record the output in `red/`).
* Do not weaken an invariant, delete a scenario, or add to `specs/expected-violations.txt`. Do not answer a product question by implementing it — the product defaults you may apply are listed in your brief.
* Do not run `scripts/verify.sh` (the coordinator runs it at the end). Do not use the default e2e project `lootex-e2e` or the normal compose project `conch`; use only the stack your brief assigns. Tear your stack down (`E2E_PROJECT=... e2e/run.sh down`) when you finish.
* Shared stack: before running anything against a stack you share, take the lock `mkdir verification/evidence/2026-12-08-review-fixes-6-work/locks/<stack>` (retry every 20 s if it exists), remove the dir when done; keep each hold under 15 minutes.
* Docker memory is ~7.6 GB in total for everyone: never start a second stack of your own.

## The repo's way, per finding
1. Reproduce: a test that fails on the current code. Save the failing output to `red/<id>-red.txt` (the work dir is `verification/evidence/2026-12-08-review-fixes-6-work/`).
2. If you conclude the finding is not real or less severe than rated, PROVE it with a test (kept in the tree) and say so plainly. Calibrated severity matters more than agreement.
3. Fix by design (the class, not the instance), then add a mechanical guard (lint rule, type, architecture/guard test) so the class cannot come back. When you first switch a guard on, record what it found.
4. Green: save to `red/<id>-green.txt`.
5. Docs/model in step: statechart / invariants / decisions / specs as the brief says. README.md and README.CHINESE.md are coordinator-owned: put the exact text you want there (both languages if you can) in your handoff file.

## Your notes file `notes/<YOU>.md` (keep it current; the coordinator polls it)
Per finding: real? severity as YOU measured it; red seen (file); fix (files); tests; guard and what it found on first run; existing tests you EDITED and why; migrations / env vars / dependencies; new product-owner questions only. Then a "checks I ran after my last change" list with exact commands and results. Last line exactly `STATUS: DONE` (or `STATUS: BLOCKED <reason>` if you cannot proceed). Update a line `PROGRESS: <what now>` near the top as you go.

## Stacks (`e2e/run.sh` honours these env vars)
* Stack A: `E2E_PROJECT=lootex-e2e-a E2E_FRONTEND_PORT=13100 E2E_API_PORT=13099 E2E_POSTGRES_PORT=15532 E2E_REDIS_PORT=16479 E2E_ANVIL_PORT=18645 E2E_RPC_PROXY_PORT=18646`
* Stack B: `E2E_PROJECT=lootex-e2e-b E2E_FRONTEND_PORT=13200 E2E_API_PORT=13199 E2E_POSTGRES_PORT=15632 E2E_REDIS_PORT=16579 E2E_ANVIL_PORT=18745 E2E_RPC_PROXY_PORT=18746`
After a server change on a running stack: `e2e/run.sh rebuild` (with the same env). Unit tests: `pnpm --filter @lootex-core/server test -- <pattern>`, client `pnpm --filter @lootex-core/client test -- <pattern>`. DB tests: `e2e/run.sh db-test <pattern>` with the stack env.

## Migration numbers
New migrations: WC uses `2026120800 8x` (202612080080–089), WG uses 202612080090–099. Nobody else adds migrations.

## Product-owner defaults you may apply (coordinator records them in decisions.md)
120 s settle kept but measured in chain time; a counter-ahead-invalidated order stays closed; open orders quarantined by 0043 for junk addresses are invalidated; sibling-subdomain deployments must set `AUTH_COOKIE_SAMESITE` explicitly; stored creator-fee recipients that are now refused are disabled and reported; verified-by-default collections are left as they are; editing someone else's collection answers 403; `page`/`limit` optional with documented server defaults; a different currency symbol always requires explicit acceptance.
