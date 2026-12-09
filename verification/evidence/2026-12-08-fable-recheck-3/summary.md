# verify: PASSED

2026-12-07T16:26:14Z - 2026-12-07T16:40:44Z, commit `7791f4c4c3d7` + 414 uncommitted files.
Command: `scripts/verify.sh --browser --label fable-recheck-3`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-server | ok | 3 | files: 286 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 269 | [lint-client.log](lint-client.log) |
| types-server | ok | 2 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| unit-server | ok | 22 | passed: 423, total: 423 | [unit-server.log](unit-server.log) |
| unit-client | ok | 1 | passed: 200 | [unit-client.log](unit-client.log) |
| tlc | ok | 18 | held: 147, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| e2e-stack-up | ok | 48 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 9 | passed: 35, total: 35 | [db-tests.log](db-tests.log) |
| e2e | ok | 627 | passed: 87 | [e2e.log](e2e.log) |
| browser | ok | 34 | passed: 4 | [browser.log](browser.log) |
| prod-profile | ok | 80 | passed: 43, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 847 s.
All stages ran.
