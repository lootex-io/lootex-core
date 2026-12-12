#!/usr/bin/env bash
# One command that checks a change, and leaves the evidence behind.
#
#   scripts/verify.sh               lint -> types -> prove-rules -> prove-gates -> unit -> TLC -> fork RPC -> DB-backed tests -> e2e -> fault -> upgrade-test -> prod-profile
#   scripts/verify.sh --quick       lint -> types -> prod-config -> unit   (pre-push, ~1 min)
#   scripts/verify.sh --no-e2e      everything but the DB-backed tests and e2e
#   scripts/verify.sh --no-tlc      skip the model checker
#   scripts/verify.sh --no-fault    skip the fault-injection suite (e2e/fault, ~15-25 min)
#   scripts/verify.sh --no-prod     skip the production profile check
#   scripts/verify.sh --no-upgrade  skip the upgrade test
#   scripts/verify.sh --no-prove-rules  skip the boundary-rule probes
#   scripts/verify.sh --no-prove-gates  skip the gate probes (scripts/prove-gates.sh)
#   scripts/verify.sh --label <slug>  evidence folder name (default: verify / quick)
#   scripts/verify.sh --browser     also run the browser flows (e2e/browser, Playwright)
#
# prod-profile (scripts/prod-profile-check.sh) boots docker-compose.yml +
# docker-compose.prod.yml as compose project `lootex-prodcheck` on ports
# 22999/23000 with throwaway secrets, after the e2e stack is down, and removes
# it with its volumes (first run: dependency install + `next build`, 10-20 min).
#
# prove-rules (scripts/prove-rules.sh) adds one probe file per boundary rule to
# the tree, checks that the rule rejects it and passes again without it (the
# probes are always removed); report: prove-rules.md in the evidence folder.
#
# prove-gates (scripts/prove-gates.sh, review 6 X22) breaks each gate on
# purpose -- a missing TLC cfg, an empty test file, zero tests collected, an e2e
# stack that cannot start, a corrupt upgrade fixture, a prod-profile container
# that exits, an unreadable lint config, no fork RPC; review 7: a failing
# database test, no database, zero database tests, scenarios with no anvil,
# zero scenarios, a failing browser flow, zero browser flows -- and checks that
# the gate goes red with its message; report: prove-gates.md in the evidence
# folder. An interrupted or timed-out probe leaves no probe project behind.
#
# fault (review 8, class A rule 3): e2e/fault — every public route of the
# route matrix under each single-dependency outage (state Redis, cache Redis,
# RPC failing, RPC not answering, RPC lagging), with the latency bounds of
# verification/public-endpoints.md; then nothing derived lost, pollers caught
# up, sign-in working. Runs on the e2e stack after the scenarios (and the
# browser flows), never in --quick.
#
# On a failing stage while the e2e stack is up, its container logs are saved
# to e2e-stack.log in the evidence folder BEFORE the stack is removed (review
# 8, Z17: CI used to read them after the teardown).
#
# Every stage that has a count (tests, TLC properties, checks, probed rules,
# linted files) must report one above 0: a stage that ran nothing FAILS
# (review 6, X22), whatever its exit code.
#
# fork-rpc: one of the e2e fork RPC endpoints (E2E_FORK_URL, a comma-separated
# list tried in order, scripts/fork-rpc.sh; review 6, X24) must answer for the
# configured chain; when none does, verify FAILS there (review 5, V8: CI used
# to report success having run nothing). Use --no-e2e to run without the
# chain, and say so.
#
# upgrade-test (scripts/upgrade-test.sh, review 4 guard B5) applies the pinned
# baseline commit's migrations to a throwaway Postgres (compose project `lootex-upgrade`, ports
# 25432/26379/24999), seeds legacy rows users could have written, runs every
# current migration, boots the API on it and checks the report of quarantined
# rows, the start-up sweep and the expiry job (~3-5 min). Runs after the e2e
# stack is down and before prod-profile.
#
# Stops at the first failing stage. Every stage is timed and logged; the
# result goes to verification/evidence/<YYYY-MM-DD>-<label>/: verify.json
# (machine-readable: stage, exit code, seconds, counts), summary.md, and one
# log per stage. Never edits the tree (lint runs without --fix).
#
# Needs: pnpm install. TLC needs Docker (specs/run-tlc.sh runs it in a
# container); the DB-backed and e2e stages need Docker and network access to
# the RPC the fork is taken from (E2E_FORK_URL, default
# https://rpc.soneium.org,https://soneium.drpc.org).
#
# Internal (scripts/prove-gates.sh): `scripts/verify.sh --run-gate <gate> [args]`
# runs one gate function of this file on its own and exits with its status:
#   tlc                    (VERIFY_SPECS_DIR, default specs)
#   tlc-summary <specs-dir> the summary half of tlc only (no TLC run)
#   counts <stage> <log>   the "count above 0" rule on a stage log
#   lint-config            (VERIFY_SERVER_DIR / VERIFY_CLIENT_DIR)
#   fork-rpc
set -uo pipefail
cd "$(dirname "$0")/.."
export VERIFY_ARGS="$*"

QUICK=0; RUN_E2E=1; RUN_TLC=1; RUN_FAULT=1; RUN_BROWSER=0; RUN_PROD=1; RUN_UPGRADE=1; RUN_PROVE=1; RUN_GATES=1; LABEL=""
RUN_GATE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-gate) RUN_GATE="$2"; shift 2; break ;;
    --quick) QUICK=1; RUN_E2E=0; RUN_FAULT=0; RUN_TLC=0; RUN_PROD=0; RUN_UPGRADE=0; RUN_PROVE=0; RUN_GATES=0; shift ;;
    --no-prove-rules) RUN_PROVE=0; shift ;;
    --no-prove-gates) RUN_GATES=0; shift ;;
    --no-prod) RUN_PROD=0; shift ;;
    --no-upgrade) RUN_UPGRADE=0; shift ;;
    --no-e2e) RUN_E2E=0; shift ;;
    --no-tlc) RUN_TLC=0; shift ;;
    --no-fault) RUN_FAULT=0; shift ;;
    --browser) RUN_BROWSER=1; shift ;;
    --label) LABEL="$2"; shift 2 ;;
    -h|--help) sed -n '2,78p' "$0"; exit 0 ;;
    *) echo "unknown argument $1 (see --help)" >&2; exit 2 ;;
  esac
done
SPECS_DIR="${VERIFY_SPECS_DIR:-specs}"
SERVER_DIR="${VERIFY_SERVER_DIR:-apps/server}"
CLIENT_DIR="${VERIFY_CLIENT_DIR:-apps/client}"
OUT=""
FAILED=""

# counts <stage> <log>: what the stage checked, as JSON
counts() {
  # CI forces colour output (vitest on GitHub Actions); parse the text
  # without ANSI escapes, or "Tests  782 passed" is not found
  local log
  log="$(mktemp)"
  sed -E $'s/\x1b\\[[0-9;]*m//g' "$2" > "$log"
  counts_of "$1" "$log"
  rm -f "$log"
}
counts_of() {
  local log="$2"
  case "$1" in
    unit-server|db-tests)
      # jest: "Tests:       44 passed, 44 total"
      grep -E '^Tests:' "$log" | tail -1 | sed -E 's/^Tests: +//' |
        awk -F', ' '{o="{"; for(i=1;i<=NF;i++){split($i,a," "); o=o (i>1?",":"") "\"" a[2] "\":" a[1]} print o "}"}' ;;
    unit-client|e2e|browser|fault)
      # vitest: "      Tests  76 passed (76)"; playwright: "  3 passed (1.2m)"
      local line
      line="$(grep -E '^ +Tests +[0-9]' "$log" | tail -1)"
      if [[ -n "$line" ]]; then
        echo "$line" | sed -E 's/^ +Tests +//; s/ \([0-9]+\)$//' |
          awk -F' \\| ' '{o="{"; for(i=1;i<=NF;i++){split($i,a," "); o=o (i>1?",":"") "\"" a[2] "\":" a[1]} print o "}"}'
      else
        grep -oE '^ +[0-9]+ (passed|failed|skipped|flaky)' "$log" |
          awk '{o=o (NR>1?",":"") "\"" $2 "\":" $1} END {print "{" o "}"}'
      fi ;;
    tlc)
      # (`grep -c` prints 0 AND exits 1 on no match: never `|| echo 0` after it)
      local held violated expected
      held=$(grep -c '^HELD' "$SPECS_DIR/out/now/summary.txt" 2>/dev/null); held=${held:-0}
      violated=$(grep -c '^VIOLATED' "$SPECS_DIR/out/now/summary.txt" 2>/dev/null); violated=${violated:-0}
      expected=$(grep -vcE '^(#|$)' "$SPECS_DIR/expected-violations.txt"); expected=${expected:-0}
      echo "{\"held\":$held,\"violated\":$violated,\"expectedViolations\":$expected}" ;;
    lint-server)
      # review 8, Z17: the number of files ESLint itself reports (lint_server),
      # not a `find` that counts files ESLint may have ignored
      grep -oE '^eslint: checked [0-9]+ files' "$log" | tail -1 | awk '{print "{\"files\":" $3 "}"}' ;;
    lint-client)
      grep -oE 'Checked [0-9]+ files' "$log" | awk '{print "{\"files\":" $2 "}"}' ;;
    prod-profile|prod-config)
      # "prod-profile: 27 passed, 0 failed"
      grep -E '^prod-profile: [0-9]+ passed' "$log" | tail -1 |
        awk '{print "{\"passed\":" $2 ",\"failed\":" $4 "}"}' ;;
    upgrade-test)
      # "upgrade-test: 29 passed, 0 failed" (+ the rows the migrations recorded)
      local quarantined
      quarantined=$(grep -oE 'lists exactly the expected [0-9]+' "$log" | grep -oE '[0-9]+$' | tail -1)
      grep -E '^upgrade-test: [0-9]+ passed' "$log" | tail -1 |
        awk -v q="${quarantined:-0}" '{print "{\"passed\":" $2 ",\"failed\":" $4 ",\"reportedRows\":" q "}"}' ;;
    prove-rules)
      # "All 31 rules rejected their probe and passed without it."
      local n
      n=$(grep -oE '^All [0-9]+ rules' "$OUT/prove-rules.md" 2>/dev/null | grep -oE '[0-9]+')
      echo "{\"rules\":${n:-0}}" ;;
    prove-gates)
      # "All 12 gate breaks went red with their message."
      local g
      g=$(grep -oE '^All [0-9]+ gate breaks' "$OUT/prove-gates.md" 2>/dev/null | grep -oE '[0-9]+')
      echo "{\"gates\":${g:-0}}" ;;
    *) echo "{}" ;;
  esac
}

# Review 6, X22: a stage with a count must have counted something. The key
# that must be above 0, per stage (a stage not listed has no count).
required_count() {
  case "$1" in
    unit-server|db-tests) echo total ;;
    unit-client|e2e|browser|fault|prod-profile|prod-config|upgrade-test) echo passed ;;
    tlc) echo held ;;
    lint-server|lint-client) echo files ;;
    prove-rules) echo rules ;;
    prove-gates) echo gates ;;
  esac
}
# count_above_zero <stage> <counts-json>: fails, with a message, when the
# stage's required count is missing or not above 0
count_above_zero() {
  local key; key="$(required_count "$1")"
  [[ -n "$key" ]] || return 0
  if node -e 'const c=JSON.parse(process.argv[1]||"{}"); const v=c[process.argv[2]];
      process.exit(Number.isFinite(v) && v > 0 ? 0 : 1)' "$2" "$key" 2>/dev/null; then
    return 0
  fi
  echo "stage $1 counted nothing: \"$key\" is missing or 0 in $2 (a gate that ran nothing is not a pass)"
  return 1
}

stage() { # name command...
  local name="$1"; shift
  local log="$OUT/$name.log" start end code
  printf '%-16s' "$name"
  start=$(date +%s)
  "$@" > "$log" 2>&1
  code=$?
  end=$(date +%s)
  local c; c="$(counts "$name" "$log" 2>/dev/null)"; [[ -n "$c" ]] || c="{}"
  if [[ $code -eq 0 ]] && ! count_above_zero "$name" "$c" >> "$log"; then
    code=3   # ran, but counted nothing (the reason is the log's last line)
  fi
  printf '%s\t%s\t%s\t%s\n' "$name" "$code" "$((end - start))" "$c" >> "$STAGES"
  if [[ $code -eq 0 ]]; then
    echo "ok    $((end - start))s  $c"
  else
    echo "FAIL  $((end - start))s  (exit $code, see $log)"
    FAILED="$name"
  fi
  return $code
}

# lines of $1 that are not in the file $2 (exact); grep's "no line" (1) is
# fine, an error (2) is a failure -- never `|| true`
lines_not_in() { # text file
  local out rc
  out="$(grep -vxF -f "$2" <<<"$1")"; rc=$?
  [[ $rc -le 1 ]] || { echo "grep failed ($rc)" >&2; return 2; }
  printf '%s' "$out"
}

# TLC: every property holds except the documented ones in specs/expected-violations.txt
tlc_gate() {
  "$SPECS_DIR/run-tlc.sh" || { echo "specs/run-tlc.sh failed"; return 1; }
  tlc_summary_check "$SPECS_DIR"
}
tlc_summary_check() { # specs-dir
  local dir="$1" summary="$1/out/now/summary.txt" expected
  # an empty or missing summary is not a pass (review 5, V8): every model run
  # leaves a HELD or VIOLATED line per property
  if [[ ! -s "$summary" ]] || ! grep -qE '^(HELD|VIOLATED) ' "$summary"; then
    echo "TLC summary $summary is missing or has no HELD / VIOLATED line"; return 1
  fi
  # review 6, X22: every model config of the directory has a verdict (a cfg
  # left out of run-tlc.sh's list, or one whose INVARIANTS / PROPERTIES were
  # lost, used to pass without a line), and no config was missing
  local cfg name silent=""
  for cfg in "$dir"/*.cfg; do
    [[ -e "$cfg" ]] || { echo "no *.cfg in $dir"; return 1; }
    name="$(basename "$cfg" .cfg)"
    grep -qE "^(HELD|VIOLATED) +$name " "$summary" || silent+="$name "
  done
  if [[ -n "$silent" ]]; then
    echo "TLC configs without a HELD / VIOLATED verdict in the summary: $silent"; return 1
  fi
  if grep -E '^(MISSING|missing|ERROR)' "$summary"; then
    echo "^ TLC could not check these configs"; return 1
  fi
  expected="$(mktemp)"; grep -vE '^(#|$)' "$dir/expected-violations.txt" > "$expected"
  local found unexpected missing
  found="$(grep -E '^VIOLATED' "$summary" | awk '{print $2 " " $3}')"
  unexpected="$(lines_not_in "$found" "$expected")" || { rm -f "$expected"; return 1; }
  if [[ -n "$unexpected" ]]; then
    rm -f "$expected"; echo "unexpected TLC results:"; echo "$unexpected"; return 1
  fi
  local foundfile; foundfile="$(mktemp)"; printf '%s\n' "$found" > "$foundfile"
  missing="$(lines_not_in "$(cat "$expected")" "$foundfile")" || { rm -f "$expected" "$foundfile"; return 1; }
  rm -f "$expected" "$foundfile"
  if [[ -n "$missing" ]]; then
    echo "expected violations that now hold (update specs/expected-violations.txt and tlc-findings.md):"
    echo "$missing"; return 1
  fi
  echo "TLC: every config has a verdict; violations are exactly specs/expected-violations.txt"
}

# Review 6, X22: the lint stages check what their config says; a config that
# is unreadable, or loads without the boundary rules, must not lint "clean"
LINT_SERVER_RULES='@typescript-eslint/no-floating-promises no-restricted-syntax no-restricted-properties no-restricted-imports no-console'
LINT_SERVER_MESSAGES='Order state is changed only through core/order-state|No contract or wallet address literals|No chain id literals|No request data in SQL text|No raw HTTP calls'
lint_config_check() {
  local cfg bad=0
  # the repository's eslint (the tool), run on $SERVER_DIR's config (the input)
  local eslint_js
  eslint_js="$(cd apps/server && node -p 'require("path").join(require("path").dirname(require.resolve("eslint/package.json")), "bin/eslint.js")')" ||
    { echo "server: eslint is not installed (pnpm install)"; return 1; }
  cfg="$(cd "$SERVER_DIR" && node "$eslint_js" --print-config src/main.ts 2>&1)" ||
    { echo "server: eslint could not load its config ($SERVER_DIR/.eslintrc.cjs):"; echo "$cfg" | head -5; return 1; }
  # the config goes in on stdin: as an argument it can exceed Linux's
  # per-argument limit (128 KiB) and fail with "Argument list too long"
  printf '%s' "$cfg" | node -e '
    const c = JSON.parse(require("fs").readFileSync(0, "utf8")); const rules = c.rules || {};
    const sev = (r) => (Array.isArray(r) ? r[0] : r);
    let bad = 0;
    for (const name of process.argv[1].split(" ")) {
      if (!(sev(rules[name]) === "error" || sev(rules[name]) === 2)) { console.log("server: lint rule " + name + " is not an error"); bad = 1; }
    }
    const text = JSON.stringify(rules["no-restricted-syntax"] || []);
    for (const m of process.argv[2].split("|")) {
      if (!text.includes(m)) { console.log("server: boundary rule \"" + m + "\" is not configured"); bad = 1; }
    }
    if (!bad) console.log("server: eslint config loads with every boundary rule as an error");
    process.exit(bad);' "$LINT_SERVER_RULES" "$LINT_SERVER_MESSAGES" || bad=1
  node -e '
    const fs = require("fs"); const f = process.argv[1];
    let c; try { c = JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { console.log("client: " + f + " is unreadable or not JSON: " + e.message); process.exit(1); }
    const l = c.linter || {};
    if (l.enabled === false || !l.rules || l.rules.recommended !== true) { console.log("client: " + f + " does not enable the recommended lint rules"); process.exit(1); }
    console.log("client: biome config enables the linter with the recommended rules");' "$CLIENT_DIR/biome.json" || bad=1
  [[ -s "$CLIENT_DIR/src/architecture.test.ts" ]] || { echo "client: $CLIENT_DIR/src/architecture.test.ts (the client boundary rules) is missing"; bad=1; }
  return $bad
}

# lint-server (review 8, Z17): ESLint's own count of the files it linted, from
# its JSON report; the problems are printed the way the default formatter would
lint_server() {
  local report code
  report="$(mktemp)"
  (cd apps/server && pnpm exec eslint "src/**/*.ts" --max-warnings 0 -f json -o "$report")
  code=$?
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8") || "[]");
    let problems = 0;
    for (const f of r) for (const m of f.messages) {
      problems += 1;
      console.log(`${f.filePath}:${m.line}:${m.column} ${m.severity === 2 ? "error" : "warning"} ${m.message} ${m.ruleId ?? ""}`);
    }
    console.log(`eslint: checked ${r.length} files, ${problems} problem(s)`);' "$report" || code=1
  rm -f "$report"
  return $code
}

# CI runs this script (review 5, V8): every action pinned by commit SHA, the
# full job calls verify.sh without switching a stage off, nothing in the
# workflow can turn a skipped stage into a green job
ci_workflow_check() {
  local wf="${VERIFY_CI_WORKFLOW:-.github/workflows/verify.yml}" bad=0
  [[ -f "$wf" ]] || { echo "$wf missing"; return 1; }
  if grep -E '^\s*-?\s*uses:' "$wf" | grep -vE 'uses: [^@ ]+@[0-9a-f]{40}( |$)'; then
    echo "^ actions not pinned by a 40-hex commit SHA"; bad=1
  fi
  grep -qE '^\s*run: scripts/verify\.sh --label ci$' "$wf" || { echo "the full job does not run 'scripts/verify.sh --label ci'"; bad=1; }
  if grep -nE 'verify\.sh.*--no-|continue-on-error|E2E_DISABLED|_PROVE_BREAK|PRODCHECK_ONLY|PROVE_GATES_ONLY' "$wf" | grep -vE '^[0-9]+:\s*#'; then
    echo "^ a stage is switched off or a failure tolerated in CI"; bad=1
  fi
  # review 6, X24: the fork RPC has fallbacks (a list of at least two)
  grep -qE "^\s*E2E_FORK_URL: .*'https?://[^',]+,https?://[^']+'" "$wf" ||
    { echo "the verify job's E2E_FORK_URL default is not a list of at least two endpoints"; bad=1; }
  [[ $bad -eq 0 ]] && echo "CI workflow: actions pinned, full verify.sh, no stage switched off, fork RPC fallbacks"
  return $bad
}

# the chain the e2e stack forks: an unreachable RPC is a failure, not a skip
# (E2E_FORK_URL: a list tried in order, review 6 X24; scripts/fork-rpc.sh)
fork_rpc_reachable() {
  if scripts/fork-rpc.sh 2>&1 >/dev/null; then
    echo "a fork RPC endpoint answers for the configured chain"
  else
    echo "no fork RPC endpoint of E2E_FORK_URL answered: the DB-backed and e2e stages can not run."
    echo "Set E2E_FORK_URL to reachable endpoints, or run with --no-e2e and report that they did not run."
    return 1
  fi
}

if [[ -n "$RUN_GATE" ]]; then
  case "$RUN_GATE" in
    tlc) tlc_gate ;;
    tlc-summary) tlc_summary_check "${1:?specs dir}" ;;
    counts) c="$(counts "${1:?stage}" "${2:?log}")"; [[ -n "$c" ]] || c='{}'; echo "counts: $c"; count_above_zero "$1" "$c" ;;
    lint-config) lint_config_check ;;
    fork-rpc) fork_rpc_reachable ;;
    ci-workflow) ci_workflow_check ;;
    *) echo "unknown gate $RUN_GATE" >&2; exit 2 ;;
  esac
  exit
fi

[[ -n "$LABEL" ]] || { [[ $QUICK -eq 1 ]] && LABEL=quick || LABEL=verify; }
[[ "$LABEL" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "label must be lower-case letters, digits, dashes" >&2; exit 2; }
OUT="verification/evidence/$(date +%F)-$LABEL"
rm -rf "$OUT"; mkdir -p "$OUT"
STAGES="$OUT/.stages.tsv"; : > "$STAGES"
STARTED_AT="$(date -u +%FT%TZ)"

STACK_UP=0
teardown() {
  if [[ $STACK_UP -eq 1 ]]; then
    # review 8, Z17: the stack's logs while it still exists (CI uploads them)
    if [[ -n "$FAILED" ]]; then
      docker compose -p "${E2E_PROJECT:-lootex-e2e}" -f docker-compose.yml -f docker-compose.e2e.yml logs --no-color --tail 500 > "$OUT/e2e-stack.log" 2>&1
    fi
    e2e/run.sh down > "$OUT/e2e-down.log" 2>&1
  fi
  STACK_UP=0
}
trap teardown EXIT

run() {
  # 1. static analysis (no --fix: verify never edits the tree)
  stage lint-config    lint_config_check || return
  stage lint-server    lint_server || return
  stage lint-client    pnpm --filter @lootex-core/client lint || return
  # 2. types
  stage types-server   pnpm --filter @lootex-core/server check-types || return
  stage types-client   pnpm --filter @lootex-core/client check-types || return
  stage ci-workflow    ci_workflow_check || return
  # 2a. the production profile's effective environment against
  #     scripts/prod-profile/expected-env.tsv, without booting (~10 s; X13)
  stage prod-config    env -u PRODCHECK_PROVE_BREAK PRODCHECK_ONLY=config scripts/prod-profile-check.sh || return
  # 2b. every boundary rule rejects a probe violation (temporary probe files)
  if [[ $RUN_PROVE -eq 1 ]]; then
    stage prove-rules  scripts/prove-rules.sh "$OUT/prove-rules.md" || return
  fi
  # 2c. every gate goes red when it is broken on purpose (review 6, X22)
  if [[ $RUN_GATES -eq 1 ]]; then
    # every gate (review 8, Z17: a PROVE_GATES_ONLY subset from the caller's
    # environment can not shrink the stage)
    stage prove-gates  env -u PROVE_GATES_ONLY scripts/prove-gates.sh "$OUT/prove-gates.md" || return
  fi
  # 3. unit and property tests (no database, no chain)
  stage unit-server    pnpm --filter @lootex-core/server test || return
  stage unit-client    pnpm --filter @lootex-core/client test || return
  # 4. model checking
  if [[ $RUN_TLC -eq 1 ]]; then
    stage tlc          tlc_gate || return
    cp "$SPECS_DIR/out/now/summary.txt" "$OUT/tlc.summary.txt"
  fi
  # 5. + 6. against a clean e2e stack on an anvil fork (its own ports)
  if [[ $RUN_E2E -eq 1 ]]; then
    stage fork-rpc     fork_rpc_reachable || return
    STACK_UP=1
    stage e2e-stack-up e2e/run.sh up || return
    stage db-tests     e2e/run.sh db-test || return
    stage e2e          e2e/run.sh test || return
    if [[ $RUN_BROWSER -eq 1 ]]; then
      stage browser    e2e/run.sh browser || return
    fi
    if [[ $RUN_FAULT -eq 1 ]]; then
      stage fault      env FAULT_REPORT="$OUT/fault-report.jsonl" e2e/run.sh fault || return
    fi
    teardown
  fi
  # 7. upgrade from git HEAD's schema with legacy rows (own project and ports;
  #    after the e2e stack is down so that the two do not compete)
  if [[ $RUN_UPGRADE -eq 1 ]]; then
    stage upgrade-test scripts/upgrade-test.sh || return
  fi
  # 8. the production compose profile (own project and ports; after the e2e
  #    stack is down so that the two builds do not compete)
  if [[ $RUN_PROD -eq 1 ]]; then
    # never the configuration-only mode or a prove-gates break here
    stage prod-profile env -u PRODCHECK_ONLY -u PRODCHECK_PROVE_BREAK scripts/prod-profile-check.sh || return
  fi
}
run
STATUS=$?
FINISHED_AT="$(date -u +%FT%TZ)"

COMMIT="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
DIRTY="$(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
node - "$STAGES" "$OUT" "$STATUS" "$COMMIT" "$DIRTY" "$STARTED_AT" "$FINISHED_AT" "$QUICK" "$RUN_TLC" "$RUN_E2E" "$RUN_BROWSER" "$RUN_PROD" "$RUN_UPGRADE" "$RUN_PROVE" "$RUN_GATES" "$RUN_FAULT" <<'EOF'
const fs = require('fs');
const [stagesFile, out, status, commit, dirty, startedAt, finishedAt, quick, tlc, e2e, browser, prod, upgrade, prove, gates, fault] = process.argv.slice(2);
const stages = fs.readFileSync(stagesFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
  const [stage, exitCode, seconds, counts] = line.split('\t');
  let parsed = {};
  try { parsed = JSON.parse(counts); } catch {}
  return { stage, exitCode: Number(exitCode), seconds: Number(seconds), counts: parsed, log: `${stage}.log` };
});
const result = {
  ok: Number(status) === 0,
  startedAt, finishedAt,
  commit, uncommittedFiles: Number(dirty),
  mode: { quick: quick === '1', tlc: tlc === '1', e2e: e2e === '1', browser: browser === '1', prodProfile: prod === '1', upgradeTest: upgrade === '1', proveRules: prove === '1', proveGates: gates === '1', fault: fault === '1' && e2e === '1' },
  totalSeconds: stages.reduce((s, x) => s + x.seconds, 0),
  stages,
};
fs.writeFileSync(`${out}/verify.json`, JSON.stringify(result, null, 2) + '\n');
const skipped = [!result.mode.tlc && 'TLC', !result.mode.e2e && 'DB-backed tests, e2e', !result.mode.browser && 'browser flows', !result.mode.fault && 'fault-injection suite', !result.mode.upgradeTest && 'upgrade test', !result.mode.prodProfile && 'production profile', !result.mode.proveRules && 'boundary-rule probes', !result.mode.proveGates && 'gate probes (prove-gates)'].filter(Boolean);
const md = [
  `# verify: ${result.ok ? 'PASSED' : 'FAILED'}`,
  '',
  `${startedAt} - ${finishedAt}, commit \`${commit.slice(0, 12)}\` + ${dirty} uncommitted files.`,
  `Command: \`scripts/verify.sh ${process.env.VERIFY_ARGS ?? ''}\``.trim(),
  '',
  '| stage | result | seconds | counts | log |',
  '|---|---|---|---|---|',
  ...stages.map((s) => `| ${s.stage} | ${s.exitCode === 0 ? 'ok' : `FAIL (exit ${s.exitCode})`} | ${s.seconds} | ${Object.entries(s.counts).map(([k, v]) => `${k}: ${v}`).join(', ')} | [${s.log}](${s.log}) |`),
  '',
  `Total: ${result.totalSeconds} s.`,
  skipped.length ? `Not run in this mode: ${skipped.join('; ')}.` : 'All stages ran.',
  '',
].join('\n');
fs.writeFileSync(`${out}/summary.md`, md);
EOF
rm -f "$STAGES"
echo
if [[ $STATUS -eq 0 ]]; then
  echo "verify passed; evidence in $OUT/"
else
  echo "verify FAILED at stage $FAILED; evidence in $OUT/"
fi
exit $STATUS
