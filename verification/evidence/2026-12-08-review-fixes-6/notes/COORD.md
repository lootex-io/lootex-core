# Coordinator log (review-fixes-6)

Workers: WA (X2 X16 X17 X18 X23-nft, pinned reads, TLA+, run-tlc), WB (X1 X10 X14, secret canary), WC (X7 X21 X22-upgrade, hash invariant), WD (X3 X4 X5 X6 X20, client path builder, defaults 61/62), WE (X13 X22 X24, prod env table, prove-gates), WF (X9 X11 X12 X19), WG (X8 X15 X23, defaults 58/60).
Stacks: A (WA+WC), B (WD+WF+WG). Normal stack `conch` stopped at start to free memory (to be recreated at the end).

## Own changes
- decisions.md: section "Review 6 defaults" 54–62; header status line; 45 marked superseded by 56.

## Handoffs applied
- WA H1 (migration counter_read_block) forwarded to WC (SendMessage).
- WC added db/migrations/202612080089_order_counter_read_block.sql for WA H1.
- WE H1 (UPGRADE_PROVE_BREAK in upgrade-test.sh) forwarded to WC. WE H2 noted (env table gates compose/.env.example). WE H3/H4/H5 docs: pending, applied at the end with the other docs.
- WB H1: applied to scripts/audit-contract-standards.ts (self-test + redacted error); backfill_smart.ts forwarded to WA. WB H2 forwarded to WE. WB H3/H4/H5 docs pending.
- WG H1/H2 → WA (applied by WA, then renamed helpers: told WA). H3 → WF. H4 net-price → WC. H7/H8 → WD.
- WG H4 (asset-extra-dao, seaport-order-history-dao, account.service), H5 (trait.service: 10 casts → decimalOfTextSql via module constants), H6 (contract.module registers CreatorFeeRecipientStartupCheck): APPLIED by coordinator; eslint clean on those files. Red for H5: asked WG for a trait dbtest.
- WA H1b (chain_read_block in 0089) → WC.
- WD H1 APPLIED: gap2-linear-time.spec.ts (existing test edited: 5000-char value now allowed, 12 KB refused — X20). WD H2 APPLIED: public-endpoints.md bounds row.
- WF H1 (.eslintrc R8 → provider-fetch.ts) → WA. WF H2 APPLIED: public-endpoints.spec.ts REFRESH_DELETES += enqueueUnique/job.remove; handler-writes.spec.ts expects remove+add (existing tests edited, X11). WF H3 APPLIED: .env.example MORAILS_URL fixed, NFTSCAN_URL, REDIS_MAXMEMORY comment; `PRODCHECK_ONLY=config scripts/prod-profile-check.sh` 4/0. WF H4 NOT applied: prod redis inherits docker-compose.yml's command and REDIS_MAXMEMORY default (256mb), already in WE's table. H5 (separate cache instance) deferred; H6 info.
- WC H1 (invariant), H2 (e2e 28 assertion flip), H5 (R7 in WA files) → WA. WE DONE (prod-profile full run pending a compiling tree — coordinator to run).
- WF H2b APPLIED: src/api/v3/explore/proxy/explore-queue.spec.ts fake queue getJob (existing test edited, X11). WC/WF DONE.
- Docs applied so far: README EN+ZH for WB H3, WC H3, WE H3 (+ X19 redis note); quick-start comment on AUTH_LOCAL_COOKIE.
- Docs: README provider paragraph (WF) EN+ZH; decisions.md 'Review 6 engineering choices' (WB H4, WC H4, WE H5 summary, WF).
- WE H4 APPLIED: e2e/README E2E_FORK_URL.
- WA H2 APPLIED: core/dao/offerable-order.ts includes NOT revalidationParkedSql (X18); offerable specs 4/4. WD H3 (pagination DTOs) → WG.
- WG H9 APPLIED (README EN+ZH operator notes + API changes; decisions 58/60 implementation notes). WG H10 APPLIED: trait.service.spec.ts expected SQL built from decimalOfTextSql (existing test edited, X8) 7/7.
- WD H4 APPLIED (README EN+ZH client bullet + query size; decisions X4/61 note).
- WD H5 (pagination.ts edit) accepted. WD H6: test-support/db.ts deleteOrders now nulls asset_extra/collections best-order pointers to deleted rows (cause not pinned to one test).
- WA H3/H4 APPLIED (README EN+ZH pinned reads + side re-derivations; decisions engineering notes). WA H5 info for prove-gates (WE already covers TLC breaks).
- Interim scripts/prod-profile-check.sh (tree compiling, WA not yet done): 68 passed, 0 failed.
- Final verify attempt 1: all stages ok up to db-tests (177/177); e2e FAILED 3/324: e2e 13 (SDK now refuses a query in the path — test put ?ids= in path), e2e 23 'paging missing' (decision 61 makes it 200), e2e 23 B1 (e2e 11's node:http raw frontend GET). Evidence red/verify-attempt-1/. Fixed in the tests (existing tests edited).
