# WC handoff (requests for files WC does not own)

## H1 (V11, salt part; owner of db/migrations/202612080042 / whoever fixes V11) - test 28 leg "V11" is red until done
File: db/migrations/202612080042_order_uint_quarantine.sql, function pg_temp.canonical_salt.
Now: a hex salt with more than 64 digits whose value fits loses EVERY leading zero
(`'0x' || ltrim(digits, '0')`). SDK salts are 0x + 64 digits with many leading zeros (0x000...0 + 16 digits), so
0x00 + such a salt (upgrade-test row 2's form) becomes e.g. `0x57f371932dafeb67`, which the client shape check
(apps/client/src/sdk/order/order-shape.ts: BYTES32 or decimal uint) refuses: "salt is not an unsigned integer".
Seen live in e2e 28 (red output in $R5/red/GAP1c-x5.txt): the listing is offered by the API but the purchase
modal refuses it.
Change: produce the 32-byte word, same number: `'0x' || lpad(coalesce(nullif(ltrim(digits,'0'),''),'0'), 64, '0')`
for the > 64 digit case (and consider the same lpad for 1..63-digit hex salts, which the client refuses too).
A DB that already ran 0042 needs a converging migration (like 0051) for rows recorded as
`202612080042 salt normalised` whose new value has < 64 hex digits. Also update expected-quarantine.txt /
upgrade-test.sh if new_value is checked there.

## H2 (e2e/README.md scenario table; coordinator)
Add a row:
| `28-legacy-live-chain` | legacy rows (upgrade-test spellings, brought to their post-upgrade state by running the Up SQL of migrations 0040-0044 over them, helpers/legacy-seed.ts) on the live fork: sale, cancel, transfer, expiry, incrementCounter touching them; both pollers keep advancing, every event applied; counter-ahead and quarantined orders invalidated, wallet collision kept apart (V1, GAP 1c) |

## H3 (change.md text)
e2e 28 fails without WA's V1 fix: on pre-change code the NFT poller stalls at the transfer block, retrying
"revalidate <order>: the RPC node answered counter 0, the order was signed with 1.5" as transient forever
($R5/red/GAP1c-red.txt).
