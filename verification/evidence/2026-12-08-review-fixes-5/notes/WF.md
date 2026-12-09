# WF -- V6, V7, V8, V10 (entity half), V11, V17, V18; defaults (a) (b)

All red/green files: $R5/red/V6-V7-V10-V11-green.txt (= V7/V10/V11-green.txt), V7-red.txt, V8-red.txt (red+green), V10-red.txt, V11-red.txt, V17-red.txt (red+green), V18-red.txt, V18-green.txt.
Final `scripts/upgrade-test.sh`: **44 passed, 0 failed**. The report lists exactly the 67 expected rows (was 55). The lootex-upgrade project was removed afterwards (no containers or volumes left).

## V6 -- real (yes, by reading: `git ls-tree HEAD`). Red: not reproducible as a failure today, because HEAD == 7791f4c (nothing is committed yet). The defect only shows after a commit.
Fix: `scripts/upgrade-test.sh` has `BASELINE_COMMIT=7791f4c4c3d7`, reads the baseline with `git show $BASELINE_COMMIT:...` and fails clearly if that commit is not in the clone. CI checks out with `fetch-depth: 0` so the commit is there. Check name: "baseline (7791f4c4c3d7) migrations applied".

## V7 -- real. Recovered: **yes**.
- Source: `scratchpad/baseline4/`, a copy of the tree taken at the start of round 4 (02:53 CST). Its 202512180084 / 0010 / 0020 are the pre-edit texts. 0084 is byte-identical to the round-3 copy `scratchpad/baseline/`. 0010 and 0020 match W4's description of what the edits removed.
- Limitation: these are the texts at the start of round 4. Any version of 0010/0020 that ran between 00:52 and 00:58 CST of round 3 (before their last mtime) is not recoverable. Goose stores only versions, not text.
- Kept as fixtures in `scripts/upgrade-test/applied-before-edit/`, together with the review-4 texts of 0042/0043 (0043 is edited this round; 0042's Up is unchanged).
- Affected databases (as checked through goose_db_version.tstamp):
  - The e2e DBs `lootex-e2e`, `-b` and `-c` were created this round (2026-12-07 21:22-21:24 UTC). They ran the edited 0084/0010/0020 but the **review-4 0043**. They converge on the next migrate (0051/0052).
  - Earlier e2e DBs were destroyed.
  - The dev DB (`conch_pg_data`, conch stack stopped) was **not inspected**. I was told not to touch the conch stack.
  - Operator check: query in WF-handoff H1.
- Second leg in upgrade-test:
  - Seed one database, then clone it with `CREATE DATABASE ... TEMPLATE`. The seed for this leg drops only the rows the old texts abort on (`seed-two-path-fixup.sql`).
  - "old" path: files up to 0030 with the old 0084/0010/0020 → files up to 0050 with the old 0042/0043 → current set.
  - "direct" path: current set.
  - Asserts identical `pg_dump --schema-only` (1114 lines) and identical rows in every table (95 rows; updated_at and the migration_quarantine log excluded).
- Also new: a Down→Up round trip (`goose down-to 202612080041`, then up).
- Red (V7-red.txt): with 0051's convergence step disabled, the leg FAILS. contract / collections / user_wallets differ: the earlier 0043 kept the canonical-spelled row.

## V8 -- real (red: V8-red.txt).
- The old workflow has tag-pinned actions, no full verify, and an `E2E_DISABLED` / RPC-skip path.
- The old TLC gate passes on an empty summary (shown with a fake run-tlc).
- Fix in `.github/workflows/verify.yml`:
  - job `quick` runs `verify.sh --quick`;
  - job `verify` runs `scripts/verify.sh --label ci`, i.e. every stage including TLC through verify.sh's `tlc_gate`, prove-rules, e2e, upgrade-test and prod-profile;
  - every action is pinned by commit SHA (resolved with `git ls-remote`; the tag is in a comment);
  - the separate tlc job and the E2E_DISABLED skip are gone.
- Fix in `scripts/verify.sh`:
  - new stage `fork-rpc` before the e2e stack: an unreachable RPC FAILS verify;
  - new stage `prove-rules` (full mode; `--no-prove-rules`); its report is `prove-rules.md` in the evidence folder;
  - `tlc_gate` fails on a missing or empty summary.
- Guard: new stage `ci-workflow` (quick too). It fails on any unpinned action, a missing full `verify.sh --label ci`, `--no-*`, `continue-on-error` or `E2E_DISABLED` in the workflow.
- NOT run: a full `scripts/verify.sh`. `prove-rules` was not run by me: it writes probe files into the shared tree while other workers build.

## V10 (entity half) -- real, reproduced (V10-red.txt).
- Red: `save-quarantined.cjs` runs inside upgrade-test with the compiled entities. It does save(), a second save() and save({validate:false}) on every quarantined duplicate row. All 5 failed with SequelizeUniqueConstraintError ("Validation error", i.e. HTTP 500).
- A single plain save() did NOT fail: Sequelize fixes the field list before beforeValidate runs. The 500 comes from the second save of the same instance, from `validate:false`, and from the entities' own @BeforeSave lowercasing.
- Fix in `model/entities/canonical-address.ts`:
  - hooks canonicalise only the attributes being written (new record, or `changed(attr)`);
  - `legacyQuarantined` guard: beforeValidate / beforeSave / bulkUpdate / upsert throw if the app sets or clears it; bulkCreate's `updateOnDuplicate` has the flag removed.
- `legacyQuarantined` is mapped (field `legacy_quarantined`, no default) on contract, currency, collection, wallet, seaport-order, seaport-order-asset and seaport-order-history entities.
- The unconditional `toLowerCase` in the @BeforeSave/@BeforeCreate hooks of contract, collection and asset-as-eth-account is removed.
- DB side, 0051: trigger `seaport_order_quarantined_hidden` forces shape_failing while legacy_quarantined is set. WA also guards this in markShapeFailing.
- Tests added in canonical-address.spec.ts (27 total): loaded rows are not re-canonicalised (9 models; red with the skip removed: 9 fail, V10-red.txt); the flag is never written (7 models).
- Guard: "no entity assigns an address attribute in its own hooks" (scans the entity sources). On its first run it found contract, collection and asset-as-eth-account, all fixed.

## V11 -- real, all parts (red: V11-red.txt; the old migrations run inside upgrade-test).
- 0043 aborts on `user_wallets_address_key` when an ETH row collides with a SOL row (seed b5/b6). Fixed in 0043's dedupe: rows outside the condition that hold the canonical text rank first; ETH losers are flagged.
- 0042 / old API leave hex salts of 1-63 digits, which the shape check refuses. Red: the sweep hid orders 13 and 14. New migration 0051 step 1 pads them to 0x + 64 digits (same number). This also covers coordinator/WC H1; confirmed to the coordinator by message.
- 0042's Down dropped the constraints. It now re-creates 0020's two CHECKs NOT VALID (Down only; Up unchanged). Tested by the Down→Up leg.
- 0043 bumped updated_at on every normalised row: no longer (red "11 of 11", green "11 of 0").
- 0043 reported every default 'eth' owner: now NULL without report rows, plus one NOTICE.
- 0043's 18 CHECKs were validated inside its one long transaction. They are now added NOT VALID, and new 0052 (`-- +goose NO TRANSACTION`) validates each one separately.
- Locking and downtime of 0043 are documented in the file header and in README text (handoff H1). Not measured at production size.
- Guard: upgrade-test check "no open order the migrations kept (not quarantined) is refused by the start-up shape sweep". It ties the DB's normal forms to the app's shape rule.

## V17 -- real (V17-red.txt). With the project down, all 5 old expressions PASS; the new ones FAIL.
Fix in `scripts/prod-profile-check.sh`:
- the JWT/AUTH *_FILE check runs as `compose exec ... test -z`;
- the redis cmdline, frontend env and bundle-secret checks require a successful exec and real output;
- non-root requires a numeric uid;
- `run_bounded` puts a perl alarm on every refusal boot (`PRODCHECK_REFUSE_TIMEOUT`, default 180 s; 60 s for redis), names the run container and removes it even after a timeout.

## V18 -- real (V18-red.txt / V18-green.txt).
- `docker-compose.prod.yml` overrides `deps` with `pnpm install --prod=false --frozen-lockfile`.
- `API_PUBLIC_URL` and the frontend's `NEXT_PUBLIC_LOOTEX_API_BASE_URL` now use `${PUBLIC_API_BASE_URL:?...}`.
- Two new prod-profile checks run on `compose config`, before booting.
- `backfill_smart.ts` counts every critical error and every skipped batch / range / index read, and exits 1 with a summary.
- New `src/scripts/backfill_smart.spec.ts` (3 tests; red with the exit decision disabled: 2 fail).

## Orchestrator defaults (NOT yet confirmed by product owner)
- (a) **Not reset.** Collections "verified" by the old default can NOT be told apart from deliberately verified ones. HEAD's contract.service writes verified_collection only when the provider's value differs from the stored one, so a provider-confirmed `true` leaves no trace. There is no audit column, and created_at/updated_at say nothing. Operator query is in handoff H1.
- (b) The code did NOT do this before. 0043 kept "the row already in canonical form, else the oldest".
  - Now: the earliest-created row is kept (lowercased). The others are flagged and never merged. A flagged row that held the canonical text gets the kept row's old spelling.
  - 0051 converges DBs that ran the review-4 0043.
  - Tests: upgrade-test checks "duplicate contract / collection / wallet: earliest-created kept". The cache table asset_as_eth_account still keeps the most recently updated row and deletes the rest (a cache, not "hide").

## Existing tests / fixtures edited
- `scripts/upgrade-test.sh`: the contract-duplicate check now expects the earliest-created row kept (default (b)). The expiry check now accepts "invalidated" for the 3 quarantined past-due orders, because WA's start-up invalidation moves them before expiry (it was failing for that reason).
- `seed-legacy.sql`: rows b5, b6, orders 13-15 added.
- `expected-quarantine.txt`: 55 → 67 rows.
- `canonical-address.spec.ts`: new tests appended; existing ones unchanged.

## Migrations / config added
- 202612080051_legacy_quarantine_review5.sql, 202612080052_address_checks_validate.sql.
- 0043 edited (applied-before-edit fixture + two-path leg); 0042 Down edited.
- scripts/upgrade-test/compose.yml: `UPGRADE_DB` and `GOOSE_ARGS` parameters.
- Env vars: `UPGRADE_TEST_TWO_PATH` (default 1), `PRODCHECK_REFUSE_TIMEOUT`.
- Production now REQUIRES `PUBLIC_API_BASE_URL`.

## Checks run after the last edit
- `scripts/upgrade-test.sh`: 44 passed, 0 failed.
- `pnpm --filter @lootex-core/server test` (full unit suite): 115 suites, 1274 tests passed.
- Server `check-types`: no errors. Server `lint`: no errors.
- `scripts/prod-profile-check.sh` (run once, at the end): **62 passed, 0 failed**. The deps install ran with --frozen-lockfile, so the lockfile is in step. Output: red/V17-V18-prod-profile-green.txt. The lootex-prodcheck project was removed (no containers or volumes left).
- NOT run: full `verify.sh`, `prove-rules.sh`, e2e / db-test (no stack assigned to me), client checks (no client files touched).

## Product-owner questions (new)
1. (a) above: reset, keep, or re-query the provider for the `verified_collection = true` rows?

STATUS: DONE
