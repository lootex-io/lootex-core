# verify: PASSED

2026-12-07T14:59:46Z - 2026-12-07T15:11:58Z, commit `7791f4c4c3d7` + 347 uncommitted files.
Command: `scripts/verify.sh --browser --label fable-recheck-2`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-server | ok | 4 | files: 258 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 252 | [lint-client.log](lint-client.log) |
| types-server | ok | 2 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| unit-server | ok | 28 | passed: 279, total: 279 | [unit-server.log](unit-server.log) |
| unit-client | ok | 1 | passed: 113 | [unit-client.log](unit-client.log) |
| tlc | ok | 17 | held: 144, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| e2e-stack-up | ok | 49 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 4 | passed: 14, total: 14 | [db-tests.log](db-tests.log) |
| e2e | ok | 572 | passed: 81 | [e2e.log](e2e.log) |
| browser | ok | 31 | passed: 3 | [browser.log](browser.log) |

Total: 710 s.
All stages ran.
