# verify: PASSED

2026-12-07T23:27:11Z - 2026-12-07T23:57:11Z, commit `7791f4c4c3d7` + 613 uncommitted files.
Command: `scripts/verify.sh --browser --label review-fixes-5`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-server | ok | 7 | files: 424 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 312 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 1 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 1 |  | [ci-workflow.log](ci-workflow.log) |
| prove-rules | ok | 182 | rules: 45 | [prove-rules.log](prove-rules.log) |
| unit-server | ok | 41 | passed: 1274, total: 1274 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 401 | [unit-client.log](unit-client.log) |
| tlc | ok | 26 | held: 226, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 53 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 30 | passed: 134, total: 134 | [db-tests.log](db-tests.log) |
| e2e | ok | 1027 | passed: 316 | [e2e.log](e2e.log) |
| browser | ok | 191 | passed: 10 | [browser.log](browser.log) |
| upgrade-test | ok | 114 | passed: 44, failed: 0, reportedRows: 67 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 97 | passed: 62, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 1777 s.
All stages ran.
