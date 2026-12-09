# WC notes - GAP 1(c): legacy data on a live chain (e2e 28), V1 e2e

Files: e2e/tests/28-legacy-live-chain.test.ts (new), e2e/helpers/legacy-seed.ts (new). harness.ts not edited.

## How the legacy state is produced (choice)
One transaction (helpers/legacy-seed.ts `seedLegacy`): drop only the CHECKs the legacy values violate AND that
0041/0042/0043 drop and re-create themselves; write the rows in their HEAD-era form; run the `-- +goose Up`
section of 202612080040..0044 read from db/migrations at run time (tracks edits to them); VALIDATE again every
CHECK that was validated before (0043 now adds its CHECKs NOT VALID - review 5 V11 edit - and leaves validation
to a later migration); commit; then assert every CHECK that existed before exists (validated) again.
Re-running the Up SQL on a migrated DB only touches non-canonical rows = the seeded ones.
Real orders: listed through the SDK first (so they are real, signed, buyable), then "legacified" in the seed
transaction (offerer EIP-55, recipients upper-case, item_index NULL, counter "-0", salt "000<decimal>" or
0x00+64 digits, history from_address upper-case). Synthetic orders: copies of a real one with counter 5
(ahead of chain 0), counter "1.5", salt 0x1+64 f (>= 2^256), one past its end; created_at 30 days ago.
Also: maker's ownership cache row in a second spelling (removed by 0043), two user_wallets rows of the maker
address in two spellings (earliest-created = canonical one kept, other quarantined), the ERC721_BURNABLE
collection with creator_fee 2.555 / EIP-55 recipient / owner 'eth' (0041 rounds to 2.55, 0043 lowercases /
clears). Fresh random maker wallet + fresh burnable token ids per run; synthetic rows, wallets, quarantine
records (id > max before the seed) deleted and collection fee/owner restored in afterAll.

## Legs
sale of A (with counter-ahead copy on A) -> filled, history sale row, owner=buyer, one ownership row, creator
got exactly 2.55 %, counter-ahead copy invalidated; cancel of C -> cancelled; V11 (F) buy; transfer of B ->
owner, counter-ahead + 2 quarantined copies invalidated; expiry of E -> expired, quarantined past row
expired|invalidated; incrementCounter -> "-0" row D cancelled; no dead letter for any event tx; both pollers
(poller_progress, poller_progress_project NFT_Transfer_*) past every event block within 120 s and past the head
at the end.

## V1 red
- red/GAP1c-red.txt = red/V1-e2e-red.txt. Run on pre-change code started 21:33:35 UTC; NFT poller log shows the
  V1 stall exactly (event block 31772593 retried as transient, "RPC node answered counter 0, the order was
  signed with 1.5", 21:34:14-21:35:29). Stack A was rebuilt by another worker (WG) at 21:35:42 mid-run, which
  loaded WA's V1 code, so a clean all-red run on old code was no longer possible. Said so in the red file.

## Found on first runs besides V1
1. My helper's first version ran on stack A while 0043 had just been edited to add its CHECKs NOT VALID: the
   seed committed and left 18 address CHECKs NOT VALID on stack A. Repaired at once (VALIDATE of all, 0
   failures); the helper now re-validates. (Consequence for others: a DB that ran the edited 0043 has NOT VALID
   CHECKs until the validating migration runs - expected per 0043's comment.)
2. V11 CONFIRMED LIVE: a legacy listing whose salt was stored as 0x00 + 64 hex digits (upgrade-test row 2 form)
   is "normalised" by 0042 to 0x + the digits with EVERY leading zero dropped; SDK salts have many leading zeros
   (0x000..0 + 16 digits), so the stored salt becomes e.g. 0x22a10f65ac8fed6a, which the purchase modal's shape
   check refuses ("salt is not an unsigned integer") -> the listing is shown by the API but cannot be bought.
   Leg "V11" in test 28 is red until 0042 pads instead (request in WC-handoff.md).
3. The 0043 edit no longer records the 'eth' owner_address clearing in migration_quarantine (NOTICE only);
   test asserts owner_address IS NULL instead.
4. WA's dbtest (since scoped) resolved our counter-ahead order's revalidation dead letter with a mocked chain
   (WA incident note) - shared-DB interference, not a product finding.

## Green (after WA "V1 CODE READY",  on stack A at ~21:42 UTC)
- 5 runs in a row: $R5/red/GAP1c-x5.txt. Every run: 8 passed, 1 failed = the V11 leg only (stored salt
  "0x<16 digits>" instead of the SDK's 0x + 64 digits; see "Found" 2 and WC-handoff H1). All V1 legs green:
  both pollers past the sale in 5.7-11.0 s, sale/cancel/transfer/counter/expiry applied, counter-ahead copies
  and quarantined copies invalidated, no dead letter for any event tx, pollers past the head at the end.
- So the file is RED until V11's salt normalisation in 0042 is fixed; it is not a test error (the leg asserts
  that 0042 keeps the salt the maker signed, same number, in the form the client accepts).
- Run 1 of the x5 overlapped by ~3 min with an aborted earlier run (my pkill missed the vitest worker); both
  passed the same legs. That overlap left the ERC721_BURNABLE collection's creator fee at 2.55 (one run saved
  the other's value); restored by hand to its prior state (is_creator_fee false, 0.5, recipient NULL).
  After the runs: 0 migration_quarantine rows, 0 quarantined orders, 0 NOT VALID CHECKs on stack A.
- Test-side fixes during hardening: activity-row assertion follows scenarios 01/13 (sale row with tx, list row
  Fulfilled); fee expectation integer-rounded (2.55*100 float); expiry leg before incrementCounter (else the
  counter cancels the expiring listing); synthetic rows created_at 30 days ago (WA's settle rule:
  COUNTER_SETTLE_SECONDS = 120 after created_at - legacy rows are old).

## Type check
No e2e tsconfig exists; ad-hoc tsc (strict, alias @ -> apps/client/src) over test 28 + legacy-seed.ts: 0 errors
in my files; 1 pre-existing error in e2e/helpers/harness.ts:952 ('per_price' sort key) - not mine.
vitest compiles and runs both files (above).

## Existing tests edited: none. Dependencies / migrations / env vars added: none.
## Product-owner questions (new): none (the earliest-created rule for collisions is now what 0043 does; my seed
makes the earliest row also the canonical one, so the test does not depend on which rule wins).

STATUS: DONE
