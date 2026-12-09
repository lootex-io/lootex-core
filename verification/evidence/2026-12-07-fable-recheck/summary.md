# verify: PASSED

2026-12-07T13:29:25Z - 2026-12-07T13:42:21Z, commit `7791f4c4c3d7` + 315 uncommitted files.
Command: `scripts/verify.sh --browser --label fable-recheck`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-server | ok | 3 | files: 233 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 248 | [lint-client.log](lint-client.log) |
| types-server | ok | 2 |  | [types-server.log](types-server.log) |
| types-client | ok | 1 |  | [types-client.log](types-client.log) |
| unit-server | ok | 16 | passed: 59, total: 59 | [unit-server.log](unit-server.log) |
| unit-client | ok | 1 | passed: 95 | [unit-client.log](unit-client.log) |
| tlc | ok | 14 | held: 123, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| e2e-stack-up | ok | 48 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 4 | passed: 9, total: 9 | [db-tests.log](db-tests.log) |
| e2e | ok | 622 | passed: 54 | [e2e.log](e2e.log) |
| browser | ok | 38 | passed: 3 | [browser.log](browser.log) |

Total: 750 s.
All stages ran.
