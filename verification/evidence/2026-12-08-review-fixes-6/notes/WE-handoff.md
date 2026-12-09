# WE handoff requests (review-fixes-6: X13, X22 prod-profile + prove-gates, X24)

## H1 (for WC, scripts/upgrade-test.sh) -- a break switch for prove-gates
`scripts/prove-gates.sh` row `upgrade-fixture` runs

    UPGRADE_PROVE_BREAK=fixture scripts/upgrade-test.sh

and expects a NON-ZERO exit and a line matching `fixture|corrupt|syntax error`.
Until upgrade-test.sh contains the string `UPGRADE_PROVE_BREAK`, that row FAILS
on purpose ("scripts/upgrade-test.sh has no UPGRADE_PROVE_BREAK switch"), so
prove-gates (and so full verify) is red until this lands.

Please add, near where the seed fixtures are loaded (before the server is compiled, so the
break costs seconds, not minutes):

```bash
# UPGRADE_PROVE_BREAK=fixture (scripts/prove-gates.sh only): load a corrupt copy of
# the legacy-row fixture; the seed step must stop the test with the psql error
if [[ "${UPGRADE_PROVE_BREAK:-}" == fixture ]]; then
  cp scripts/upgrade-test/seed-legacy.sql "$WORK/seed-legacy.corrupt.sql"
  printf '\nINSERT INTO no_such_table_prove_gates VALUES (1);\n' >> "$WORK/seed-legacy.corrupt.sql"
  SEED_LEGACY="$WORK/seed-legacy.corrupt.sql"   # <- whatever variable the seed step reads
fi
```
The important part: the corrupt file goes through the SAME seed code path (psql with
ON_ERROR_STOP=1 and the script's own failure handling), not a shortcut `exit 1`;
the failure message should name the fixture (e.g. "seed fixture seed-legacy.sql
failed: ..."). If you prefer another corruption (truncate the file, flip a column), fine --
keep the message regex above or tell me the new one and I change prove-gates.
Also forbid it in CI: verify.sh's ci-workflow check already refuses `_PROVE_BREAK`
anywhere in .github/workflows/verify.yml.

## H2 (coordinator / all workers) -- the production env table now gates compose and .env.example
`scripts/prod-profile/expected-env.tsv` lists the effective environment of EVERY
service of the production profile. Adding or changing an environment variable in
docker-compose.yml, docker-compose.prod.yml or apps/server/configs/.env.example makes
`prod-config` (new verify stage, in --quick too, ~10 s, no containers) FAIL until the
table says what production gets. Check with:

    PRODCHECK_ONLY=config scripts/prod-profile-check.sh

(It already caught WF's new `REDIS_MAXMEMORY` on redis; I listed it as `=256mb`.)

## H3 README.md / README.CHINESE.md (coordinator-owned) -- proposed text

EN (production section, after the list of required secrets):

> **No development default in production.** `apps/server/configs/.env.example` holds
> development defaults and the production profile loads it too, so
> `docker-compose.prod.yml` overrides what has no production meaning
> (`AUTH_LOCAL_COOKIE=false`, `APP_URL` from the now required `PUBLIC_APP_URL`), and
> with `NODE_ENV=production` every server process refuses to start on
> `AUTH_LOCAL_COOKIE=true`, a plain-http (non-loopback) `APP_URL` / `API_PUBLIC_URL` /
> `CORS_ORIGINS` entry, `THROTTLER_TRUST_PROXY=true`, or a mistyped
> `ORDER_SHAPE_SWEEP` / `ORDER_SHAPE_SWEEP_MAX_SHARE`. Frontend and API on sibling
> subdomains (`app.example.com` + `api.example.com`) must set `AUTH_COOKIE_SAMESITE`
> (`lax` when `example.com` is your domain). `scripts/prod-profile-check.sh` compares
> the effective environment of every service with
> `scripts/prod-profile/expected-env.tsv` and reads the session cookie's flags from a
> real sign-in.
>
> **Gates that cannot pass vacuously.** `scripts/verify.sh` (full) runs
> `scripts/prove-gates.sh`, which breaks every gate on purpose (a missing TLC config, an
> empty test file, zero tests collected, an e2e stack that cannot start, a corrupt
> upgrade fixture, a production container that exits, an unreadable lint config, no
> fork RPC) and requires each to go red; report `prove-gates.md` in the evidence
> folder. Every stage with a count (tests, properties, checks, files) must count more
> than 0.
>
> **Fork RPC fallbacks.** `E2E_FORK_URL` is a comma-separated list tried in order
> (default `https://rpc.soneium.org,https://soneium.drpc.org`); an endpoint counts
> only when it answers for the configured `CHAIN_ID`. When none answers, verify fails
> at `fork-rpc`.

中文：

> **正式環境不沿用任何開發預設。** `apps/server/configs/.env.example` 裡是開發預設，正式環境的
> compose 也會載入它，所以 `docker-compose.prod.yml` 會覆寫在正式環境沒有意義的值
> （`AUTH_LOCAL_COOKIE=false`，`APP_URL` 取自現在必填的 `PUBLIC_APP_URL`）；而且在
> `NODE_ENV=production` 下，只要遇到 `AUTH_LOCAL_COOKIE=true`、非 loopback 的 http
> `APP_URL` / `API_PUBLIC_URL` / `CORS_ORIGINS` 項目、`THROTTLER_TRUST_PROXY=true`，或
> 拼錯的 `ORDER_SHAPE_SWEEP` / `ORDER_SHAPE_SWEEP_MAX_SHARE`，每個伺服器程序都拒絕啟動。
> 前端與 API 在兄弟子網域（`app.example.com` + `api.example.com`）時必須設定
> `AUTH_COOKIE_SAMESITE`（`example.com` 是你自己的網域就用 `lax`）。
> `scripts/prod-profile-check.sh` 會把每個服務的實際環境變數與
> `scripts/prod-profile/expected-env.tsv` 逐一比對，並從一次真的登入讀出 session cookie 的屬性。
>
> **閘門不能空轉通過。** 完整的 `scripts/verify.sh` 會跑 `scripts/prove-gates.sh`：故意弄壞每一道
> 閘門（少一個 TLC 設定檔、空的測試檔、收集到 0 個測試、e2e 堆疊起不來、升級測試的 fixture 損毀、
> 正式環境容器退出、lint 設定檔讀不到、沒有可用的 fork RPC），每一道都必須變紅；報告是證據資料夾裡的
> `prove-gates.md`。凡是有計數的階段（測試、性質、檢查、檔案）計數都必須大於 0。
>
> **Fork RPC 備援。** `E2E_FORK_URL` 是依序嘗試的逗號分隔清單（預設
> `https://rpc.soneium.org,https://soneium.drpc.org`），只有對設定的 `CHAIN_ID` 有回應的端點才算數；
> 全部都沒有回應時，verify 在 `fork-rpc` 階段失敗。

## H4 e2e/README.md (not mine) -- replace the `E2E_FORK_URL` sentence (line ~75)

> `E2E_FORK_URL` selects the RPC endpoint(s) to fork from: a comma-separated list
> tried in order (default `https://rpc.soneium.org,https://soneium.drpc.org`,
> `scripts/fork-rpc.sh`). The first one that answers `eth_chainId` with the configured
> `CHAIN_ID` and `eth_blockNumber` is used; when none does, `e2e/run.sh up` fails
> (it never runs against nothing). `E2E_PROVE_BREAK=stack` is for
> `scripts/prove-gates.sh` only: the stack's first `compose up` then asks for an image
> that does not exist.

## H5 verification/decisions.md -- review 6, X13 decision table (coordinator)

Proposed section "Review 6, X13: development settings in the production profile"
(the product default "sibling-subdomain deployments must set AUTH_COOKIE_SAMESITE
explicitly" is applied, not new):

| setting (dev value) | production | how |
|---|---|---|
| NODE_ENV (development) | production | prod compose overrides (Swagger off, JSON logs) |
| AUTH_LOCAL_COOKIE (true) | false | prod compose sets "false" (not overridable); server refuses anything but empty/"false" in production |
| APP_URL (http://localhost:3000) | PUBLIC_APP_URL, required | prod compose `${PUBLIC_APP_URL:?}` (also NEXT_PUBLIC_APP_URL of frontend + build); server refuses plain http on a non-loopback host |
| API_PUBLIC_URL (empty) | PUBLIC_API_BASE_URL, required | prod compose (review 5); server refuses empty (review 4) and plain http non-loopback (X13) |
| AUTH_COOKIE_SAMESITE (empty) | empty = derive | sibling hosts refuse to boot without it (review 5 V12; product default); now always enforced since AUTH_LOCAL_COOKIE is false |
| AUTH_COOKIE_DOMAIN (empty) | empty (host-only) | inherited, asserted empty; cookie checked host-only by a real sign-in |
| CORS_ORIGINS (empty = APP_URL) | inherited | entries must be origins (app-origin.ts); production refuses plain-http non-loopback entries |
| THROTTLER_TRUST_PROXY (empty) | 1 (API) | prod compose `${THROTTLER_TRUST_PROXY:-1}`; server refuses `true` in production |
| ORIGIN_GUARD_ALLOW_SAME_SITE (empty) | empty | inherited, asserted |
| ORDER_SHAPE_SWEEP (dry-run) | dry-run | product decision 2026-12-08; production refuses values other than dry-run / enforce |
| ORDER_SHAPE_SWEEP_MAX_SHARE (0.05) | 0.05 | production refuses a non-number or one outside 0-1 |
| READ_ONLY_GUARD (unset) | off (default for production) | unchanged; any other value already stops the API |
| Swagger (/api/doc) | off | follows NODE_ENV; asserted 404 |
| JWT/AUTH/SSR *_FILE (dev-secrets files) | empty | prod compose (review 3); asserted |
| POSTGRES/REDIS passwords (lootexpassword / empty) | required secrets | prod compose `:?` + prod-check |
| Postgres / Redis host ports | none | `ports: !reset []` |
| frontend `next dev`, NODE_ENV development | `next start`, production | prod compose |
| deps `pnpm install` | --frozen-lockfile | review 5 |
| LISTEN_HOST / PUBLISHED_BIND_ADDRESS | 0.0.0.0 / 127.0.0.1 | unchanged (published on loopback, TLS proxy in front) |
| SERVICE_FEE_* / ADMIN_WALLET (empty / 0) | operator's | asserted empty/0 in the check; production refuses unusable values (review 4) |
| REDIS_MAXMEMORY (256mb, WF) | 256mb, operator sizes it | asserted |
| test switches (ASSET_EXTRA_DAO, KEYWORD_SEARCH_IMPL, BEST_COLLECTION_OFFER_IMPL, UPDATE_ROUTE_MATRIX, TEST_*) | never set | read only by *.dbtest.ts / specs; the env table fails if one appears |
| dev-secrets service + dev_secrets volume | still created, unused | accepted: the *_FILE variables are empty, so the generated files are never read; removing the service from the prod profile is a cleanup for later |
| chain / poller tuning (CHAIN_*, EVENT_POLLER_*, THROTTLER_TTL/LIMIT, JWT_ALGORITHM/EXPIRES_IN, PRICE_FEED_RPC_URL, ...) | .env.example value | deployment settings, same in every mode (`example` rule in the table) |
