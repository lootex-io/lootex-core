#!/usr/bin/env bash
# Picks the RPC endpoint the e2e stack forks the chain from (review 6, X24).
#
#   scripts/fork-rpc.sh            prints the first endpoint that answers
#
# E2E_FORK_URL is a comma-separated list, tried in order (default: the
# chain's two public endpoints of apps/server/configs/.env.example,
# https://rpc.soneium.org then https://soneium.drpc.org). An endpoint counts only
# when it answers eth_chainId with CHAIN_ID of configs/.env.example (a fork of
# another chain is not a fallback) and eth_blockNumber with a block number.
# Prints the chosen URL on stdout (diagnostics on stderr; an endpoint's URL may
# carry a key, so only its scheme and host are printed). FAILS (exit 1) when
# none answers: the e2e stages never run against nothing (fail closed).
# Used by e2e/run.sh (up) and scripts/verify.sh (stage fork-rpc).
set -uo pipefail
cd "$(dirname "$0")/.."

LIST="${E2E_FORK_URL:-https://rpc.soneium.org,https://soneium.drpc.org}"
CHAIN_ID="$(sed -nE 's/^CHAIN_ID=([0-9]+)\s*$/\1/p' apps/server/configs/.env.example | head -1)"
[[ "$CHAIN_ID" =~ ^[0-9]+$ ]] || { echo "fork-rpc: no CHAIN_ID in apps/server/configs/.env.example" >&2; exit 1; }
TIMEOUT="${E2E_FORK_RPC_TIMEOUT:-20}"

host_of() { sed -E 's#^([a-z]+://)([^/@]*@)?([^/?]*).*#\1\3#' <<<"$1"; }
call() { # url method -> the "result" string, or nothing
  curl -sf -m "$TIMEOUT" -X POST "$1" -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":[]}" |
    sed -nE 's/.*"result" *: *"(0x[0-9a-fA-F]+)".*/\1/p'
}

tried=0
IFS=',' read -r -a URLS <<<"$LIST"
for raw in "${URLS[@]}"; do
  url="$(tr -d '[:space:]' <<<"$raw")"
  [[ -n "$url" ]] || continue
  tried=$((tried + 1))
  id="$(call "$url" eth_chainId)"
  if [[ -z "$id" ]]; then
    echo "fork-rpc: $(host_of "$url") did not answer eth_chainId" >&2; continue
  fi
  if [[ $((id)) -ne $CHAIN_ID ]]; then
    echo "fork-rpc: $(host_of "$url") is chain $((id)), not $CHAIN_ID" >&2; continue
  fi
  block="$(call "$url" eth_blockNumber)"
  if [[ -z "$block" || $((block)) -le 20 ]]; then
    echo "fork-rpc: $(host_of "$url") did not answer eth_blockNumber" >&2; continue
  fi
  echo "fork-rpc: using $(host_of "$url") (chain $CHAIN_ID, block $((block)))" >&2
  echo "$url"
  exit 0
done
echo "fork-rpc: none of the $tried fork RPC endpoint(s) in E2E_FORK_URL answered for chain $CHAIN_ID" >&2
exit 1
