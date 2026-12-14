# Contributing to Lootex Core

Use Node 22, pnpm 9 and Docker Compose 2.24.4 or newer. Clone with history
because the upgrade test reads a pinned baseline commit.

```sh
pnpm install --frozen-lockfile
pnpm check:ethereum
pnpm verify:quick
```

Quick mode needs the Compose CLI. For state, poller, database and SDK changes
run `scripts/verify.sh --browser --label my-change` with Docker running and
a reachable Soneium fork RPC. Install Chromium with `pnpm exec playwright install chromium`.
Avoid building the same working tree during the boundary probes, which
temporarily create invalid source files.

Read [the project rules](AGENTS.md) before editing. Include the problem,
the regression test, checks run, skipped checks and a link to
[verification evidence](verification/evidence/README.md) in the PR.
Keep local settings, wallet material and credential-bearing URLs out of Git.
