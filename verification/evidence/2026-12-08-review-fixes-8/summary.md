# verify: PASSED

2026-12-08T08:59:40Z - 2026-12-08T09:39:29Z, commit `7791f4c4c3d7` + 704 uncommitted files.
Command: `scripts/verify.sh --browser --label review-fixes-8`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 0 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 513 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 326 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 183 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 90 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 75 | passed: 1651, total: 1651 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 773 | [unit-client.log](unit-client.log) |
| tlc | ok | 36 | held: 323, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 2 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 54 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 47 | passed: 212, total: 212 | [db-tests.log](db-tests.log) |
| e2e | ok | 1272 | passed: 360 | [e2e.log](e2e.log) |
| browser | ok | 193 | passed: 12 | [browser.log](browser.log) |
| fault | ok | 167 | passed: 6 | [fault.log](fault.log) |
| upgrade-test | ok | 124 | passed: 59, failed: 0, reportedRows: 79 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 106 | passed: 78, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 2366 s.
All stages ran.
