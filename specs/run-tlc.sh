#!/usr/bin/env bash
# Run the TLC model checker on the specs in this directory.
#
#   specs/run-tlc.sh                 every scenario, the code as it is now
#   specs/run-tlc.sh --as-found      every scenario, the code as found on 2026-12-07
#                                    (before the fixes of verification/tlc-findings.md)
#   specs/run-tlc.sh OrderLifecycle.sync.cfg [more.cfg ...]   selected configs
#   specs/run-tlc.sh --as-found-only retry    one guard put back to as found:
#                                             shows what that guard is for
#   specs/run-tlc.sh --as-found-set '{"retry"}' OrderLifecycle.cfg   chosen guards
#   specs/run-tlc.sh --set 'HasUniqueIndex = FALSE' OrderLifecycle.cfg
#                                         override a constant (mutation test)
#
# For each config TLC is run repeatedly: when a property is violated the
# counterexample is saved, the property is dropped, and TLC runs again, until
# the remaining properties hold on the whole state space.  That way every
# property gets its own verdict instead of only the first violation.
#
# Runs in a throw-away container (no ports published, nothing but this
# directory mounted).  Needs: docker, and .tools/tla2tools.jar (downloaded on
# first use from the official TLA+ release).
#
# Exit status (review 6 X22: a gate must not pass vacuously): 0 when every
# config was run and each property got a HELD or VIOLATED verdict (whether a
# VIOLATED one is expected is scripts/verify.sh's question, against
# expected-violations.txt); non-zero when a config is missing or unreadable
# (3), TLC failed on a config (ERROR: parse error, deadlock; 3), no config was
# run (4), or the summary has no HELD / VIOLATED line (5).
#   TLC_EXTRA_CFGS="A.cfg B.cfg"   configs run after the others (a meta-test
#                                  names one that does not exist and expects
#                                  a non-zero exit: scripts/prove-gates.sh)
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
JAR_URL="https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar"
IMAGE="${TLC_IMAGE:-eclipse-temurin:21-jre}"

if [[ -z "${IN_TLC_CONTAINER:-}" ]]; then
  mkdir -p "$DIR/.tools"
  if [[ ! -s "$DIR/.tools/tla2tools.jar" ]]; then
    curl -fsSL -o "$DIR/.tools/tla2tools.jar" "$JAR_URL"
  fi
  exec docker run --rm -e IN_TLC_CONTAINER=1 -e TLC_EXTRA_CFGS="${TLC_EXTRA_CFGS:-}" \
    -v "$DIR":/specs -w /specs \
    "$IMAGE" bash /specs/run-tlc.sh "$@"
fi

# ---------------------------------------------------------------- in container
ALL_GUARDS='{"statechart", "syncAtomic", "ownerFromChain", "checkEmitter", "retry", "idempotent", "nftInvalidates", "view", "bestAtomic", "keyAfterHandle", "atomicConsume", "keyByNonce", "domainBound", "park", "counterFilter", "transientCounts", "reachedCheck", "typedTransient", "stallAlert", "counterCanonical", "rangeFinality", "ownerToken", "supersedeSale", "resyncFirstRead", "watchdog", "checkBeforeWrite", "counterLag", "counterAhead", "isolateReval", "cancelLogIndex", "abortInHandlers", "pinnedReads", "chainTimeSettle", "retryAfterRange", "hideParkedSide", "deriveAtCreate", "oneHead", "revertFinal", "clampStale", "logDriven", "offerNeedsIndex", "serveNeedsIndex", "conflictSafe", "retryOnTimer", "retryDeferred", "infraNoVerdict", "continuousLag", "strictNoClamp", "sideBudget", "stopInSideLoop", "ownerOneRow", "ownerNewerRead", "revertBlock", "readAtStored", "provDeleteGuard", "resolveAtRead", "failGreatest", "burnRead"}'
ASFOUND=""
LABEL="now"
CFGS=()
SETS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --as-found) ASFOUND="$ALL_GUARDS"; LABEL="asfound"; shift ;;
    --as-found-set) ASFOUND="$2"; LABEL="custom"; shift 2 ;;
    --as-found-only)   # one guard as found, the rest as now
      ASFOUND="{\"$2\"}"; LABEL="asfound-only-$2"; shift 2 ;;
    --set)       # override one constant, e.g. --set 'HasUniqueIndex = FALSE'
      SETS+=("$2"); LABEL="${LABEL}+$(echo "$2" | tr -d ' "{}' | tr '=' '-')"; shift 2 ;;
    *) CFGS+=("$1"); shift ;;
  esac
done
if [[ ${#CFGS[@]} -eq 0 ]]; then
  CFGS=(HolderBalance.cfg CollectionScope.cfg OrderLifecycle.cfg OrderLifecycle.sync.cfg OrderLifecycle.transfer.cfg
        OrderLifecycle.replay.cfg OrderLifecycle.forge.cfg OrderLifecycle.best.cfg
        OrderLifecycle.erc1155.cfg OrderLifecycle.erc1155x.cfg OrderLifecycle.live.cfg
        OrderLifecycle.closed.cfg OrderLifecycle.product.cfg OrderLifecycle.strict.cfg
        OrderLifecycle.counter.cfg OrderLifecycle.ahead.cfg OrderLifecycle.ahead.live.cfg
        OrderLifecycle.lag.cfg OrderLifecycle.lag.live.cfg OrderLifecycle.create.cfg
        OrderLifecycle.infra.cfg OrderLifecycle.infra.step.cfg
        PollerProgress.cfg PollerProgress.live.cfg
        PollerProgress.poison.cfg PollerProgress.poison.live.cfg
        PollerProgress.outage.cfg PollerProgress.outage.live.cfg
        PollerProgress.split.cfg PollerProgress.split.live.cfg
        PollerProgress.reorg.cfg PollerProgress.reorg.live.cfg
        PollerProgress.reorgcancel.cfg PollerProgress.reorgcancel.live.cfg
        PollerProgress.sidestuck.cfg PollerProgress.sidestuck.live.cfg
        PollerProgress.sideretry.cfg PollerProgress.sideretry.live.cfg
        PollerProgress.sideflood.cfg PollerProgress.sideflood.live.cfg
        PollerProgress.deferrace.cfg PollerProgress.deferrace.live.cfg
        AssetOwnership.cfg AssetOwnership.live.cfg AssetOwnership.burn.cfg AssetOwnership.burn.live.cfg
        AssetOwnership.remint.cfg AssetOwnership.remint.live.cfg
        AuthChallenge.cfg JobLock.cfg JobLock.live.cfg
        ReadSession.cfg ReadSession.revert.cfg ReadSession.stale.cfg ReadSession.lag.cfg
        SignedOrderRepair.cfg SignedOrderRepair.share.cfg SignedOrderRepair.live.cfg
        SignedOrderRepair.restart.cfg SignedOrderRepair.restart.live.cfg)
fi
if [[ -n "${TLC_EXTRA_CFGS:-}" ]]; then
  read -r -a EXTRA <<< "$TLC_EXTRA_CFGS"
  CFGS+=("${EXTRA[@]}")
fi
FAILED=0   # a config missing / unreadable, or TLC could not check it
RAN=0      # configs TLC was run on

OUT="out/$LABEL"
mkdir -p "$OUT" .tools/gen
SUMMARY="$OUT/summary.txt"
: > "$SUMMARY"

props_of() {   # names listed under INVARIANTS / PROPERTIES
  awk '/^(INVARIANTS|PROPERTIES)/{on=1;next} /^[A-Z_]+/{on=0} on&&NF{print $1}' "$1"
}
kind_of() {    # INVARIANTS or PROPERTIES
  { grep -E -m1 '^(INVARIANTS|PROPERTIES)' "$1" || true; } | awk '{print $1}'
}

for cfg in "${CFGS[@]}"; do
  if [[ ! -f "$cfg" || ! -r "$cfg" ]] || ! head -c1 "$cfg" > /dev/null 2>&1; then
    echo "MISSING   $cfg  (no such readable file)" | tee -a "$SUMMARY"
    FAILED=1; continue
  fi
  RAN=$((RAN + 1))
  module="${cfg%%.*}"
  name="${cfg%.cfg}"
  kind="$(kind_of "$cfg")"
  mapfile -t remaining < <(props_of "$cfg")
  if [[ ${#remaining[@]} -eq 0 ]]; then
    echo "ERROR     $name  (no INVARIANTS / PROPERTIES listed: nothing would be checked)" | tee -a "$SUMMARY"
    FAILED=1; continue
  fi
  round=0
  while [[ ${#remaining[@]} -gt 0 ]]; do
    round=$((round + 1))
    gen=".tools/gen/$name.$LABEL.$round.cfg"
    awk '/^(INVARIANTS|PROPERTIES)/{exit} {print}' "$cfg" > "$gen"
    if [[ -n "$ASFOUND" ]]; then
      sed -i "s/^  AsFound = .*/  AsFound = $ASFOUND/" "$gen"
    fi
    for kv in "${SETS[@]}"; do
      sed -i "s/^  ${kv%%=*}= .*/  $kv/" "$gen"
    done
    { echo "$kind"; printf '  %s\n' "${remaining[@]}"; } >> "$gen"
    log="$OUT/$name.$round.out"
    set +e
    java -XX:+UseParallelGC -cp .tools/tla2tools.jar tlc2.TLC -config "$gen" \
      -workers auto -metadir "/tmp/tlc/$name.$round" -noGenerateSpecTE \
      "$module.tla" > "$log" 2>&1
    set -e
    stats="$(grep -E 'states generated, .* distinct states found, 0 states left' "$log" | tail -1 || true)"
    took="$(grep -E '^Finished in' "$log" | tail -1 || true)"
    # "Invariant X is violated", "Temporal property X was violated" or, when
    # several fail at once, "Temporal properties X and Y were violated": the
    # first one named is dropped and TLC runs again for the others.
    bad="$(grep -oE '(Invariant [A-Za-z0-9_]+ is violated|Action property [A-Za-z0-9_]+ is violated|Temporal property [A-Za-z0-9_]+ was violated|Temporal properties [A-Za-z0-9_]+)' "$log" | head -1 | sed -E 's/^(Invariant|Action property|Temporal property|Temporal properties) ([A-Za-z0-9_]+).*/\2/' || true)"
    if [[ -n "$bad" ]]; then
      mv "$log" "$OUT/$name.$bad.trace.out"
      echo "VIOLATED  $name  $bad  (trace: specs/$OUT/$name.$bad.trace.out)" | tee -a "$SUMMARY"
      next=()
      for p in "${remaining[@]}"; do [[ "$p" == "$bad" ]] || next+=("$p"); done
      remaining=("${next[@]}")
    elif grep -q 'No error has been found' "$log"; then
      for p in "${remaining[@]}"; do
        echo "HELD      $name  $p  | $stats | $took" | tee -a "$SUMMARY"
      done
      remaining=()
    else
      echo "ERROR     $name  (deadlock, parse or evaluation error; see specs/$log)" | tee -a "$SUMMARY"
      FAILED=1
      grep -E 'Error|Deadlock|deadlock' "$log" | head -5 | tee -a "$SUMMARY"
      remaining=()
    fi
  done
done

echo
echo "Summary written to specs/$SUMMARY"
if [[ $RAN -eq 0 ]]; then
  echo "run-tlc: no config was run" >&2; exit 4
fi
if ! grep -qE '^(HELD|VIOLATED) ' "$SUMMARY"; then
  echo "run-tlc: $SUMMARY has no HELD / VIOLATED line" >&2; exit 5
fi
if [[ $FAILED -ne 0 ]]; then
  echo "run-tlc: a config is missing / unreadable or TLC could not check it (MISSING / ERROR lines above)" >&2; exit 3
fi
