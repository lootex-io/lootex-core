#!/usr/bin/env bash
# Upgrade test (review 4, guard B5): a database written by the code of the
# baseline commit 7791f4c4c3d7 (the last commit before this change set; pinned,
# review 5 V6: `HEAD` moves once the change is committed), with the nasty rows
# real users could have left in it, must upgrade to the current migrations
# without aborting, and the current server must boot on it and run its
# start-up sweep and expiry job without looping.
#
#   scripts/upgrade-test.sh            (scripts/verify.sh stage `upgrade-test`)
#
# Steps:
#   1. starts its own Postgres + Redis (compose project UPGRADE_PROJECT,
#      default `lootex-upgrade`, scripts/upgrade-test/compose.yml; ports
#      UPGRADE_PG_PORT 25432, UPGRADE_REDIS_PORT 26379 on 127.0.0.1) -- never
#      touches `conch` or `lootex-e2e`; two runs side by side need their own
#      UPGRADE_PROJECT and ports (a run removes its project at the start);
#   2. applies the baseline commit's migrations (`git show 7791f4c4c3d7:...`);
#   3. seeds scripts/upgrade-test/seed-legacy.sql (creator fees 2.555 / 50 /
#      10.004 / 1e-7, zero-address fee recipient, salts "007" / 0x+70 digits /
#      > 2^256 / a NUL byte / "+5", counters "-0" / "-1" / "1.5", mixed-case
#      and junk addresses incl. rows that collide once lowercased in contract,
#      currency, collections, user_wallets, asset_as_eth_account, orders
#      without item_index, a cancelled order with a Fulfilled sale, duplicate
#      hand-made trading_record_log rows; review 6: listings of the public
#      anvil test key with two equal fees to mixed-case recipients, X7);
#      then gives every seeded order the hash (and, for the test key, the
#      signature) its maker signed (scripts/upgrade-test/sign-legacy-orders.cjs:
#      ethers, the client's item order, independent of the server code);
#   4. runs ALL current migrations (db/migrations, or UPGRADE_TEST_MIGRATIONS
#      to try another directory, e.g. the baseline for a red run) -- must
#      succeed; every constraint must be validated afterwards;
#   5. compares the report (migration_quarantine) with
#      scripts/upgrade-test/expected-quarantine.txt and checks a few rows;
#   6. compiles the current server (tsc, into a temporary directory) and boots
#      the API against that database (NODE_ENV=development, port
#      UPGRADE_API_PORT 24999, RPC pointed at a closed local port: the boot,
#      the start-up order-shape sweep and the 30 s expiry cron need no chain);
#      asserts HTTP 200, the sweep's summary line, that the expiry job expires
#      the past-due legacy orders (also the quarantined ones: finding U8),
#      that afterwards nothing keeps rewriting seaport_order (no job loops:
#      pg_stat n_tup_upd over one more cron period), and no constraint error
#      in the server log; review 6 (X7): the start-up signed item order
#      repair recovered every legacy order's item order from its hash, and
#      every open order reconstructs to its stored hash (order-hashes.cjs);
#   7. leg "edited migrations" (review 5, V7): three migrations were edited
#      after they had been applied on this machine's dev / e2e databases
#      (202512180084, 202612080010, 202612080020; and 202612080043 in review
#      5). Their applied text is kept in scripts/upgrade-test/applied-before-edit/.
#      Two databases are cloned from one seeded baseline database (the seed
#      without the rows the old texts abort on, seed-two-path-fixup.sql):
#      "direct" runs the current migrations; "old" runs the history those
#      databases had -- the files up to 202612080030 with the old 0084/0010/0020,
#      then up to 202612080050 with the old 0042/0043, then the current set.
#      Both then get the server's signed item order repair (write half,
#      order-hashes.cjs repair) and must satisfy the hash invariant.
#      Asserts the same schema (pg_dump --schema-only) and the same rows in
#      every table (updated_at, repaired_at and the migration_quarantine log
#      excepted);
#   8. Down of the review-4/5 migrations: `goose down-to 202612080042` must
#      remove 202612080043's stale 'quarantined' report rows and unflag the
#      orders only it flagged (review 6, X21); `goose down-to 202612080041`
#      on the "direct" database must leave 202612080020's two order CHECKs
#      (NOT VALID), and `goose up` must bring the schema back unchanged and
#      record each quarantine once;
#   9. removes the containers, volumes and temporary files (UPGRADE_TEST_KEEP=1
#      keeps the database running for inspection).
#
# Prints `PASS ...` / `FAIL ...` per assertion and `upgrade-test: N passed, M failed`.
# Needs Docker, git, pnpm install (apps/server/node_modules). ~3-5 min
# (the first run installs goose).
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"

PROJECT="${UPGRADE_PROJECT:-lootex-upgrade}"
export UPGRADE_PG_PORT="${UPGRADE_PG_PORT:-25432}"
export UPGRADE_REDIS_PORT="${UPGRADE_REDIS_PORT:-26379}"
API_PORT="${UPGRADE_API_PORT:-24999}"
CURRENT_MIGRATIONS="${UPGRADE_TEST_MIGRATIONS:-$ROOT/db/migrations}"
# the code base users run before this change set (review 5, V6): pinned, never HEAD
BASELINE_COMMIT=7791f4c4c3d7
OLD_TEXTS="$ROOT/scripts/upgrade-test/applied-before-edit"
EXPIRY_TIMEOUT="${UPGRADE_TEST_EXPIRY_TIMEOUT:-150}"

for p in "$UPGRADE_PG_PORT" "$UPGRADE_REDIS_PORT" "$API_PORT"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
    echo "port $p is in use; set UPGRADE_PG_PORT / UPGRADE_REDIS_PORT / UPGRADE_API_PORT" >&2
    exit 2
  fi
done

WORK="$(mktemp -d "${TMPDIR:-/tmp}/lootex-upgrade.XXXXXX")"
SERVER_PID=""
PASSED=0; FAILED=0
pass() { echo "PASS $*"; PASSED=$((PASSED + 1)); }
fail() { echo "FAIL $*"; FAILED=$((FAILED + 1)); }

compose() { docker compose -p "$PROJECT" -f scripts/upgrade-test/compose.yml "$@"; }
psql_db() { local db="$1"; shift; compose exec -T postgres psql -U lootex -d "$db" -v ON_ERROR_STOP=1 -At "$@"; }
psql_q() { psql_db dex-mainnet "$@"; }
# node with the server's dependencies (and, with UPGRADE_DIST, its compiled code)
node_srv() {
  UPGRADE_DIST="$WORK/dist" NODE_PATH="$ROOT/apps/server/node_modules:$ROOT/node_modules" \
    node -r "$ROOT/scripts/upgrade-test/alias-register.cjs" "$@"
}
# the orders seeded with a placeholder hash on purpose (no item order matches)
KEEP_PLACEHOLDER=00000000-0000-4000-8000-000000000317
check_sql() { # description sql expected
  local got; got="$(psql_q -c "$2" 2>&1)"
  if [[ "$got" == "$3" ]]; then pass "$1"; else fail "$1: expected '$3', got '$got'"; fi
}

cleanup() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null; wait "$SERVER_PID" 2>/dev/null
  fi
  if [[ "${UPGRADE_TEST_KEEP:-0}" == 1 ]]; then
    echo "kept: compose project $PROJECT (Postgres 127.0.0.1:$UPGRADE_PG_PORT), work dir $WORK"
  else
    MIGRATIONS_DIR=/nonexistent compose down -v --remove-orphans >/dev/null 2>&1
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT

finish() {
  echo "upgrade-test: $PASSED passed, $FAILED failed"
  [[ $FAILED -eq 0 ]]
  exit $?
}

# ---------------------------------------------------------------- 1. database
echo "== starting Postgres + Redis (project $PROJECT)"
MIGRATIONS_DIR=/nonexistent compose down -v --remove-orphans >/dev/null 2>&1
MIGRATIONS_DIR=/nonexistent compose up -d --wait postgres redis || { fail "database did not start"; finish; }

# ------------------------------------------ 2. the baseline commit's migrations
if ! git cat-file -e "$BASELINE_COMMIT^{commit}" 2>/dev/null; then
  fail "baseline commit $BASELINE_COMMIT is not in this clone (fetch it)"; finish
fi
mkdir -p "$WORK/head-migrations"
git ls-tree --name-only "$BASELINE_COMMIT" db/migrations/ | while read -r f; do
  git show "$BASELINE_COMMIT:$f" > "$WORK/head-migrations/$(basename "$f")"
done
echo "== baseline $BASELINE_COMMIT migrations: $(ls "$WORK/head-migrations" | wc -l | tr -d ' ') files, up to $(ls "$WORK/head-migrations" | tail -1)"
if MIGRATIONS_DIR="$WORK/head-migrations" compose run --rm migrate > "$WORK/migrate-head.log" 2>&1; then
  pass "baseline ($BASELINE_COMMIT) migrations applied"
else
  cat "$WORK/migrate-head.log"; fail "baseline migrations"; finish
fi

# -------------------------------------------------------------- 3. legacy rows
# UPGRADE_TEST_SEED: another seed file (to show one finding at a time on a red run)
SEED_LEGACY="${UPGRADE_TEST_SEED:-scripts/upgrade-test/seed-legacy.sql}"
# UPGRADE_PROVE_BREAK=fixture (scripts/prove-gates.sh only, never CI): a
# corrupt copy of the legacy-row fixture goes through the same seed step,
# which must stop the test with the psql error
if [[ "${UPGRADE_PROVE_BREAK:-}" == fixture ]]; then
  cp "$SEED_LEGACY" "$WORK/seed-legacy.corrupt.sql"
  printf '\nINSERT INTO no_such_table_prove_gates VALUES (1);\n' >> "$WORK/seed-legacy.corrupt.sql"
  SEED_LEGACY="$WORK/seed-legacy.corrupt.sql"
fi
if psql_q -q < "$SEED_LEGACY" > "$WORK/seed.log" 2>&1; then
  pass "legacy rows seeded"
else
  sed 's/^/  /' "$WORK/seed.log"; fail "seed fixture $(basename "$SEED_LEGACY") failed (see the psql error above)"; finish
fi
# review 6, X7: the hashes the makers signed (see sign-legacy-orders.cjs)
if UPGRADE_DIST=/nonexistent node_srv scripts/upgrade-test/sign-legacy-orders.cjs dex-mainnet "$KEEP_PLACEHOLDER" > "$WORK/sign.log" 2>&1; then
  pass "legacy orders carry the hash their maker signed ($(grep -c '^signed' "$WORK/sign.log") signed, $(grep -c '^kept' "$WORK/sign.log") kept: $(grep '^kept' "$WORK/sign.log" | cut -c42-50 | tr -d ':' | tr '\n' ' '))"
else
  sed 's/^/  /' "$WORK/sign.log"; fail "signing the legacy orders"; finish
fi

# ------------------------------------------------- 4. the current migrations
echo "== current migrations: $CURRENT_MIGRATIONS"
if MIGRATIONS_DIR="$CURRENT_MIGRATIONS" compose run --rm migrate > "$WORK/migrate-current.log" 2>&1; then
  pass "current migrations applied on the legacy database"
  grep -E 'NOTICE' "$WORK/migrate-current.log" | sed 's/^/  /' | head -100
else
  sed 's/^/  /' "$WORK/migrate-current.log" | tail -30
  fail "current migrations ABORTED on the legacy database"
  finish
fi

last_file="$(ls "$CURRENT_MIGRATIONS" | grep -E '^[0-9]+_.*\.sql$' | sort | tail -1 | cut -d_ -f1)"
check_sql "every migration file applied (goose at $last_file)" \
  "SELECT max(version_id) FROM goose_db_version WHERE is_applied" "$last_file"

not_valid="$(psql_q -c "SELECT conrelid::regclass || '.' || conname FROM pg_constraint
  WHERE connamespace = 'public'::regnamespace AND NOT convalidated ORDER BY 1")"
if [[ -z "$not_valid" ]]; then pass "every constraint is validated"
else fail "constraints left NOT VALID: $(echo "$not_valid" | tr '\n' ' ')"; fi

# every column an entity maps exists after the migrations (a mapped column
# without its migration breaks every model read / write of that table)
find apps/server/src/model/entities -name '*.entity.ts' | sort | while read -r f; do
  t="$(grep -oE "tableName: '[a-z_0-9]+'" "$f" | head -1 | cut -d"'" -f2)"
  [[ -n "$t" ]] || continue
  grep -vE '^\s*//' "$f" | grep -oE "field: '[a-z_0-9]+'" | cut -d"'" -f2 | sed "s/^/$t|/"
done | sort -u > "$WORK/entity-columns.txt"
# pg_attribute, not information_schema: the trading boards are materialized views
psql_q -c "SELECT c.relname || '|' || a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
            WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'm', 'v')
              AND a.attnum > 0 AND NOT a.attisdropped" | sort -u > "$WORK/db-columns.txt"
missing="$(comm -23 "$WORK/entity-columns.txt" "$WORK/db-columns.txt")"
if [[ -z "$missing" ]]; then pass "every entity column ($(wc -l < "$WORK/entity-columns.txt" | tr -d ' ')) exists after the migrations"
else fail "entity columns without a migration: $(echo "$missing" | tr '\n' ' ')"; fi

# ---------------------------------------------------------------- 5. report
psql_q -c "SELECT migration || '|' || table_name || '|' || row_id || '|' || column_name || '|' || action
             FROM migration_quarantine" | sort > "$WORK/report.txt"
grep -vE '^(#|$)' scripts/upgrade-test/expected-quarantine.txt | sort > "$WORK/expected.txt"
if diff -u "$WORK/expected.txt" "$WORK/report.txt" > "$WORK/report.diff"; then
  pass "migration_quarantine lists exactly the expected $(wc -l < "$WORK/expected.txt" | tr -d ' ') changed rows"
else
  sed 's/^/  /' "$WORK/report.diff"; fail "migration_quarantine differs from expected-quarantine.txt (- expected, + reported)"
fi
# review 7 (own-C2): 202612080095 cleared the dangling best-order pointers
# with their stored figures, kept the one to a stored order, and the
# foreign keys are in place and valid
check_sql "best-order pointers: the dangling ones cleared with their figures, the valid one kept (0095)" \
  "SELECT coalesce(best_listing_order_id::text, 'null') || ' ' || coalesce(best_listing_per_price::text, 'null') || ' ' || best_listing_symbol || '|' || best_offer_order_id || ' ' || best_offer_per_price || ' ' || best_offer_symbol
     FROM asset_extra WHERE id = '00000000-0000-4000-8000-0000000009a1'" \
  "null null |00000000-0000-4000-8000-000000000301 0.02 WETH"
check_sql "best-order pointers: no pointer to a missing order, three valid foreign keys ON DELETE SET NULL (0095)" \
  "SELECT (SELECT count(*) FROM asset_extra ae WHERE (best_listing_order_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM seaport_order so WHERE so.id = ae.best_listing_order_id))
                                                  OR (best_offer_order_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM seaport_order so WHERE so.id = ae.best_offer_order_id)))
          + (SELECT count(*) FROM collections c WHERE best_collection_offer_order_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM seaport_order so WHERE so.id = c.best_collection_offer_order_id))
          || ' ' || (SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND confrelid = 'seaport_order'::regclass
                       AND confdeltype = 'n' AND convalidated
                       AND conname IN ('asset_extra_best_listing_order_fk', 'asset_extra_best_offer_order_fk', 'collections_best_collection_offer_order_fk'))" \
  "0 3"

# review 9 S3 (202612090010): one owner row per ERC-721 asset - the ghost of
# the seeded write race removed (reported above), the most recently updated
# row kept with an unknown read block; the unique index in place; rows of a
# contract with no recorded standard not flagged
check_sql "review 9 S3: the ERC-721 ghost owner row removed, the newer kept, one-owner index in place (202612090010)" \
  "SELECT (SELECT string_agg(right(id::text, 3) || ':' || left(owner_address, 6) || ':' || erc721 || ':' || coalesce(owner_read_block::text, 'null'), ' ')
             FROM asset_as_eth_account WHERE asset_id = '00000000-0000-4000-8000-0000000000fb')
          || ' ' || (SELECT count(*) FROM pg_indexes WHERE indexname = 'asset_as_eth_account_erc721_one_owner')
          || ' ' || (SELECT count(*) FROM asset_as_eth_account WHERE asset_id = '00000000-0000-4000-8000-0000000000f1' AND erc721)
          || ' ' || (SELECT count(*) FROM (SELECT asset_id FROM asset_as_eth_account WHERE erc721 GROUP BY 1 HAVING count(*) > 1) d)" \
  "fb3:0x2222:true:null 1 0 0"
# end review 9 S3

P=00000000-0000-4000-8000-
check_sql "fee 2.555 rounded half-down to 2.55" \
  "SELECT creator_fee::text || ' ' || is_creator_fee FROM collections WHERE id = '${P}0000000000e1'" "2.55 true"
check_sql "fee 50 disabled" \
  "SELECT creator_fee::text || ' ' || is_creator_fee FROM collections WHERE id = '${P}0000000000e2'" "0 false"
check_sql "zero-address recipient disables the fee" \
  "SELECT coalesce(creator_fee_address, 'NULL') || ' ' || is_creator_fee FROM collections WHERE id = '${P}0000000000e3'" "NULL false"
check_sql "salt 007 -> 7, counter -0 -> 0" \
  "SELECT convert_from(salt, 'UTF8') FROM seaport_order WHERE id = '${P}000000000301'
   UNION ALL SELECT counter FROM seaport_order WHERE id = '${P}000000000304'" "7
0"
check_sql "unfixable salt / counter rows quarantined and hidden, status untouched" \
  "SELECT string_agg(right(id::text, 2) || ':' || status || ':' || legacy_quarantined || ':' || shape_failing, ' ' ORDER BY id)
     FROM seaport_order WHERE id IN ('${P}000000000303', '${P}000000000305', '${P}000000000306', '${P}000000000307')" \
  "03:active:true:true 05:active:true:true 06:active:true:true 07:active:true:true"
check_sql "cancelled order with a Fulfilled sale of amount 1 is filled (202612070003)" \
  "SELECT status FROM seaport_order WHERE id = '${P}000000000309'" "filled"
# default (b), review 5: the earliest-created row keeps the address; the later
# one (which held the lowercase text) is flagged and takes the old spelling
check_sql "duplicate contract: earliest-created kept (lowercased), later one quarantined" \
  "SELECT string_agg(right(id::text, 2) || ':' || convert_from(address, 'UTF8') || ':' || legacy_quarantined, ' ' ORDER BY id)
     FROM contract WHERE id IN ('${P}0000000000c1', '${P}0000000000c2')" \
  "c1:0xfc8e7bda94874f6baa591dd70af0fda1fca201ab:false c2:0xFc8E7bDa94874F6BaA591dD70aF0Fda1fCa201AB:true"
check_sql "duplicate collection / wallet: earliest-created kept" \
  "SELECT string_agg(right(id::text, 2) || ':' || legacy_quarantined, ' ' ORDER BY id) FROM (
     SELECT id, legacy_quarantined FROM collections WHERE id IN ('${P}0000000000e4', '${P}0000000000e5')
     UNION ALL SELECT id, legacy_quarantined FROM user_wallets WHERE id IN ('${P}0000000000b1', '${P}0000000000b2')) x" \
  "b1:false b2:true e4:false e5:true"
check_sql "ETH wallet colliding with another chain family's row: quarantined, the other row untouched (V11)" \
  "SELECT string_agg(right(id::text, 2) || ':' || address || ':' || legacy_quarantined, ' ' ORDER BY id)
     FROM user_wallets WHERE id IN ('${P}0000000000b5', '${P}0000000000b6')" \
  "b5:0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:false b6:0xBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbb:true"
Z62="$(printf '0%.0s' $(seq 1 62))"
check_sql "short hex salts written as a full 32-byte word (V11)" \
  "SELECT string_agg(right(id::text, 2) || ':' || convert_from(salt, 'UTF8'), ' ' ORDER BY id)
     FROM seaport_order WHERE id IN ('${P}000000000313', '${P}000000000314')" \
  "13:0x${Z62}ff 14:0x${Z62}fe"
check_sql "old default owner 'eth' cleared without report rows (V11)" \
  "SELECT count(*) FROM collections WHERE owner_address = 'eth'
   UNION ALL SELECT count(*) FROM migration_quarantine WHERE old_value = 'eth'" "0
0"
check_sql "normalising an address does not bump updated_at (V11)" \
  "SELECT count(*) || ' of ' || count(*) FILTER (WHERE updated_at <> created_at) FROM seaport_order_asset
    WHERE id BETWEEN '${P}000000000401' AND '${P}000000000411'" "11 of 0"
check_sql "an order quarantined for a junk exchange_address is hidden (V10)" \
  "SELECT legacy_quarantined || ':' || shape_failing FROM seaport_order WHERE id = '${P}000000000315'" "true:true"
check_sql "Solana wallet untouched" \
  "SELECT address FROM user_wallets WHERE id = '${P}0000000000b4'" "So1anaBase58AddressKeepsItsCase"
check_sql "order item token stored lowercase" \
  "SELECT convert_from(token, 'UTF8') FROM seaport_order_asset WHERE id = '${P}000000000411'" \
  "0xfc8e7bda94874f6baa591dd70af0fda1fca201ab"
check_sql "hand-made trading_record_log duplicates reduced to one" \
  "SELECT count(*) FROM trading_record_log" "1"
check_sql "new collections default to not verified" \
  "SELECT column_default FROM information_schema.columns WHERE table_name = 'collections' AND column_name = 'verified_collection'" "false"
# the CHECKs refuse new non-canonical rows, and only a migration may set the flag.
# Review 6, X22: refused BY THE EXPECTED RULE -- the SQLSTATE and the
# constraint (or guard message) must be the ones named; any other error (a
# typo in the statement, a missing column, another constraint) fails.
refused() { # description sqlstate expected-text sql
  local out
  if out="$(psql_q -v VERBOSITY=verbose -c "$4" 2>&1)"; then fail "$1 was accepted"; return; fi
  if grep -qF "ERROR:  $2:" <<< "$out" && grep -qF -- "$3" <<< "$out"; then
    pass "$1 is refused ($2, $3)"
  else
    fail "$1: refused, but not with $2 / $3: $(head -2 <<< "$out" | tr '\n' ' ' | cut -c1-240)"
  fi
}
refused "a checksummed order item token" 23514 'violates check constraint "seaport_order_asset_token_canonical"' \
  "UPDATE seaport_order_asset SET token = convert_to('0xFc8E7bDa94874F6BaA591dD70aF0Fda1fCa201AB', 'UTF8') WHERE id = '${P}000000000401'"
refused "a creator fee of 10.5" 23514 'violates check constraint "collections_creator_fee_range"' \
  "UPDATE collections SET creator_fee = 10.5 WHERE id = '${P}0000000000e1'"
refused "setting legacy_quarantined from the application" 23514 'seaport_order.legacy_quarantined may only be set by a migration' \
  "UPDATE seaport_order SET legacy_quarantined = true WHERE id = '${P}000000000301'"
# X21: the operator report of rows still attached to a quarantined duplicate
check_sql "rows still attached to a quarantined duplicate are listed (legacy_quarantine_children, X21)" \
  "SELECT string_agg(parent_table || ':' || right(parent_id::text, 2) || ':' || child || ':' || child_rows, ' ' ORDER BY 1)
     FROM legacy_quarantine_children" "contract:c2:asset.contract_id:1"

# ------------------------------------------------------------- 6. the server
echo "== compiling the server (tsc -> $WORK/dist)"
# type errors are the types stage's business (tsc emits anyway); here only a
# missing output stops the test
(cd apps/server && node_modules/.bin/tsc -p tsconfig.build.json --outDir "$WORK/dist") > "$WORK/tsc.log" 2>&1
if [[ -f "$WORK/dist/main.js" ]]; then
  pass "server compiled ($(grep -c 'error TS' "$WORK/tsc.log") type error(s) left to the types stage)"
else
  tail -20 "$WORK/tsc.log"; fail "server does not compile"; finish
fi
cp -R apps/server/assets "$WORK/dist/assets"
mkdir -p "$WORK/run"

echo "== booting the API on 127.0.0.1:$API_PORT"
# generated out here so that the review 9 S2 block can sign sessions with it
UPGRADE_JWT_SECRET="$(openssl rand -hex 32)"
(
  cd "$WORK/run" || exit 1
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/apps/server/configs/.env.example"
  set +a
  export NODE_ENV=development PORT="$API_PORT" LISTEN_HOST=127.0.0.1
  export POSTGRES_HOST=127.0.0.1 POSTGRES_PORT="$UPGRADE_PG_PORT" POSTGRES_USERNAME=lootex
  export POSTGRES_PASSWORD=lootexpassword POSTGRES_DATABASE=dex-mainnet
  export REDIS_HOST=127.0.0.1 REDIS_PORT="$UPGRADE_REDIS_PORT" REDIS_PASSWORD=
  # no chain: a closed local port (the boot, the sweep and expiry need none)
  export CHAIN_RPC_URL_MAIN=http://127.0.0.1:9 CHAIN_RPC_URL_BACKUP=http://127.0.0.1:9
  export CHAIN_RPC_URL_EVENT_POLLER=http://127.0.0.1:9 PRICE_FEED_RPC_URL= FRONTEND_RPC_URL=http://127.0.0.1:9
  # dry-run marks failing orders shape_failing; the legacy set is mostly
  # failing on purpose, so the share limit must not abort the sweep here
  export APP_URL=http://localhost:3000 ORDER_SHAPE_SWEEP=dry-run ORDER_SHAPE_SWEEP_MAX_SHARE=1
  JWT_SECRET="$UPGRADE_JWT_SECRET"; AUTH_COOKIE_SECRET="$(openssl rand -hex 32)"
  export JWT_SECRET AUTH_COOKIE_SECRET
  export NODE_PATH="$ROOT/apps/server/node_modules:$ROOT/node_modules"
  export UPGRADE_DIST="$WORK/dist"
  exec node -r "$ROOT/scripts/upgrade-test/alias-register.cjs" "$WORK/dist/main.js"
) > "$WORK/server.log" 2>&1 &
SERVER_PID=$!

up=0
for _ in $(seq 1 90); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then break; fi
  if curl -sf -m 5 -o /dev/null "http://127.0.0.1:$API_PORT/api/v3/orders/platform-fee"; then up=1; break; fi
  sleep 2
done
if [[ $up -eq 1 ]]; then pass "API boots on the upgraded database and answers 200"
else tail -40 "$WORK/server.log" | sed 's/^/  /'; fail "API did not boot"; finish; fi

# the start-up sweep logs one summary line when it has looked at every open order
swept=0
for _ in $(seq 1 30); do
  # its summary line (wording varies by mode) is followed by the collection-offer check
  if grep -q 'order shape sweep' "$WORK/server.log" &&
     grep -q 'collection offer targets' "$WORK/server.log"; then swept=1; break; fi
  sleep 2
done
if [[ $swept -eq 1 ]]; then pass "start-up order-shape sweep finished: $(grep -oE 'order shape sweep.*' "$WORK/server.log" | head -1 | cut -c1-160)"
else fail "start-up order-shape sweep did not finish within 60 s"; fi
if grep -q 'order shape sweep ABORTED' "$WORK/server.log"; then fail "the sweep aborted"; fi
# review 8, Z5 (class rule A4): the start-up steps are jobs with persisted
# progress (table startup_job, migration 202612080130): every one done, each
# with its STARTUP_JOB marker line in the log
jobs_done=0; jobs="?"
for _ in $(seq 1 30); do
  jobs="$(psql_q -c "SELECT count(*) FILTER (WHERE state = 'done') || '/' || count(*) FROM startup_job")"
  if [[ "$jobs" == "7/7" ]]; then jobs_done=1; break; fi
  sleep 2
done
if [[ $jobs_done -eq 1 ]]; then
  pass "start-up jobs: 7 of 7 done in startup_job ($(psql_q -c "SELECT string_agg(name || ':' || attempts, ' ' ORDER BY name) FROM startup_job"))"
else psql_q -c "SELECT name, state, attempts, progress, last_error FROM startup_job ORDER BY name" | sed 's/^/  /'
  fail "start-up jobs not all done within 60 s ($jobs done)"; fi
marked="$(grep -oE 'STARTUP_JOB [a-z-]+ state=done' "$WORK/server.log" | sort -u | wc -l | tr -d ' ')"
if [[ "$marked" == 7 ]]; then pass "start-up jobs: a 'STARTUP_JOB <name> state=done' line for each of the 7 in the log"
else grep -E 'STARTUP_JOB' "$WORK/server.log" | cut -c1-200 | sed 's/^/  /' | tail -20; fail "start-up jobs: $marked of 7 jobs logged state=done"; fi
# review 8, Z9: every repaired order had its derived best-order pointers
# recomputed (refreshDerived), and no asset with an offerable repaired
# listing / offer is left without its best-order pointer
if node_srv scripts/upgrade-test/best-pointers.cjs dex-mainnet > "$WORK/pointers.log" 2>&1; then
  pass "best-order pointers after the repair: $(grep -E '^(unrefreshed|assets|missing) ' "$WORK/pointers.log" | tr '\n' ' ')(Z9)"
else sed 's/^/  /' "$WORK/pointers.log" | head -20; fail "best-order pointers after the repair (Z9)"; fi
# the sweep re-checks every open order: the quarantined ones stay hidden
check_sql "quarantined open orders still shape_failing after the sweep" \
  "SELECT count(*) FROM seaport_order WHERE legacy_quarantined AND status IN ('active', 'unfunded') AND NOT shape_failing" "0"
# review 5, V11: what the migrations normalised must pass the application's own
# shape check (a canonical form the DB accepts but the sweep refuses hides a
# valid order); only quarantined orders may be refused
check_sql "no open order the migrations kept (not quarantined) is refused by the start-up shape sweep" \
  "SELECT coalesce(string_agg(right(id::text, 2), ' ' ORDER BY id), '') FROM seaport_order
    WHERE NOT legacy_quarantined AND status IN ('active', 'unfunded') AND shape_failing" ""
# review 6, X7: the start-up signed item order repair (before the sweep):
# every legacy order's item order recovered from its hash, the ones no item
# order matches (placeholder hash, or a value no maker could sign) reported
check_sql "signed item order repair: every legacy order looked at once, outcome as expected (X7)" \
  "SELECT string_agg(right(order_id::text, 2) || ':' || outcome || CASE WHEN reordered THEN '+reordered' ELSE '' END, ' ' ORDER BY order_id)
     FROM order_signed_item_repair" \
  "01:matched 02:matched 03:unhashable 04:matched 05:unhashable 06:unhashable 07:unhashable 08:matched 09:matched 10:matched 11:matched 12:unhashable 13:matched 14:matched 15:matched 16:matched+reordered 17:no-match"
check_sql "the X7 listing's fees come back in the order the maker signed (0xBb.. before 0xaa..)" \
  "SELECT string_agg(item_index || ':' || left(lootex_bytea_text(recipient), 6), ' ' ORDER BY item_index)
     FROM seaport_order_asset WHERE seaport_order_id = '${P}000000000316' AND side = 1" \
  "0:0xf39f 1:0xbb00 2:0xaa00"
check_sql "unrecoverable open legacy orders left the open states (repair: invalidated; X7)" \
  "SELECT count(*) FROM seaport_order WHERE id IN ('${P}000000000306', '${P}000000000312', '${P}000000000317')
      AND status IN ('active', 'unfunded')" "0"
if node_srv scripts/upgrade-test/order-hashes.cjs dex-mainnet check > "$WORK/hashes.log" 2>&1 &&
   grep -q '^open [0-9]* failing 0$' "$WORK/hashes.log"; then
  pass "hash invariant: every open order reconstructs to its stored hash ($(tail -1 "$WORK/hashes.log"))"
else sed 's/^/  /' "$WORK/hashes.log" | cut -c1-240 | head -20; fail "hash invariant: open orders that do not reconstruct to their stored hash"; fi

# review 5, V10: save() of a row quarantined as a duplicate, through the
# compiled entities (their address hooks), must neither fail on the unique key
# nor rewrite the address nor clear the flag
if UPGRADE_DIST="$WORK/dist" NODE_PATH="$ROOT/apps/server/node_modules:$ROOT/node_modules" \
   node -r "$ROOT/scripts/upgrade-test/alias-register.cjs" scripts/upgrade-test/save-quarantined.cjs > "$WORK/save.log" 2>&1; then
  pass "save() of every quarantined duplicate row keeps its address and flag ($(grep -c '^ok' "$WORK/save.log") rows)"
else sed 's/^/  /' "$WORK/save.log" | cut -c1-300 | head -20; fail "save() of a quarantined duplicate row"; fi

# review 9 S2 ------------------------------------------------------------------
# A wallet row 202612080043 quarantined (b2 of legacy-b / a2: legacy-a's / a1's
# address in another spelling) confers no rights: a session naming it (one
# signed before the migration) is refused, and a2's session through its
# ordinary wallet (b7, seed block "review 9 S2") disables none of a1's orders.
s2_jwt() { # account-id username wallet-id -> HS256 session token (LootexJwtPayload claims)
  local b64='openssl base64 -A'; local now; now="$(date +%s)"
  local head; head="$(printf '%s' '{"alg":"HS256","typ":"JWT"}' | $b64 | tr '+/' '-_' | tr -d '=')"
  local body; body="$(printf '{"iss":"","sub":"%s","username":"%s","avatarUrl":null,"wallet_id":"%s","iat":%s,"exp":%s}' \
    "$1" "$2" "$3" "$now" "$((now + 600))" | $b64 | tr '+/' '-_' | tr -d '=')"
  local sig; sig="$(printf '%s' "$head.$body" | openssl dgst -sha256 -hmac "$UPGRADE_JWT_SECRET" -binary | $b64 | tr '+/' '-_' | tr -d '=')"
  printf '%s.%s.%s' "$head" "$body" "$sig"
}
s2_put_disable() { # token -> "<http status> <body>"
  curl -s -m 10 -o "$WORK/s2-body.txt" -w '%{http_code}' -X PUT \
    -H 'Origin: http://localhost:3000' -b "marketplace_auth=$1" \
    "http://127.0.0.1:$API_PORT/api/v3/orders/disable"
  printf ' %s' "$(head -c 200 "$WORK/s2-body.txt")"
}
S2_A1=00000000-0000-4000-8000-0000000000a1; S2_A2=00000000-0000-4000-8000-0000000000a2
S2_ADDR=0xabcdef0123456789abcdef0123456789abcdef01
check_sql "S2: b2 (a2) is the quarantined duplicate of a1's address, b7 (a2) an ordinary wallet" \
  "SELECT string_agg(right(id::text, 2) || ':' || legacy_quarantined, ' ' ORDER BY id) FROM user_wallets
    WHERE id IN ('00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000b7')" \
  "b1:false b2:true b7:false"
s2_open_before="$(psql_q -c "SELECT count(*) FROM seaport_order WHERE offerer = convert_to('$S2_ADDR', 'UTF8') AND status IN ('active', 'unfunded')")"
got="$(s2_put_disable "$(s2_jwt "$S2_A2" legacy-b 00000000-0000-4000-8000-0000000000b7)")"
if [[ "$got" == '200 []' ]]; then pass "S2: a2's session through its ordinary wallet b7 is accepted and disables nothing ($got; a1 had $s2_open_before open orders)"
else fail "S2: PUT orders/disable as a2 via b7: expected '200 []', got '${got:0:160}' (a1 had $s2_open_before open orders)"; fi
got="$(s2_put_disable "$(s2_jwt "$S2_A2" legacy-b 00000000-0000-4000-8000-0000000000b2)")"
if [[ "$got" == 401* ]]; then pass "S2: a session naming the quarantined wallet b2 is refused (401)"
else fail "S2: a session naming the quarantined wallet b2: expected 401, got '${got:0:160}'"; fi
check_sql "S2: no order of a1's address was disabled" \
  "SELECT count(*) FROM seaport_order WHERE offerer = convert_to('$S2_ADDR', 'UTF8') AND status = 'disabled'" "0"
if [[ "$s2_open_before" -gt 0 ]]; then pass "S2: the check had something to disable: a1's address had $s2_open_before open orders"
else fail "S2: a1's address had no open order: the disable check is vacuous"; fi
# end review 9 S2 --------------------------------------------------------------

# expiry: every past-due open legacy order leaves the open states -- the
# normal one (310) expired by the expiry job; the 3 quarantined ones expired,
# or invalidated first by the start-up step for quarantined orders whose
# counter / salt no Seaport order can carry (review 5, OrderStateService
# invalidateQuarantinedOrders)
due="'${P}000000000303','${P}000000000305','${P}000000000307','${P}000000000310'"
expired=0
for _ in $(seq 1 $((EXPIRY_TIMEOUT / 3))); do
  n="$(psql_q -c "SELECT count(*) FROM seaport_order WHERE id IN ($due) AND status NOT IN ('active', 'unfunded')
                    AND (id <> '${P}000000000310' OR status = 'expired')")"
  if [[ "$n" == 4 ]]; then expired=1; break; fi
  sleep 3
done
states="$(psql_q -c "SELECT string_agg(right(id::text, 2) || ':' || status, ' ' ORDER BY id) FROM seaport_order WHERE id IN ($due)")"
if [[ $expired -eq 1 ]]; then pass "the 4 past-due legacy orders (3 quarantined) left the open states: $states"
else fail "past-due legacy orders: only $n of 4 left the open states within ${EXPIRY_TIMEOUT}s ($states)"; fi

# no loop: one more cron period must not keep rewriting order rows
# (a snapshot of every row's state, version and updated_at: pg_stat counters
# of an idle pooled connection are flushed late, so they can not be used; a
# loop whose UPDATE fails and rolls back shows up in the log check below)
snapshot() {
  psql_q -c "SELECT md5(coalesce(string_agg(id::text || status || shape_failing || version || updated_at::text, ',' ORDER BY id), ''))
               FROM seaport_order"
}
before="$(snapshot)"
sleep 35
after="$(snapshot)"
if [[ "$before" == "$after" ]]; then pass "no job keeps rewriting seaport_order (no row changed during one more cron period of 35 s)"
else fail "seaport_order rows changed during 35 s after expiry: a job loops"
  psql_q -c "SELECT id, status, version, updated_at FROM seaport_order WHERE updated_at > now() - interval '40 seconds'" | sed 's/^/  /'; fi

if kill -0 "$SERVER_PID" 2>/dev/null; then pass "API still running"; else fail "API exited"; fi
bad="$(grep -ciE 'violates check constraint|check_violation|legacy_quarantined may only|invalid byte sequence' "$WORK/server.log")"
if [[ "$bad" == 0 ]]; then pass "no constraint / encoding error in the server log"
else grep -iE 'violates check constraint|check_violation|legacy_quarantined may only|invalid byte sequence' "$WORK/server.log" | head -5 | sed 's/^/  /'
  fail "$bad constraint / encoding error line(s) in the server log"; fi

# ------------------------------- 7. edited migrations: old texts vs direct (V7)
echo "== leg: edited migrations (the texts that ran on dev / e2e, then the current set) vs the direct path"
migrate_db() { # db dir log [goose args]
  UPGRADE_DB="$1" MIGRATIONS_DIR="$2" GOOSE_ARGS="${4:-up}" compose run --rm migrate > "$3" 2>&1 ||
    { sed 's/^/  /' "$3" | tail -20; return 1; }
}
schema_of() { # db -> normalised schema dump
  compose exec -T postgres pg_dump -U lootex -d "$1" --schema-only --no-owner --no-privileges |
    grep -vE '^(--|SET |SELECT pg_catalog\.set_config|\\restrict|\\unrestrict|$)'
}
rows_of() { # db -> every row of every table but goose's and the report, without updated_at
  local t
  for t in $(psql_db "$1" -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public'
              AND tablename NOT IN ('goose_db_version', 'migration_quarantine') ORDER BY 1"); do
    psql_db "$1" -c "SELECT '$t ' || (to_jsonb(t) - 'updated_at' - 'repaired_at')::text FROM \"$t\" t ORDER BY 1"
  done
}
twopath() {
  psql_db postgres -q -c 'DROP DATABASE IF EXISTS tp_old' -c 'DROP DATABASE IF EXISTS tp_direct' -c 'CREATE DATABASE tp_direct' ||
    { fail "leg: create database"; return 1; }
  migrate_db tp_direct "$WORK/head-migrations" "$WORK/tp-head.log" || { fail "leg: baseline migrations"; return 1; }
  if ! { psql_db tp_direct -q < "${UPGRADE_TEST_SEED:-scripts/upgrade-test/seed-legacy.sql}" &&
         psql_db tp_direct -q < scripts/upgrade-test/seed-two-path-fixup.sql &&
         UPGRADE_DIST=/nonexistent node_srv scripts/upgrade-test/sign-legacy-orders.cjs tp_direct "$KEEP_PLACEHOLDER"; } > "$WORK/tp-seed.log" 2>&1; then
    sed 's/^/  /' "$WORK/tp-seed.log"; fail "leg: seeding"; return 1
  fi
  psql_db postgres -q -c 'CREATE DATABASE tp_old TEMPLATE tp_direct' || { fail "leg: clone database"; return 1; }

  # the history of this machine's dev / e2e databases: the files up to
  # 202612080030 as they were before review 4 edited them, then the files up
  # to 202612080050 with 202612080043 as review 4 left it, then today's set
  local f v
  mkdir -p "$WORK/old-a" "$WORK/old-b"
  for f in "$CURRENT_MIGRATIONS"/*.sql; do
    v="$(basename "$f" | cut -d_ -f1)"
    [[ "$v" -le 202612080030 ]] && cp "$f" "$WORK/old-a/"
    [[ "$v" -le 202612080050 ]] && cp "$f" "$WORK/old-b/"
  done
  cp "$OLD_TEXTS"/2025121800*.sql "$OLD_TEXTS"/20261208001*.sql "$OLD_TEXTS"/20261208002*.sql "$WORK/old-a/"
  cp "$OLD_TEXTS"/20261208004*.sql "$WORK/old-b/"
  migrate_db tp_old "$WORK/old-a" "$WORK/tp-old-a.log" && pass "leg: old texts of 202512180084 / 202612080010 / 202612080020 applied" ||
    { fail "leg: old texts up to 202612080030"; return 1; }
  migrate_db tp_old "$WORK/old-b" "$WORK/tp-old-b.log" && pass "leg: review-4 texts of 202612080040-0050 applied" ||
    { fail "leg: review-4 texts up to 202612080050"; return 1; }
  migrate_db tp_old "$CURRENT_MIGRATIONS" "$WORK/tp-old-c.log" && pass "leg: current migrations applied on top of the old history" ||
    { fail "leg: current migrations on the old history"; return 1; }
  migrate_db tp_direct "$CURRENT_MIGRATIONS" "$WORK/tp-direct.log" || { fail "leg: current migrations (direct)"; return 1; }

  # review 6, X7: on BOTH paths the server's repair recovers the signed item
  # order from the hash, and every open order then reconstructs to its stored
  # hash -- except the ones no item order can match (no server here to
  # invalidate them: 303 salt >= 2^256, 307 NUL salt, 312 junk recipient,
  # 317 placeholder hash)
  local db expected_failing="03:unindexed 07:unindexed 12:unindexed 17:unindexed"
  for db in tp_direct tp_old; do
    if node_srv scripts/upgrade-test/order-hashes.cjs "$db" repair > "$WORK/hashes-$db.log" 2>&1; then
      local got_failing
      got_failing="$(grep '^failing ' "$WORK/hashes-$db.log" | awk '{print substr($2, length($2) - 1) ":" $3}' | sort | tr '\n' ' ' | sed 's/ $//')"
      if [[ "$got_failing" == "$expected_failing" ]]; then
        pass "leg ($db): hash invariant after the repair -- every other open order reconstructs to its stored hash ($(tail -1 "$WORK/hashes-$db.log"))"
      else sed 's/^/  /' "$WORK/hashes-$db.log" | cut -c1-240 | head -20
        fail "leg ($db): orders not reconstructing to their hash: expected '$expected_failing', got '$got_failing'"; fi
    else sed 's/^/  /' "$WORK/hashes-$db.log" | tail -20; fail "leg ($db): order-hashes.cjs repair"; fi
  done

  schema_of tp_direct > "$WORK/schema-direct.sql"; schema_of tp_old > "$WORK/schema-old.sql"
  if [[ -s "$WORK/schema-direct.sql" ]] && diff -u "$WORK/schema-direct.sql" "$WORK/schema-old.sql" > "$WORK/schema.diff"; then
    pass "leg: identical schema on both paths (pg_dump --schema-only, $(wc -l < "$WORK/schema-direct.sql" | tr -d ' ') lines)"
  else sed 's/^/  /' "$WORK/schema.diff" | head -60; fail "leg: the schemas differ (- direct, + old history)"; fi
  rows_of tp_direct > "$WORK/rows-direct.txt"; rows_of tp_old > "$WORK/rows-old.txt"
  if [[ -s "$WORK/rows-direct.txt" ]] && diff -u "$WORK/rows-direct.txt" "$WORK/rows-old.txt" > "$WORK/rows.diff"; then
    pass "leg: same rows in every table on both paths ($(wc -l < "$WORK/rows-direct.txt" | tr -d ' ') rows; updated_at, repaired_at and migration_quarantine excepted)"
  else sed 's/^/  /' "$WORK/rows.diff" | cut -c1-220 | head -60; fail "leg: the rows differ (- direct, + old history)"; fi

  # ------------------------------------------- 8. Down of the review-4/5 files
  # review 6, X21: 0043's Down removes the report rows of the quarantines it
  # undoes and unflags the orders only it flagged (312: junk recipient item,
  # 315: junk exchange_address); 0042's own (303 salt) stay
  local q43_before
  q43_before="$(psql_db tp_direct -c "SELECT count(*) FROM migration_quarantine WHERE migration = '202612080043' AND action = 'quarantined'")"
  migrate_db tp_direct "$CURRENT_MIGRATIONS" "$WORK/tp-down42.log" "down-to 202612080042" ||
    { fail "goose down-to 202612080042 failed"; return 1; }
  got="$(psql_db tp_direct -c "SELECT (SELECT count(*) FROM migration_quarantine WHERE action = 'quarantined'
             AND (migration = '202612080043' OR (migration = '202612080051' AND column_name <> 'shape_failing')))
           || ' ' || (SELECT string_agg(right(id::text, 2) || ':' || legacy_quarantined, ' ' ORDER BY id) FROM seaport_order
                       WHERE id IN ('${P}000000000303', '${P}000000000312', '${P}000000000315'))")"
  if [[ "$q43_before" -gt 0 && "$got" == "0 03:true 12:false 15:false" ]]; then
    pass "Down of 202612080043 removes its $q43_before stale quarantine report rows and unflags the orders only it flagged (X21)"
  else fail "Down of 202612080043: expected '0 03:true 12:false 15:false' (and report rows before), got '$got' (before: $q43_before)"; fi
  migrate_db tp_direct "$CURRENT_MIGRATIONS" "$WORK/tp-down.log" "down-to 202612080041" ||
    { fail "goose down-to 202612080041 failed"; return 1; }
  local got
  got="$(psql_db tp_direct -c "SELECT string_agg(conname || ':' || convalidated, ' ' ORDER BY conname) FROM pg_constraint
           WHERE conname IN ('seaport_order_counter_canonical', 'seaport_order_salt_uint256')")"
  if [[ "$got" == "seaport_order_counter_canonical:false seaport_order_salt_uint256:false" ]]; then
    pass "Down to 202612080041 leaves 202612080020's two order CHECKs (NOT VALID)"
  else fail "Down to 202612080041: expected 202612080020's two CHECKs NOT VALID, got '$got'"; fi
  migrate_db tp_direct "$CURRENT_MIGRATIONS" "$WORK/tp-reup.log" || { fail "goose up after the Down failed"; return 1; }
  schema_of tp_direct > "$WORK/schema-reup.sql"
  if diff -u "$WORK/schema-direct.sql" "$WORK/schema-reup.sql" > "$WORK/schema-reup.diff"; then
    pass "Down then up again: schema unchanged"
  else sed 's/^/  /' "$WORK/schema-reup.diff" | head -40; fail "Down then up again: the schema differs"; fi
  got="$(psql_db tp_direct -c "SELECT count(*) FROM (SELECT migration, table_name, row_id, column_name, action FROM migration_quarantine
           WHERE migration = '202612080043' AND action = 'quarantined' GROUP BY 1, 2, 3, 4, 5 HAVING count(*) > 1) d")"
  if [[ "$got" == 0 ]]; then pass "Down then up again: each 202612080043 quarantine recorded once (X21)"
  else fail "Down then up again: $got quarantine(s) recorded twice"; fi
}
if [[ "${UPGRADE_TEST_TWO_PATH:-1}" == 1 ]]; then twopath; fi

echo "== report (migration_quarantine)"
psql_q -c "SELECT migration, table_name, right(row_id, 12), column_name, action,
                  left(coalesce(old_value, 'NULL'), 48), left(coalesce(new_value, 'NULL'), 24)
             FROM migration_quarantine ORDER BY id" | sed 's/^/  /'
finish
