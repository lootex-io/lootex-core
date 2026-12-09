# verify: PASSED

2026-12-07T20:31:35Z - 2026-12-07T20:51:40Z, commit `7791f4c4c3d7` + 571 uncommitted files.
Command: `scripts/verify.sh --browser --label review-fixes-4`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-server | ok | 7 | files: 405 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 300 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 1 |  | [types-client.log](types-client.log) |
| unit-server | ok | 36 | passed: 986, total: 986 | [unit-server.log](unit-server.log) |
| unit-client | ok | 2 | passed: 321 | [unit-client.log](unit-client.log) |
| tlc | ok | 21 | held: 186, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| e2e-stack-up | ok | 49 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 27 | passed: 123, total: 123 | [db-tests.log](db-tests.log) |
| e2e | ok | 789 | passed: 175 | [e2e.log](e2e.log) |
| browser | ok | 79 | passed: 5 | [browser.log](browser.log) |
| upgrade-test | ok | 76 | passed: 29, failed: 0, reportedRows: 55 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 92 | passed: 60, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 1182 s.
All stages ran.
