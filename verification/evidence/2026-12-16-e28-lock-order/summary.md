# verify: PASSED

2026-12-15T17:44:52Z - 2026-12-15T18:29:04Z, commit `ff459aa5f87f` + 7 uncommitted files.
Command: `scripts/verify.sh --browser --label e28-lock-order`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 1 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 9 | files: 530 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 334 | [lint-client.log](lint-client.log) |
| types-server | ok | 4 |  | [types-server.log](types-server.log) |
| types-client | ok | 1 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 2 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 191 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 82 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 88 | passed: 1685, total: 1685 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 792 | [unit-client.log](unit-client.log) |
| tlc | ok | 85 | held: 364, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 2 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 55 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 53 | passed: 243, total: 243 | [db-tests.log](db-tests.log) |
| e2e | ok | 1492 | passed: 366 | [e2e.log](e2e.log) |
| browser | ok | 176 | passed: 13 | [browser.log](browser.log) |
| fault | ok | 156 | passed: 6 | [fault.log](fault.log) |
| upgrade-test | ok | 115 | passed: 65, failed: 0, reportedRows: 80 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 114 | passed: 78, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 2629 s.
All stages ran.
