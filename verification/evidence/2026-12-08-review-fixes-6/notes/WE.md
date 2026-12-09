# WE -- X13, X22 (prod-profile + prove-gates), X24

PROGRESS: done; the full prod-profile run still needs a compiling tree (coordinator)

Work dir: verification/evidence/2026-12-08-review-fixes-6-work ($W). Handoffs: notes/WE-handoff.md
(H1 WC upgrade-test break switch; H2 env table gates compose; H3 README EN+中文; H4 e2e/README; H5 decisions table).

## X13 -- real. Severity as measured: MEDIUM (production profile only; it switched a production boot check off and sent the session cookie without Secure on an http APP_URL; on https APP_URL the cookie was still Secure, review 3)
- Red: $W/red/X13-red.txt
  1. `docker compose -f docker-compose.yml -f docker-compose.prod.yml config`: backend-api / both pollers have
     NODE_ENV=production AND AUTH_LOCAL_COOKIE="true" (inherited from configs/.env.example).
  2. A unit probe (scratch, not kept): sibling hosts app.example.com + api.example.com with
     AUTH_LOCAL_COOKIE=true -> `validateConfig` does NOT throw (cookieSameSiteProblems returns early):
     the boot check is skipped. With "false" it throws.
  3. The new env-table check on the OLD prod file (scratch copy): FAIL backend-api / event-poller /
     event-poller-nft-transfer `AUTH_LOCAL_COOKIE is "true", expected "false"`.
- Fix (by design: "the production profile inherits no development default"):
  - docker-compose.prod.yml: backend env `AUTH_LOCAL_COOKIE: "false"` (not overridable), `APP_URL:
    ${PUBLIC_APP_URL:?}` (was a silent localhost default); frontend-build and frontend get
    NEXT_PUBLIC_APP_URL / NEXT_PUBLIC_LOOTEX_API_BASE_URL from the required PUBLIC_* values (the
    serving frontend had the dev localhost defaults in its env). Header comment rewritten.
  - apps/server/src/configuration/production-settings.ts (new) + wired in configuration.module.ts
    validateConfig: with NODE_ENV=production every server process refuses AUTH_LOCAL_COOKIE other
    than empty/"false"; plain-http non-loopback APP_URL / API_PUBLIC_URL / CORS_ORIGINS entries
    (Secure cookie never stored); THROTTLER_TRUST_PROXY=true; ORDER_SHAPE_SWEEP other than
    dry-run/enforce; ORDER_SHAPE_SWEEP_MAX_SHARE not a number in [0,1] (both used to fall back silently).
  - Decision table (every dev-only setting, override vs refuse): WE-handoff.md H5 (for decisions.md).
    Product default applied: sibling subdomains must set AUTH_COOKIE_SAMESITE (existing V12 check, now
    always active in production because AUTH_LOCAL_COOKIE can no longer be true there).
- Guard (class): `scripts/prod-profile/expected-env.tsv` + `check-env.mjs`: the EFFECTIVE environment of
  EVERY service of the prod profile vs an explicit table -- from `compose config` (before boot, also as
  the new quick stage `prod-config`, ~10 s, no containers) and from `docker inspect` of every container
  after boot (Env minus the image's Env). Unlisted variable = FAIL, listed-but-missing = FAIL; secrets
  compared with the run's generated values, never printed. Rule `example` (= .env.example's value) only
  for deployment settings (chain, tuning); dev-only settings have explicit literals.
  First run found: AUTH_LOCAL_COOKIE=true on the three server processes (old file); after my fix it
  found WF's new REDIS_MAXMEMORY on redis (listed as =256mb, H2).
- Real cookie: `scripts/prod-profile/sign-in.mjs` (viem, throwaway key) does challenge -> sign ->
  sign-in against the booted prod API; prod-profile-check asserts exactly one cookie marketplace_auth,
  Secure, HttpOnly, SameSite=Lax (same host), no Domain (AUTH_COOKIE_DOMAIN empty), Path=/.
  Plus two refusal boots: AUTH_LOCAL_COOKIE=true, and sibling hosts without AUTH_COOKIE_SAMESITE.
- Tests: src/configuration/production-settings.spec.ts (6 tests). configuration/ suite: 6 suites, 84 tests pass.
- Existing test EDITED: cookie-site.spec.ts last case expected a production boot with
  AUTH_LOCAL_COOKIE=true to pass; it now expects the X13 refusal (that boot IS the defect).
- New env vars: PRODCHECK_ONLY=config, PRODCHECK_PROVE_BREAK (env|exit), PRODCHECK_PROJECT (scripts only).
  Production now REQUIRES PUBLIC_APP_URL.

## X22 (my part: prod-profile published(), verify.sh, the meta-test) -- real. Severity: LOW (gates, no product effect), as rated
- Red: $W/red/X22-red.txt
  1. old tlc_gate PASSES a summary with `missing OrderLifecycle.cfg` (old run-tlc.sh) and no OrderLifecycle verdict.
  2. old `published()` PASSES "Postgres is not published" when there is no postgres container at all.
  3. old verify counts: `grep -c ... || echo 0` gives `{"held":0\n0}` (invalid JSON) when no line matches.
  4. old verify: a stage that collected zero tests (jest/vitest --passWithNoTests) passed; no count check.
- Fix:
  - prod-profile-check.sh: `not_published()` needs a running container and a successful `docker port`;
    final line requires PASSED > 0; config-only mode never runs `compose down` (no collateral teardown).
  - verify.sh: `tlc_summary_check` (every specs/*.cfg has a HELD/VIOLATED verdict; MISSING/missing/ERROR
    lines fail; no `|| true` -- `lines_not_in` tells grep's "no line" from an error); tlc counts fixed;
    new rule "every stage with a count counts > 0" (required key per stage: unit/db total, vitest/e2e/
    browser/prod/upgrade passed, tlc held, lint files, prove-rules rules, prove-gates gates) -- a
    zero/missing count turns the stage into FAIL (exit 3); new stage `lint-config` (quick too): eslint
    --print-config must load the server config with the boundary rules as errors (and their messages),
    biome.json must be readable with linter + recommended, architecture.test.ts must exist;
    new stage `prove-gates` (full only; `--no-prove-gates`), summary/verify.json list it (mode.proveGates,
    "gate probes (prove-gates)" in "Not run in this mode"); `--run-gate <gate>` internal mode for prove-gates;
    the prod-profile stage runs with PRODCHECK_ONLY / PRODCHECK_PROVE_BREAK unset; ci-workflow refuses
    `_PROVE_BREAK` / `PRODCHECK_ONLY` in the workflow.
  - scripts/prove-gates.sh (new): 16 rows (15 breaks + 1 control), each through the gate's real
    detection code, cheap (no full TLC / e2e / upgrade / prod run): tlc-missing, tlc-silent (scratch
    specs copy run by its own run-tlc.sh + verify's summary check), unit-server-empty/-zero,
    unit-client-empty/-zero (stage commands with scratch --roots/--root; zero = --passWithNoTests +
    verify's count rule), lint-control/-unreadable/-rules-lost/-client-unreadable (scratch copies, chmod
    000 / rules dropped), fork-rpc-none, e2e-no-fork, e2e-stack (E2E_PROVE_BREAK=stack: anvil image does
    not exist -> compose up fails), upgrade-fixture (WC's UPGRADE_PROVE_BREAK=fixture, now in upgrade-test.sh), prod-env-unlisted (PRODCHECK_PROVE_BREAK=env, config only), prod-exit
    (PRODCHECK_PROVE_BREAK=exit: prod-check gets a placeholder secret, exits 1, nothing else starts ->
    "FAIL compose up started backend-api"). Report prove-gates.md.
  - e2e/run.sh: E2E_PROVE_BREAK=stack.
- WA's run-tlc.sh (MISSING / ERROR "no INVARIANTS / PROPERTIES" / exit 3) is what tlc-missing and
  tlc-silent see; both rows pass against WA's current file.

## X24 -- real. Severity: LOW (CI availability; it already failed closed), as rated
- Red: $W/red/X24-red.txt (old: one URL; primary down -> fork-rpc fails though another public endpoint
  works; new ci-workflow check rejects the old single-URL default). Green: $W/red/X24-green.txt.
- Fix: scripts/fork-rpc.sh (new): E2E_FORK_URL is a comma-separated list tried in order (default
  https://rpc.soneium.org,https://soneium.drpc.org); an endpoint counts only if eth_chainId ==
  CHAIN_ID of .env.example and eth_blockNumber answers; prints scheme+host only (no keys); none -> exit 1.
  Used by verify.sh fork-rpc and e2e/run.sh up (which exports the chosen single URL for anvil;
  other run.sh commands get the first entry). Workflow default is the two-endpoint list.
- Guard: ci-workflow stage fails when the workflow's E2E_FORK_URL default is not a list of >= 2.

## Files
docker-compose.prod.yml, docker-compose.e2e.yml (comment), scripts/prod-profile-check.sh,
scripts/prod-profile/{expected-env.tsv,check-env.mjs,sign-in.mjs} (new), scripts/prove-gates.sh (new),
scripts/fork-rpc.sh (new), scripts/verify.sh, e2e/run.sh, .github/workflows/verify.yml,
apps/server/configs/.env.example, apps/server/src/configuration/{production-settings.ts,
production-settings.spec.ts (new), configuration.module.ts, cookie-site.spec.ts}.
Not touched: scripts/prove-rules.sh (no vacuous helper found: it already requires the message, a
non-zero exit with the probe and zero without).

## Product-owner questions (new)
None. (Accepted for later: the dev-secrets service still runs, unused, in the prod profile -- H5.)

## WB request (coordinator message): .env.example log-redaction block
Added WB-handoff H2's comment block verbatim after SSR_FORWARD_SECRET_FILE. Checked the prod profile
against WB's new refusal (secret-named value shorter than 8 characters, log-secrets.ts MIN_SECRET_LENGTH):
no non-empty variable named *_KEY / *SECRET* / *PASSWORD* / *TOKEN* / *_URL in backend-api's effective
environment (compose config) is shorter than 8 (generated secrets are 48-64 hex; AUTH_JWT_COOKIE_KEY is
16). The env table needed no change. A real production boot with WB's check is part of the full
prod-profile run below, which could not complete yet.

## Checks I ran after my last change
- `npx jest src/configuration` (apps/server): 6 suites, 84 tests passed (incl. production-settings.spec.ts 6, edited cookie-site.spec.ts).
- eslint --max-warnings 0 on my 4 server files: clean. `tsc --noEmit`: no error in configuration/ (the
  tree has one error elsewhere: order.service.ts getErc1155BalanceAt, WA's work in progress).
- `PRODCHECK_ONLY=config scripts/prod-profile-check.sh`: 4 passed, 0 failed (15 services' env = table).
- `scripts/prove-gates.sh` (full, lock heavy), after WC added UPGRADE_PROVE_BREAK=fixture (H1 done by WC):
  exit 0, "All 16 gate breaks went red with their message." (15 breaks + 1 control; upgrade-fixture runs
  in its own project lootex-upgrade-gates, ports 25532/26479/25099). Report $W/red/X22-prove-gates.md,
  log X22-prove-gates.log. ~80 s. No containers / volumes of the gate projects left.
- `scripts/prod-profile-check.sh` FULL (lock heavy): did NOT complete -- `backend-build` (nest build)
  exits 1 because the shared tree does not compile right now (other workers' WIP, see tsc above), so
  "FAIL compose up started backend-api" after 4 config checks passed. Output:
  $W/red/X13-prod-profile-run1-tree-did-not-compile.txt. The project was removed. I improved the
  failure output (per-service logs; backend-build's error was hidden by one combined tail). The
  sign-in / cookie, docker-inspect env table and the two new refusal boots therefore have NOT run in
  the prod profile; sign-in.mjs itself was run against stack A (works; dev cookie: no Secure, X13-red part 3).
  The coordinator should run `scripts/prod-profile-check.sh` once the tree compiles.
- `scripts/verify.sh --quick --label we-check`: lint-config ok; FAILED at lint-server (R7 errors in
  collection.service.ts / explore.service.ts -- WG's work in progress, not my files). Stages after it did not run.
- Full server unit suite (`pnpm --filter @lootex-core/server test`): 125 / 131 suites pass; the 6 failing
  (backfill_smart redactedErrorText, public-endpoints, route-matrix, explore-queue, castable,
  handler-writes) are in other workers' areas, none touches configuration/.
- `--run-gate` checks: ci-workflow ok; fork-rpc ok (and red with dead list); lint-config ok.
- shellcheck: not installed on this machine; NOT run. `bash -n` on every script I changed: ok.
- Not run: e2e / db-test (no change needing them beyond run.sh up, exercised by prove-gates rows
  e2e-no-fork / e2e-stack), full verify.sh (coordinator).

STATUS: DONE
