#!/usr/bin/env bash
# Boots the PRODUCTION compose profile (docker-compose.yml + docker-compose.prod.yml)
# as its own compose project on its own host ports, checks what production
# promises, and removes everything again (containers and volumes).
#
#   scripts/prod-profile-check.sh        (scripts/verify.sh stage `prod-profile`)
#
# Asserts:
#   - the API boots with NODE_ENV=production and real (throwaway) secrets;
#     GET /api/v3 (version / health) and GET /api/v3/orders/platform-fee answer 200
#   - Swagger is off: /api/doc is 404
#   - the API refuses to start with the placeholder secrets of .env.example, and
#     (S10) a development API published beyond loopback refuses them too
#   - the API refuses an unusable operator fee recipient (zero address, or a
#     fee rate without SERVICE_FEE_ADDRESS; review 4 U2), and knows its public
#     URL (API_PUBLIC_URL, for the session cookie's SameSite; default (e))
#   - Postgres and Redis are not published on the host; the API and frontend
#     ports listen on 127.0.0.1 only
#   - the frontend runs `next start` (not `next dev`) with NODE_ENV=production,
#     the home page answers 200, and neither its environment nor its built
#     bundle contains a server secret
#   - the server containers cannot write to the checkout; API, pollers and
#     frontend run as a non-root user; the frontend is built once by the
#     one-shot frontend-build service (its own command never builds)
#   - the Redis password is not on redis-server's command line
#   - (review 8, Z17) BOTH Redis services at runtime: maxmemory > 0, the
#     role's policy (redis noeviction + RDB on, redis-cache allkeys-lru + no
#     persistence); redis-cache not published, password required, running
#     with a restart policy; a size of 0 is refused by both
#   - prod-check refuses placeholder passwords in any letter case and a
#     REDIS_PASSWORD with a quote / newline; the redis service refuses to
#     write such a password into its config (T18)
#   - the API believes one X-Forwarded-For hop (T16); an unknown route is a
#     generic 404 with an X-Correlation-Id header (T2)
#   - (review 6, X13) the EFFECTIVE environment of every service equals the
#     table scripts/prod-profile/expected-env.tsv -- from `compose config`
#     before booting and from `docker inspect` of every container after; an
#     unlisted variable fails, secrets are compared, never printed
#   - (X13) a real wallet sign-in against the booted API sets the session
#     cookie Secure, HttpOnly, SameSite=Lax (API and frontend on one host),
#     host-only (no Domain, AUTH_COOKIE_DOMAIN is empty), Path=/; the API refuses
#     AUTH_LOCAL_COOKIE=true and sibling hosts without AUTH_COOKIE_SAMESITE
#   - (review 7) the API and the Seaport poller refuse to start when a log
#     redaction canary survives: LOG_REDACTION_PROVE_BREAK (test only, one-off
#     runs of this script; CI refuses any *_PROVE_BREAK) plants a secret no
#     list knows (core/log/redaction-self-test.ts)
# Prints one `PASS ...` / `FAIL ...` line per assertion and a final
# `prod-profile: N passed, M failed`.
#
# Secrets are generated here, exist only in this process's environment and are
# never written to a file. The chain is the default public RPC of
# apps/server/configs/.env.example (read-only use; the NFT poller is limited to
# two token ids through a temporary compose override outside the checkout).
#
# Needs Docker and network access (image pulls, pnpm install, the public RPC).
# The first run installs dependencies and runs `next build`: 10-20 minutes.
# Ports: PRODCHECK_API_PORT (default 22999), PRODCHECK_FRONTEND_PORT (23000).
#
# PRODCHECK_ONLY=config   only the checks on the configuration (no boot; ~10 s)
# PRODCHECK_PROVE_BREAK   used by scripts/prove-gates.sh to show this check goes
#   red: `env` adds a variable the expected table does not list (to the NFT
#   poller, through the same temporary override file); `exit` gives prod-check
#   a placeholder JWT_SECRET, so prod-check exits 1 and nothing else starts.
set -uo pipefail
cd "$(dirname "$0")/.."

# PRODCHECK_PROJECT: another compose project name (scripts/prove-gates.sh uses its own)
PROJECT="${PRODCHECK_PROJECT:-lootex-prodcheck}"
API_PORT="${PRODCHECK_API_PORT:-22999}"
FRONTEND_PORT="${PRODCHECK_FRONTEND_PORT:-23000}"
READY_TIMEOUT="${PRODCHECK_READY_TIMEOUT:-1800}"

if [[ "${PRODCHECK_ONLY:-}" != config ]]; then
  for p in "$API_PORT" "$FRONTEND_PORT"; do
    if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
      echo "port $p is in use; set PRODCHECK_API_PORT / PRODCHECK_FRONTEND_PORT" >&2
      exit 2
    fi
  done
fi

rand() { openssl rand -hex "$1"; }
export JWT_SECRET AUTH_COOKIE_SECRET POSTGRES_PASSWORD REDIS_PASSWORD SSR_FORWARD_SECRET
JWT_SECRET="$(rand 32)"
AUTH_COOKIE_SECRET="$(rand 32)"
POSTGRES_PASSWORD="$(rand 24)"
REDIS_PASSWORD="$(rand 24)"
SSR_FORWARD_SECRET="$(rand 32)"
export API_HOST_PORT="$API_PORT" FRONTEND_HOST_PORT="$FRONTEND_PORT"
export PUBLIC_APP_URL="http://localhost:$FRONTEND_PORT"
export PUBLIC_API_BASE_URL="http://localhost:$API_PORT/api"
# never inherit a caller's BIND_ADDRESS: this check must not be reachable from the LAN
export BIND_ADDRESS=127.0.0.1
# Test the shipped configuration even in a customized builder checkout.
export SERVER_ENV_FILE=./apps/server/configs/.env.example
unset FRONTEND_RPC_URL THROTTLER_TRUST_PROXY REDIS_MAXMEMORY REDIS_CACHE_MAXMEMORY

TMP="$(mktemp -d "${TMPDIR:-/tmp}/prodcheck.XXXXXX")"
# The NFT poller would import 6,666 token ids from the public RPC: two are enough.
cat > "$TMP/prodcheck-override.yml" <<'EOF'
services:
  event-poller-nft-transfer:
    environment:
      NFT_POLLER_WHITELIST_SONEIUM: "0xfc8e7bda94874f6baa591dd70af0fda1fca201ab:0:1"
EOF
case "${PRODCHECK_PROVE_BREAK:-}" in
  "") ;;
  env) printf '      PRODCHECK_PROVE_UNLISTED: "1"\n' >> "$TMP/prodcheck-override.yml" ;;
  exit) printf '  prod-check:\n    environment:\n      JWT_SECRET: change-me-jwt-secret-prove-gates-0123456789\n' >> "$TMP/prodcheck-override.yml" ;;
  *) echo "unknown PRODCHECK_PROVE_BREAK=$PRODCHECK_PROVE_BREAK (env | exit)" >&2; exit 2 ;;
esac

COMPOSE=(docker compose -p "$PROJECT" -f docker-compose.yml -f docker-compose.prod.yml
         -f "$TMP/prodcheck-override.yml")
compose() { "${COMPOSE[@]}" "$@"; }
# a one-off `compose run` that must END (a refusal): cut off after REFUSE_TIMEOUT
# seconds (perl alarm survives exec; macOS has no timeout(1)) and its container
# removed even then (review 5, V17: a boot that wrongly succeeded hung here)
REFUSE_TIMEOUT="${PRODCHECK_REFUSE_TIMEOUT:-180}"
run_bounded() { # service extra-run-args...
  local svc="$1"; shift
  local name="$PROJECT-probe-$$-$RANDOM" code
  perl -e 'alarm shift; exec @ARGV' "$REFUSE_TIMEOUT" \
    "${COMPOSE[@]}" run --rm --no-deps -T --name "$name" "$@" "$svc" 2>&1
  code=$?
  docker rm -f "$name" > /dev/null 2>&1
  [[ $code -eq 142 ]] && echo "    (cut off after ${REFUSE_TIMEOUT}s: it did not refuse)"
  return $code
}
# in_svc <service> <command...>: the command's output; its exit status is the
# command's, and a failing `compose exec` (service down, no such binary) is a
# failure -- never an empty output that a `test -z` / `!` check reads as a pass
in_svc() { compose exec -T "$@"; }

BOOTED=0   # PRODCHECK_ONLY=config never starts (nor removes) anything
cleanup() {
  if [[ $BOOTED -eq 1 ]]; then
    echo "--- teardown"
    compose down -v --remove-orphans > "$TMP/down.log" 2>&1 || cat "$TMP/down.log"
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

PASSED=0; FAILED=0
pass() { echo "PASS $*"; PASSED=$((PASSED + 1)); }
fail() { echo "FAIL $*"; FAILED=$((FAILED + 1)); }
check() { # description command...
  local d="$1"; shift
  if "$@"; then pass "$d"; else fail "$d"; fi
}
status_of() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$1"; }

# --- the production profile's configuration (review 5, V18), before booting
check "production compose refuses to start without PUBLIC_API_BASE_URL (no localhost default)" \
  bash -c '! out="$(env -u PUBLIC_API_BASE_URL "$@" config -q 2>&1)" && grep -q "set PUBLIC_API_BASE_URL" <<<"$out"' _ "${COMPOSE[@]}"
check "production compose refuses to start without PUBLIC_APP_URL (no localhost default; X13)" \
  bash -c '! out="$(env -u PUBLIC_APP_URL "$@" config -q 2>&1)" && grep -q "set PUBLIC_APP_URL" <<<"$out"' _ "${COMPOSE[@]}"
check "production dependency install uses --frozen-lockfile" \
  bash -c '"$@" config 2>/dev/null | grep -q "pnpm install --prod=false --frozen-lockfile"' _ "${COMPOSE[@]}"

# review 6, X13: the effective environment of every service against the table
# (check-env.mjs prints a PASS/FAIL line per service and never a secret)
ENV_TABLE=scripts/prod-profile/expected-env.tsv
env_matches_table() { # label < {"service": {"VAR": "value"}}
  local out rc
  out="$(node scripts/prod-profile/check-env.mjs "$ENV_TABLE" apps/server/configs/.env.example "$1")"; rc=$?
  printf '%s\n' "$out" | sed 's/^/    /'
  [[ $rc -eq 0 ]] && grep -q '^PASS env' <<<"$out"
}
config_env() {
  local json
  json="$(compose config --format json 2>/dev/null)" || { echo "    compose config failed"; return 1; }
  node -e 'const c=JSON.parse(require("fs").readFileSync(0,"utf8")); const o={};
    for (const [n,s] of Object.entries(c.services||{})) o[n]=s.environment||{};
    process.stdout.write(JSON.stringify(o));' <<<"$json" | env_matches_table "compose config"
}
check "every service's effective environment (compose config) is exactly the expected table" config_env

if [[ "${PRODCHECK_ONLY:-}" == config ]]; then
  echo "prod-profile: $PASSED passed, $FAILED failed (configuration only, PRODCHECK_ONLY=config)"
  [[ $FAILED -eq 0 && $PASSED -gt 0 ]]; exit
fi

echo "--- up (project $PROJECT, API :$API_PORT, frontend :$FRONTEND_PORT)"
BOOTED=1
if ! compose up -d 2>&1 | tail -40; then :; fi
if [[ -z "$(compose ps -q backend-api)" ]]; then
  fail "compose up started backend-api"
  # each one-shot's own last lines (one combined tail hid backend-build's error)
  for svc in prod-check deps backend-build migrate frontend-config; do
    echo "--- logs: $svc"; compose logs --no-color --tail 25 "$svc" 2>&1
  done
  echo "prod-profile: $PASSED passed, $FAILED failed"
  exit 1
fi

echo "--- waiting for the API and the frontend (next build runs at start)"
deadline=$(( $(date +%s) + READY_TIMEOUT ))
api_ok=0; web_ok=0
while [[ $(date +%s) -lt $deadline ]]; do
  [[ $api_ok -eq 1 ]] || { [[ "$(status_of "http://127.0.0.1:$API_PORT/api/v3")" == 200 ]] && api_ok=1; }
  [[ $web_ok -eq 1 ]] || { [[ "$(status_of "http://127.0.0.1:$FRONTEND_PORT/")" == 200 ]] && web_ok=1; }
  [[ $api_ok -eq 1 && $web_ok -eq 1 ]] && break
  # a crashed service does not come back by waiting
  # (with restart: unless-stopped a crash shows as `restarting`)
  if compose ps -a --format '{{.Service}} {{.State}}' | grep -E '^backend-api (exited|restarting)' >/dev/null ||
     [[ "$(docker inspect -f '{{.RestartCount}}' "$(compose ps -q frontend)" 2>/dev/null || echo 0)" -ge 3 ]]; then
    break
  fi
  sleep 10
done
check "API answers GET /api/v3 (version / health) with 200" test "$api_ok" -eq 1
check "frontend home page answers 200" test "$web_ok" -eq 1
if [[ $api_ok -ne 1 || $web_ok -ne 1 ]]; then
  compose ps -a
  compose logs --no-color --tail 60 backend-api frontend 2>&1 | tail -120
fi

# --- API in production mode
check "API runs with NODE_ENV=production" \
  test "$(compose exec -T backend-api printenv NODE_ENV 2>/dev/null)" = production
check "Swagger is off: /api/doc is 404" \
  test "$(status_of "http://127.0.0.1:$API_PORT/api/doc")" = 404
check "Swagger JSON is off: /api/doc-json is 404" \
  test "$(status_of "http://127.0.0.1:$API_PORT/api/doc-json")" = 404
check "API read GET /api/v3/orders/platform-fee answers 200" \
  test "$(status_of "http://127.0.0.1:$API_PORT/api/v3/orders/platform-fee")" = 200
check "the API does not use the dev stack's generated secret files" \
  in_svc backend-api sh -c 'test -z "${JWT_SECRET_FILE:-}" && test -z "${AUTH_COOKIE_SECRET_FILE:-}"'
# (if the mount were writable the probe file is removed again at once)
check "the API container cannot write to the checkout" \
  compose exec -T backend-api sh -c \
  'if touch /app/.prodcheck-write-probe 2>/dev/null; then rm -f /app/.prodcheck-write-probe; exit 1; fi'
check "the NFT poller container cannot write to the checkout" \
  compose exec -T event-poller-nft-transfer sh -c \
  'if touch /app/.prodcheck-write-probe 2>/dev/null; then rm -f /app/.prodcheck-write-probe; exit 1; fi'


# --- placeholder secrets are refused (a short second boot of the API service)
refused() { # expect-message extra-run-args...
  local expect="$1"; shift
  local out code
  out="$(run_bounded backend-api "$@")"; code=$?
  echo "$out" | grep -E 'Refusing|AuthSecrets|failed to start' | head -3 | sed 's/^/    /'
  [[ $code -ne 0 ]] && echo "$out" | grep -q "$expect"
}
check "production API refuses the .env.example placeholder secrets (non-zero exit + message)" \
  refused "Refusing to start in production" \
  -e JWT_SECRET=change-me-jwt-secret -e AUTH_COOKIE_SECRET=change-me-cookie-secret
check "production API refuses a short secret" \
  refused "shorter than 32" -e JWT_SECRET=short-but-not-a-placeholder
check "development API published on 0.0.0.0 refuses placeholder secrets (S10)" \
  refused "reachable beyond this machine" \
  -e NODE_ENV=development -e PUBLISHED_BIND_ADDRESS=0.0.0.0 \
  -e JWT_SECRET=change-me-jwt-secret -e AUTH_COOKIE_SECRET=change-me-cookie-secret
# review 4, U2: the operator fee recipient must be usable (configuration/service-fee.ts)
check "production API refuses SERVICE_FEE_ADDRESS = the zero address with a fee rate (U2)" \
  refused "SERVICE_FEE_ADDRESS is not a usable fee recipient" \
  -e SERVICE_FEE_ADDRESS=0x0000000000000000000000000000000000000000 -e SERVICE_FEE_RATE=2
check "production API refuses a SERVICE_FEE_RATE without SERVICE_FEE_ADDRESS (U2)" \
  refused "SERVICE_FEE_ADDRESS is empty" \
  -e SERVICE_FEE_ADDRESS= -e SERVICE_FEE_RATE=2
# review 4 orchestrator defaults (W8): the fee recipient is not a Seaport
# contract; a production process needs API_PUBLIC_URL
check "production API refuses SERVICE_FEE_ADDRESS = the configured Seaport contract" \
  refused "SERVICE_FEE_ADDRESS is a marketplace contract" \
  -e CHAIN_SEAPORT_ADDRESS=0x00000000000000000000000000000000005ea901 \
  -e SERVICE_FEE_ADDRESS=0x00000000000000000000000000000000005ea901 -e SERVICE_FEE_RATE=2
check "production API refuses to start without API_PUBLIC_URL" \
  refused "API_PUBLIC_URL must be the public http(s) URL" -e API_PUBLIC_URL=
check "the event poller gets API_PUBLIC_URL too (every production server process requires it)" \
  test "$(compose exec -T event-poller printenv API_PUBLIC_URL 2>/dev/null | tr -d '\r')" = "$PUBLIC_API_BASE_URL"
# review 4, default (e): the API knows its public URL, so the production session
# cookie can be SameSite=Lax when API and frontend are the same site
check "API_PUBLIC_URL of the API is the public API URL (session cookie SameSite, cookie-site.ts)" \
  test "$(compose exec -T backend-api printenv API_PUBLIC_URL 2>/dev/null | tr -d '\r')" = "$PUBLIC_API_BASE_URL"
# review 6, X13: the development cookie and an undecidable SameSite never boot
check "production API refuses AUTH_LOCAL_COOKIE=true (X13)" \
  refused 'AUTH_LOCAL_COOKIE must be empty or "false"' -e AUTH_LOCAL_COOKIE=true
check "production API on sibling hosts refuses to start without AUTH_COOKIE_SAMESITE (V12 / X13)" \
  refused "Set AUTH_COOKIE_SAMESITE=lax" \
  -e APP_URL=https://app.example.com -e API_PUBLIC_URL=https://api.example.com/api -e AUTH_COOKIE_SAMESITE=
# review 7 (open item of review 6): the boot self-test of log redaction
# (core/log/redaction-self-test.ts) refuses a production process when a
# canary survives. LOG_REDACTION_PROVE_BREAK (test only; CI refuses any
# *_PROVE_BREAK) plants a secret no list knows, so its canary survives the
# REAL redactor; the refusal must name the variable. Every server process
# runs the self-test: the API and a poller are booted here.
canary_refused() { # service
  local out code
  out="$(run_bounded "$1" -e LOG_REDACTION_PROVE_BREAK=survive)"; code=$?
  echo "$out" | grep -E 'refusing to start in production' | head -2 | cut -c1-300 | sed 's/^/    /'
  [[ $code -ne 0 ]] &&
    echo "$out" | grep -q "refusing to start in production: log redaction self-test failed: a canary built from the value of LOG_REDACTION_PROVE_BREAK survived"
}
check "production API refuses to start when a log canary survives redaction (planted: LOG_REDACTION_PROVE_BREAK)" \
  canary_refused backend-api
check "production Seaport poller refuses to start when a log canary survives redaction (planted: LOG_REDACTION_PROVE_BREAK)" \
  canary_refused event-poller

# --- the session cookie a real sign-in sets (X13): attributes from Set-Cookie
signin_cookie() {
  local out
  out="$(node scripts/prod-profile/sign-in.mjs "http://127.0.0.1:$API_PORT/api" "$PUBLIC_APP_URL" 2>&1)" ||
    { echo "    sign-in failed: $out"; return 1; }
  echo "    Set-Cookie: $out"
  # one cookie, marketplace_auth with a value; Secure; HttpOnly; SameSite=Lax
  # (APP_URL and API_PUBLIC_URL are the same host, cookie-site.ts); no Domain
  # (AUTH_COOKIE_DOMAIN empty: host-only); Path=/
  node -e 'const r=JSON.parse(process.argv[1]); const c=r.cookies.filter(x=>x.name==="marketplace_auth");
    const ok = r.cookies.length===1 && c.length===1 && c[0].valueLength>20 && c[0].secure===true &&
      c[0].httpOnly===true && c[0].sameSite==="lax" && c[0].domain===null && c[0].path==="/";
    process.exit(ok?0:1);' "$out"
}
check "a real sign-in sets the session cookie Secure; HttpOnly; SameSite=Lax; host-only; Path=/ (X13)" signin_cookie

# --- prod-check and the redis service refuse bad passwords (third review T18)
# prod-check is a one-shot with no network; a refusal is a non-zero exit with
# the variable's name in the message (never its value).
prodcheck_refuses() { # expect-message extra-run-args...
  local expect="$1"; shift
  local out code
  out="$(run_bounded prod-check "$@")"; code=$?
  echo "$out" | grep 'prod-check:' | head -3 | sed 's/^/    /'
  [[ $code -ne 0 ]] && echo "$out" | grep -q "$expect"
}
check "prod-check accepted the generated (hex) secrets of this run" \
  test "$(docker inspect -f '{{.State.ExitCode}}' "$(compose ps -aq prod-check | head -1)" 2>/dev/null)" = 0
check "prod-check refuses a placeholder DB password in upper case (CHANGE-ME-…)" \
  prodcheck_refuses "POSTGRES_PASSWORD is a placeholder" \
  -e POSTGRES_PASSWORD=CHANGE-ME-0123456789abcdef
check "prod-check refuses a placeholder Redis password in mixed case (Change_Me_…)" \
  prodcheck_refuses "REDIS_PASSWORD is a placeholder" \
  -e REDIS_PASSWORD=Change_Me_0123456789abcdef
check "prod-check refuses a REDIS_PASSWORD with a double quote" \
  prodcheck_refuses "REDIS_PASSWORD must not contain" \
  -e 'REDIS_PASSWORD=0123456789abcdef"x'
check "prod-check refuses a REDIS_PASSWORD with a newline (config line injection)" \
  prodcheck_refuses "REDIS_PASSWORD must not contain" \
  -e "REDIS_PASSWORD=$(printf '0123456789abcdef\nrequirepass x')"
# the redis service itself (also the dev stack) refuses to write such a
# password into redis.conf; if it ever accepted one, redis-server would keep
# running, so the run is cut off after 60 s (perl alarm survives exec)
redis_refuses() { # password
  local out code
  out="$(REFUSE_TIMEOUT=60 run_bounded redis -e "REDIS_PASSWORD=$1")"; code=$?
  echo "$out" | grep 'redis:' | head -2 | sed 's/^/    /'
  [[ $code -ne 0 ]] && echo "$out" | grep -q "REDIS_PASSWORD must not contain"
}
check "redis refuses a REDIS_PASSWORD with a backslash" \
  redis_refuses '0123456789abcdef\x'
check "redis refuses a REDIS_PASSWORD with a newline" \
  redis_refuses "$(printf '0123456789abcdef\nrequirepass x')"

# --- trust proxy (T16) and error responses (T2)
check "production API believes exactly one X-Forwarded-For hop (THROTTLER_TRUST_PROXY=1)" \
  test "$(compose exec -T backend-api printenv THROTTLER_TRUST_PROXY 2>/dev/null | tr -d '\r')" = 1
unknown_route_generic() {
  local out
  out="$(curl -s -i --max-time 20 "http://127.0.0.1:$API_PORT/api/v3/no-such-route-prodcheck?u=https://x.example/k")"
  [[ "$out" == *" 404"* ]] &&
    grep -qi '^x-correlation-id: [0-9a-f-]\{36\}' <<<"$out" &&
    [[ "$out" != *"Cannot GET"* && "$out" != *"://"* && "$out" != *"no-such-route"* ]]
}
check "unknown route: generic 404 with a correlation id, no echo of path or URL" unknown_route_generic

# --- ports: nothing but the API and frontend, and those on 127.0.0.1
# `docker port` lists every published port of a container (empty = none).
# Review 6, X22: a service that is not running, or a failing `docker port`,
# used to read as "nothing published"; now it is a failure.
not_published() { # service
  local id out
  id="$(compose ps -q "$1")" && [[ -n "$id" ]] || { echo "    $1 has no running container"; return 1; }
  out="$(docker port "$id")" || { echo "    docker port $1 failed"; return 1; }
  [[ -z "$out" ]] || { echo "    $1 publishes: $out"; return 1; }
}
check "Postgres is not published on the host" not_published postgres
check "Redis is not published on the host" not_published redis
check "API port is published on 127.0.0.1 only" \
  test "$(compose port backend-api 2999 2>/dev/null)" = "127.0.0.1:$API_PORT"
check "frontend port is published on 127.0.0.1 only" \
  test "$(compose port frontend 3000 2>/dev/null)" = "127.0.0.1:$FRONTEND_PORT"
# the password is in a config file, not on redis-server's command line
# (the password goes to grep through stdin, never argv)
# (compared here, in this shell: the password never goes to a command line)
redis_cmdline_clean() {
  local cmdline
  cmdline="$(in_svc redis sh -c 'tr "\0" " " < /proc/1/cmdline')" || return 1
  [[ "$cmdline" == *redis-server* && "$cmdline" != *"$REDIS_PASSWORD"* ]]
}
check "Redis password is not on the redis-server command line" redis_cmdline_clean
redis_noauth() { compose exec -T redis redis-cli ping 2>&1 | grep -q NOAUTH; }
check "Redis requires its password" redis_noauth

# --- review 8, Z17: both Redis roles, at RUNTIME (what redis-server actually
# runs with, not what compose says): a memory cap > 0, the role's eviction
# policy and the role's persistence. The password goes through the
# container's own environment (single quotes: expanded inside), never argv here.
redis_config() { # service parameter -> value
  in_svc "$1" sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli --no-auth-warning CONFIG GET "$0" | sed -n 2p' "$2" 2>/dev/null | tr -d '\r'
}
redis_runtime_ok() { # service policy persistence(on|off)
  local mem policy save
  mem="$(redis_config "$1" maxmemory)"; policy="$(redis_config "$1" maxmemory-policy)"; save="$(redis_config "$1" save)"
  echo "    $1: maxmemory=$mem policy=$policy save='$save'"
  [[ "$mem" =~ ^[0-9]+$ && "$mem" -gt 0 && "$policy" == "$2" ]] || return 1
  if [[ "$3" == off ]]; then [[ -z "$save" ]]; else [[ -n "$save" ]]; fi
}
check "redis (state store) runs with maxmemory > 0, noeviction, RDB snapshots on (Z17)" \
  redis_runtime_ok redis noeviction on
check "redis-cache (cache store) runs with maxmemory > 0, allkeys-lru, no persistence (Z17)" \
  redis_runtime_ok redis-cache allkeys-lru off
check "redis-cache is not published on the host" not_published redis-cache
redis_cache_noauth() { compose exec -T redis-cache redis-cli ping 2>&1 | grep -q NOAUTH; }
check "redis-cache requires its password" redis_cache_noauth
# a size of 0 (= no limit) is refused by both services (Z17)
maxmemory_refused() { # service variable
  local out code
  out="$(REFUSE_TIMEOUT=60 run_bounded "$1" -e "$2=0")"; code=$?
  echo "$out" | grep "$1:" | head -1 | sed 's/^/    /'
  [[ $code -ne 0 ]] && echo "$out" | grep -q "$2 must be a positive size"
}
check "redis refuses REDIS_MAXMEMORY=0 (no limit; Z17)" maxmemory_refused redis REDIS_MAXMEMORY
check "redis-cache refuses REDIS_CACHE_MAXMEMORY=0 (no limit; Z17)" maxmemory_refused redis-cache REDIS_CACHE_MAXMEMORY

# --- frontend
# Next renames its process to "next-server", so judge the container command,
# the build output and the served page instead of the process title
cmd="$(docker inspect -f '{{json .Config.Cmd}}' "$(compose ps -q frontend)" 2>/dev/null)"
check "frontend command execs 'next start'" bash -c '[[ "$1" == *"exec node_modules/.bin/next start"* ]]' _ "$cmd"
check "frontend command does not run 'next dev'" bash -c '[[ "$1" != *"next dev"* ]]' _ "$cmd"
check "frontend command does not build (built once by frontend-build; a restart never rebuilds)" \
  bash -c '[[ "$1" != *"next build"* ]]' _ "$cmd"
check "frontend-build completed" test "$(docker inspect -f '{{.State.ExitCode}}' "$(compose ps -aq frontend-build)" 2>/dev/null)" = 0
check "frontend serves a production build (.next/BUILD_ID)" \
  compose exec -T frontend test -s .next/BUILD_ID
home_is_prod() {
  local html; html="$(curl -s --max-time 20 "http://127.0.0.1:$FRONTEND_PORT/")"
  [[ -n "$html" && "$html" != *webpack-hmr* && "$html" != *react-refresh* && "$html" != */_next/static/development/* ]]
}
check "home page is not a dev-server page (no HMR / react-refresh)" home_is_prod
check "frontend runs with NODE_ENV=production" \
  test "$(compose exec -T frontend printenv NODE_ENV 2>/dev/null)" = production
frontend_env_clean() {
  local env_out
  env_out="$(in_svc frontend env 2>/dev/null)" || return 1
  [[ "$env_out" == *NODE_ENV=* ]] &&
    ! grep -qE '^(JWT_SECRET|AUTH_COOKIE_SECRET|POSTGRES_PASSWORD|REDIS_PASSWORD|CHAIN_RPC_URL)' <<<"$env_out"
}
check "frontend environment holds no server secret" frontend_env_clean
# the secrets are passed to the grep through the container's stdin, not argv/env
# exit 0 only when grep searched both trees and found nothing (grep: 1 = no
# match, 2 = error); a failing exec or a missing build is a failure
bundle_has_no_secret() {
  printf '%s\n' "$JWT_SECRET" "$AUTH_COOKIE_SECRET" "$POSTGRES_PASSWORD" "$REDIS_PASSWORD" "$SSR_FORWARD_SECRET" |
    in_svc frontend sh -c 'test -d .next/static && test -d .next/server || exit 3
      found="$(grep -rlF -f /dev/stdin .next/static .next/server)"; rc=$?
      [ "$rc" -eq 1 ] && exit 0
      printf "%s\n" "$found" | head -3; exit 1'
}
check "built frontend bundle contains none of the server secrets (SSR_FORWARD_SECRET included)" bundle_has_no_secret
# SSR forwards the visitor IP (decision 2026-12-08): API and frontend server hold the
# same SSR_FORWARD_SECRET (compared through a hash, never printed)
ssr_secret_shared() {
  local a f
  a="$(compose exec -T backend-api sh -c 'printf %s "$SSR_FORWARD_SECRET" | sha256sum' 2>/dev/null)"
  f="$(compose exec -T frontend sh -c 'printf %s "$SSR_FORWARD_SECRET" | sha256sum' 2>/dev/null)"
  [[ -n "$a" && "$a" == "$f" && "$a" != "$(printf '' | sha256sum)" ]]
}
check "API and frontend server share SSR_FORWARD_SECRET" ssr_secret_shared
check "prod-check refuses a short SSR_FORWARD_SECRET" \
  prodcheck_refuses "SSR_FORWARD_SECRET is shorter than 32" -e SSR_FORWARD_SECRET=0123456789abcdef

# --- the serving processes do not run as root
for svc in backend-api event-poller event-poller-nft-transfer frontend; do
  check "$svc runs as a non-root user" \
    bash -c '[[ "$1" =~ ^[0-9]+$ && "$1" != 0 ]]' _ "$(compose exec -T "$svc" id -u 2>/dev/null | tr -d '\r')"
done

# --- every long-running service is up and has a restart policy
for svc in backend-api event-poller event-poller-nft-transfer frontend postgres redis redis-cache; do
  state="$(compose ps -a --format '{{.Service}} {{.State}}' | awk -v s="$svc" '$1 == s {print $2}')"
  check "$svc is running" test "$state" = running
  policy="$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$(compose ps -q "$svc")" 2>/dev/null)"
  check "$svc restarts unless stopped" test "$policy" = unless-stopped
done

# --- the effective environment of every container of the booted profile (X13):
# docker inspect's Env minus the Env the image itself sets
inspect_env() {
  local ids
  ids="$(compose ps -aq)" && [[ -n "$ids" ]] || { echo "    no container of the profile"; return 1; }
  # shellcheck disable=SC2086
  docker inspect $ids | node -e '
    const { execFileSync } = require("child_process");
    const cs = JSON.parse(require("fs").readFileSync(0, "utf8")); const out = {};
    for (const c of cs) {
      const svc = c.Config.Labels["com.docker.compose.service"];
      if (c.Name.includes("-probe-")) continue;
      const img = JSON.parse(execFileSync("docker", ["image", "inspect", c.Image]))[0].Config.Env || [];
      const own = new Set(img);
      const env = {};
      for (const kv of c.Config.Env || []) {
        if (own.has(kv)) continue;
        const i = kv.indexOf("="); env[kv.slice(0, i)] = kv.slice(i + 1);
      }
      if (out[svc]) { console.error("two containers of " + svc); process.exit(1); }
      out[svc] = env;
    }
    process.stdout.write(JSON.stringify(out));' | env_matches_table "docker inspect"
}
check "every container's effective environment (docker inspect) is exactly the expected table" inspect_env

echo "prod-profile: $PASSED passed, $FAILED failed"
[[ $FAILED -eq 0 && $PASSED -gt 0 ]]
