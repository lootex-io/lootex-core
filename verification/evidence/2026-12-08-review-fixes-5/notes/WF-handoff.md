# WF handoff -- requests for files WF does not own

## H1 README.md (+ README.CHINESE.md), "Upgrade notes" (V11, V7, defaults (a) (b)) -- coordinator
Add to the upgrade / operator section:

> **Upgrading an existing database (migrations 202612080040-0052).**
> Run the migrations with the API and pollers stopped (the compose `migrate`
> service runs before them). 202612080043 (address canonical form) is ONE
> transaction: its ALTER TABLEs hold ACCESS EXCLUSIVE locks on `contract`,
> `currency`, `collections`, `user_wallets`, `asset_as_eth_account`,
> `collection_trading_data`, `seaport_order`, `seaport_order_asset` and
> `seaport_order_history` until it commits (reads of those tables wait), and it
> rewrites every row whose address is not lowercase -- with data written by the
> pre-change code that is every order item and activity row. Expected downtime
> grows with the number of those rows (one UPDATE pass per address column; not
> measured on a production-sized database -- time it on a copy first). Its 18
> CHECKs are added NOT VALID; 202612080052 then validates each in its own short
> transaction (SHARE UPDATE EXCLUSIVE: reads and writes continue). If 0052 is
> interrupted, `goose up` retries it.
>
> **Duplicates after lowercasing** (orchestrator default, NOT yet confirmed by
> the product owner): when two rows of `contract`, `currency`, `collections` or
> `user_wallets` are the same address once lowercased, the **earliest-created**
> row keeps the address (lowercased); the others are flagged
> `legacy_quarantined` and never merged (a flagged row that held the lowercase
> text gets the kept row's old spelling of the same address). An ETH wallet
> whose lowercase address is already another chain family's wallet text is
> flagged (the other row is never changed). The application never writes
> `legacy_quarantined` and never re-canonicalises such a row on save.
> `SELECT * FROM migration_quarantine ORDER BY id;` lists every changed row.
> The old default `owner_address = 'eth'` is set to NULL without a report row
> (one NOTICE with the count).
>
> **Collections verified only by the old default** (orchestrator default (a)):
> they can NOT be told apart from collections the metadata provider confirmed
> (the old code wrote `verified_collection` only when the provider's value
> differed from the stored one, so a confirmed `true` left no trace; there is
> no audit column). They are therefore NOT reset. Operator decision; to review:
> ```sql
> SELECT id, slug, chain_id, contract_address, created_at, updated_at
>   FROM collections WHERE verified_collection ORDER BY created_at;
> -- after deciding, per collection:
> -- UPDATE collections SET verified_collection = false WHERE id IN (...);
> ```
>
> **Databases that ran an earlier text of an edited migration.** 202512180084,
> 202612080010, 202612080020 (edited in review 4) and 202612080043 (edited in
> review 5) were changed after they had run on this machine's dev and e2e
> databases; their earlier texts are in `scripts/upgrade-test/applied-before-edit/`.
> `scripts/upgrade-test.sh` (leg "edited migrations") shows that such a database
> reaches the same schema and the same rows after the current migrations
> (202612080051 converges the duplicate groups). To see which text a database
> ran: `SELECT version_id, tstamp FROM goose_db_version WHERE version_id IN
> (202512180084, 202612080010, 202612080020, 202612080043) ORDER BY 1;` --
> 0084/0010/0020 applied before 2026-12-07 19:00 UTC and 0043 applied before
> 2026-12-07 21:36 UTC ran the earlier text. No production database ran any of them.

## H2 verification/decisions.md -- coordinator
Under "Review 5 defaults":
- (a) verified_collection from the old default: not distinguishable from provider-confirmed (reason above); NOT reset; operator query in README. Open for the product owner: reset all, keep all, or re-query the provider.
- (b) duplicates after lowercasing: earliest-created kept, others flagged legacy_quarantined, never merged -- implemented in 202612080043 (edited) + 202612080051 (converges DBs that ran the review-4 text, which kept the canonical-spelled row); tests: upgrade-test checks "duplicate contract: earliest-created kept", "duplicate collection / wallet: earliest-created kept", "ETH wallet colliding with another chain family's row".

## H3 AGENTS.md / verification/evidence/README.md (coordinator, optional)
verify.sh gained stages `ci-workflow` (quick too), `prove-rules` (full; `--no-prove-rules`), `fork-rpc` (before e2e; an unreachable fork RPC FAILS verify). CI's `verify` job now runs `scripts/verify.sh --label ci` (all stages); there is no E2E_DISABLED switch any more. If AGENTS.md / evidence README list the stages, add these.

## H4 WC (e2e 28, WC-handoff H1 salt) -- info
Done by 202612080051 step 1: every non-quarantined `seaport_order` salt written as 0x + 1..63 hex digits (whatever produced it: 202612080042's leading-zero drop or the old API) is rewritten as 0x + 64 digits (same number), reported `202612080051 salt normalised`. A stack picks it up at its next `migrate` (e2e `up`); 0042 itself was not edited (the upgrade path always runs 0051 right after it).
