# verify: PASSED

2026-12-07T13:13:27Z - 2026-12-07T13:26:24Z, commit `7791f4c4c3d7` + 315 uncommitted files.
Command: `scripts/verify.sh --browser`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-server | ok | 3 | files: 233 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 248 | [lint-client.log](lint-client.log) |
| types-server | ok | 2 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| unit-server | ok | 15 | passed: 59, total: 59 | [unit-server.log](unit-server.log) |
| unit-client | ok | 1 | passed: 95 | [unit-client.log](unit-client.log) |
| tlc | ok | 14 | held: 123, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| e2e-stack-up | ok | 68 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 4 | passed: 9, total: 9 | [db-tests.log](db-tests.log) |
| e2e | ok | 603 | passed: 54 | [e2e.log](e2e.log) |
| browser | ok | 39 | passed: 3 | [browser.log](browser.log) |

Total: 751 s.
All stages ran.
