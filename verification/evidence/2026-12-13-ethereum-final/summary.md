# verify: PASSED

2026-12-13T04:07:44Z - 2026-12-13T04:52:48Z, commit `e295841728c2` + 56 uncommitted files.
Command: `scripts/verify.sh --browser --label ethereum-final`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 0 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 9 | files: 524 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 328 | [lint-client.log](lint-client.log) |
| types-server | ok | 4 |  | [types-server.log](types-server.log) |
| types-client | ok | 1 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 2 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 187 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 83 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 76 | passed: 1670, total: 1670 | [unit-server.log](unit-server.log) |
| unit-client | ok | 4 | passed: 790 | [unit-client.log](unit-client.log) |
| tlc | ok | 83 | held: 364, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 54 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 52 | passed: 240, total: 240 | [db-tests.log](db-tests.log) |
| e2e | ok | 1509 | passed: 366 | [e2e.log](e2e.log) |
| browser | ok | 168 | passed: 13 | [browser.log](browser.log) |
| fault | ok | 186 | passed: 6 | [fault.log](fault.log) |
| upgrade-test | ok | 134 | passed: 65, failed: 0, reportedRows: 80 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 127 | passed: 78, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 2680 s.
All stages ran.
