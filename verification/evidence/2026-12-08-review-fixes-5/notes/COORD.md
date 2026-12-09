# Coordinator log

## Own changes
- e2e/run.sh, harness.ts, hostile.ts, e2e 23: compose project overridable via E2E_PROJECT (parallel stacks); .gitignore e2e/.fork-block-*. Existing test edited: e2e/tests/23-error-disclosure.test.ts container names derive from E2E_PROJECT (same default).
- decisions.md: section "Review 5 defaults" 44-53; header status line.

## Handoffs applied
- WG H1: auth.decorator.spec.ts sibling-subdomain test replaced (Lax -> None unless override), title rename. 9/9 pass.
- pending at end: WG H2 (README), H3 (decisions).
- WG H6 (decision 49, PUT collections): collection-dao.ts forbiddenFeeRecipients now uses currencyContractAddresses (all currency contracts of the chain); controller unchanged (message kept). New dbtest core/dao/collection-fee-deny.dbtest.ts: red (wrapped-only query) red/D49-collection-deny-red.txt, green.
- WG H7 forwarded to WE (SendMessage).
- pending at end: WG H2/H5 README, H3 decisions; H4 optional (skip). WG PO questions: sibling-subdomain explicit setting; already-stored denied creator-fee recipients keep being charged?
- WD item 1: lib/use-items-query.ts no default limit; PaginatedParams.limit required (client types clean).
- WD item 3 (own finding own-C1): collection-dao.updateCollectionTotalByAssets with [] -> SQL syntax error "in ()" in background after POST orders (found by e2e 27 on stack B). Guard: return on empty list. (red = e2e 27 POST orders on stack B per WD notes; green pending rerun)
- WD item 5: docs pending (e2e/README, decisions 52 text).
- WB H1 applied: all-exception.filter.spec.ts URL test runs the logged text through redactText (redact once at sink), renamed. Existing test edited.
- WB H3 applied: core/exception/redact.ts publicMessage uses mapUrls (linear); looksUpstream treats > 4096 chars as upstream (bounds quadratic SQL pattern). core/exception+core/log+gap2: 259/259.
- WB H2 forwarded to WA (poller-retry.ts redactUrls).
- WB H5: body limit 1 MB -> 256 KB (README config note).
- WA H2 applied: PollerName union + 'order-revalidate'; cast removed in order-state.service.ts.
- WA H4 applied: offerable definition also requires legacy_quarantined = false (defence in depth). offerable/poller-dead-letter/order-state unit: 37/37; server types clean.
- WA H1/H5: decisions + README text pending (renumber to 44/45 + isolation).
- WC H1 forwarded to WF (0042 salt lpad). WC H2/H3 docs pending.
- WE item 1 confirmed: sdk/asset/batch-transfer.ts (+test) edit accepted (no other owner). Item 2 (topbar aria-labels) not done (optional). Items 3,4 docs pending. Stack C torn down.
