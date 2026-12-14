#!/usr/bin/env bash
# End-to-end trading tests against a local anvil fork. See e2e/README.md.
#
#   e2e/run.sh            start a clean e2e stack, run the tests, tear it down
#   e2e/run.sh up         start a clean e2e stack and leave it running
#   e2e/run.sh test [..]  run the tests against the running e2e stack (args go to vitest)
#   e2e/run.sh browser [..] run the Playwright browser flows (e2e/browser) against the running stack
#   e2e/run.sh fault [..] run the fault-injection suite (e2e/fault: every public route under each
#                         single-dependency outage; stops and starts services of the stack)
#   e2e/run.sh db-test    run the server's database-backed tests against the e2e database
#   e2e/run.sh rebuild    recompile the server and restart its processes (after a server change)
#   e2e/run.sh down       remove the e2e stack and its volumes
#
# The stack has its own compose project and host ports, so it runs next to the
# normal `docker compose up` stack.
#
# E2E_FORK_URL: comma-separated RPC endpoints to fork from, tried in order
# (review 6, X24; default https://rpc.soneium.org,https://soneium.drpc.org);
# `up` forks from the first that answers for the configured chain
# (scripts/fork-rpc.sh) and FAILS when none does.
# E2E_PROVE_BREAK=stack (scripts/prove-gates.sh only): the stack's first
# `compose up` asks for an image that does not exist, to show that a stack that
# cannot start fails this script.
set -euo pipefail

cd "$(dirname "$0")/.."

ERC1155_ADDRESS=0x1155000000000000000000000000000000001155
ERC721_ADDRESS=0x0721000000000000000000000000000000000721
# E2E_PROJECT: a second stack next to the first (other host ports via E2E_*_PORT).
PROJECT="${E2E_PROJECT:-lootex-e2e}"
if [[ "$PROJECT" == lootex-e2e ]]; then BLOCK_FILE=e2e/.fork-block; else BLOCK_FILE="e2e/.fork-block-$PROJECT"; fi
export E2E_PROJECT="$PROJECT"

# Host ports of the e2e stack (docker-compose.yml / docker-compose.e2e.yml read them).
export FRONTEND_HOST_PORT="${E2E_FRONTEND_PORT:-13000}"
export API_HOST_PORT="${E2E_API_PORT:-12999}"
export POSTGRES_HOST_PORT="${E2E_POSTGRES_PORT:-15432}"
export REDIS_HOST_PORT="${E2E_REDIS_PORT:-16379}"
export E2E_ANVIL_PORT="${E2E_ANVIL_PORT:-18545}"
export E2E_RPC_PROXY_PORT="${E2E_RPC_PROXY_PORT:-18546}"

ANVIL_URL="http://127.0.0.1:$E2E_ANVIL_PORT"
API_URL="http://localhost:$API_HOST_PORT/api"
FRONTEND_URL="http://localhost:$FRONTEND_HOST_PORT"

# the list for `up`; every other command (which never recreates anvil) sees one URL
FORK_LIST="${E2E_FORK_URL:-}"
if [[ "$FORK_LIST" == *,* ]]; then export E2E_FORK_URL="${FORK_LIST%%,*}"; fi

COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.e2e.yml)
if [[ "${E2E_PROVE_BREAK:-}" == stack ]]; then
  BREAK_FILE="$(mktemp "${TMPDIR:-/tmp}/e2e-prove-break.XXXXXX")"
  trap 'rm -f "$BREAK_FILE"' EXIT
  printf 'services:\n  anvil:\n    image: lootex-prove-gates/no-such-image:0\n    pull_policy: always\n' > "$BREAK_FILE"
  COMPOSE_FILES+=(-f "$BREAK_FILE")
elif [[ -n "${E2E_PROVE_BREAK:-}" ]]; then
  echo "unknown E2E_PROVE_BREAK=$E2E_PROVE_BREAK (stack)" >&2; exit 2
fi
compose() {
  docker compose -p "$PROJECT" "${COMPOSE_FILES[@]}" "$@"
}

rpc() { # url method params-json
  curl -sf -m 30 -X POST "$1" -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":$3}"
}

assets_imported() {
  [[ "$(compose exec -T postgres psql -U lootex -d dex-mainnet -At \
    -c 'select count(*) from asset_extra' 2>/dev/null)" -ge 10 ]]
}

wait_for() { # description command...
  local what="$1"
  shift
  for _ in $(seq 1 240); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  echo "timed out waiting for $what" >&2
  return 1
}

up() {
  # the first endpoint of E2E_FORK_URL that answers (X24); none: fail here
  local fork_url head
  fork_url="$(E2E_FORK_URL="$FORK_LIST" scripts/fork-rpc.sh)" || { echo "no fork RPC endpoint answered (E2E_FORK_URL)" >&2; return 1; }
  # anvil (docker-compose.e2e.yml) forks from exactly this one endpoint
  export E2E_FORK_URL="$fork_url"
  # A few blocks behind the head, so the public node certainly has the state.
  head=$(rpc "$fork_url" eth_blockNumber '[]' | sed -nE 's/.*"result":"(0x[0-9a-fA-F]+)".*/\1/p')
  [[ -n "$head" ]] || { echo "the fork RPC endpoint did not answer eth_blockNumber" >&2; return 1; }
  export E2E_FORK_BLOCK=$((head - 20))
  echo "$E2E_FORK_BLOCK" >"$BLOCK_FILE"
  echo "forking $(sed -E 's#^([a-z]+://)([^/@]*@)?([^/?]*).*#\1\3#' <<<"$fork_url") at block $E2E_FORK_BLOCK"

  # A clean database, cache and chain. The dependency and build volumes are
  # kept (`down` removes them): reinstalling takes minutes and changes nothing.
  compose down --remove-orphans
  docker volume rm -f "${PROJECT}_pg_data" >/dev/null
  compose up -d anvil
  wait_for anvil rpc "$ANVIL_URL" eth_chainId '[]'

  # anvil continues the fork block's clock, which is behind by the 20 blocks
  # above; orders are stamped with the wall clock, so bring the chain up to it.
  rpc "$ANVIL_URL" anvil_setTime "[$(date +%s)]" >/dev/null

  # The fixtures (ERC-1155, burnable ERC-721) have to exist before the NFT
  # poller looks at its whitelist.
  local code
  code=$(sed -nE 's/.*"deployedBytecode": "(0x[0-9a-f]+)".*/\1/p' e2e/fixtures/E2E1155.json)
  rpc "$ANVIL_URL" anvil_setCode "[\"$ERC1155_ADDRESS\",\"$code\"]" >/dev/null
  code=$(sed -nE 's/.*"deployedBytecode": "(0x[0-9a-f]+)".*/\1/p' e2e/fixtures/E2E721.json)
  rpc "$ANVIL_URL" anvil_setCode "[\"$ERC721_ADDRESS\",\"$code\"]" >/dev/null

  compose up -d
  wait_for "the API" curl -sf -m 5 "$API_URL/v3/orders/platform-fee"
  wait_for "the frontend" curl -sf -m 60 -o /dev/null "$FRONTEND_URL"
  # the Postgres-backed tests need imported assets: wait for the NFT poller's
  # whitelist range sync to have imported some
  wait_for "the NFT poller to import the whitelisted tokens" assets_imported
  echo "e2e stack is up: frontend $FRONTEND_URL, API $API_URL, fork $ANVIL_URL"
}

down() {
  E2E_FORK_BLOCK=0 compose down -v --remove-orphans
  rm -f "$BLOCK_FILE"
}

rebuild() {
  export E2E_FORK_BLOCK
  E2E_FORK_BLOCK=$(cat "$BLOCK_FILE")
  compose run --rm migrate
  compose run --rm backend-build
  compose restart backend-api event-poller event-poller-nft-transfer
  wait_for "the API" curl -sf -m 5 "$API_URL/v3/orders/platform-fee"
}

run_tests() {
  E2E_FORK_BLOCK=$(cat "$BLOCK_FILE") \
    E2E_RPC_URL="$ANVIL_URL" \
    E2E_RPC_PROXY_URL="http://127.0.0.1:$E2E_RPC_PROXY_PORT" \
    E2E_API_URL="$API_URL" \
    E2E_FRONTEND_URL="$FRONTEND_URL" \
    node_modules/.bin/vitest run --config e2e/vitest.config.mts "$@"
}

# Browser flows (Playwright, injected wallet) against the running stack.
run_browser() {
  E2E_FORK_BLOCK=$(cat "$BLOCK_FILE") \
    E2E_RPC_URL="$ANVIL_URL" \
    E2E_RPC_PROXY_URL="http://127.0.0.1:$E2E_RPC_PROXY_PORT" \
    E2E_API_URL="$API_URL" \
    E2E_FRONTEND_URL="$FRONTEND_URL" \
    E2E_REPO_ROOT="$PWD" \
    node_modules/.bin/playwright test -c e2e/browser/playwright.config.ts "$@"
}

# Server tests that need a real Postgres (races on rows, the order-state
# trigger). They create and remove their own rows in the e2e database.
run_db_tests() {
  (cd apps/server &&
    TEST_POSTGRES_PORT="$POSTGRES_HOST_PORT" TEST_REDIS_PORT="$REDIS_HOST_PORT" \
      pnpm test:db "$@")
}

case "${1:-all}" in
  up) up ;;
  down) down ;;
  logs)
    # Compose interpolates the anvil command even for logs. Restore the
    # project's fork block, or a placeholder if startup failed before it.
    E2E_FORK_BLOCK="$(cat "$BLOCK_FILE" 2>/dev/null || echo 0)" compose logs --no-color --tail 500
    ;;
  rebuild) rebuild ;;
  test)
    shift
    run_tests "$@"
    ;;
  browser)
    shift
    run_browser "$@"
    ;;
  fault)
    shift
    E2E_SUITE=fault run_tests "$@"
    ;;
  db-test)
    shift
    run_db_tests "$@"
    ;;
  all)
    up
    status=0
    run_tests || status=$?
    run_db_tests || status=$?
    down
    exit $status
    ;;
  *)
    echo "usage: e2e/run.sh [up|test|browser|db-test|rebuild|down]" >&2
    exit 2
    ;;
esac
