# verify: PASSED

2026-12-13T07:12:16Z - 2026-12-13T07:58:26Z, commit `e295841728c2` + 78 uncommitted files.
Command: `scripts/verify.sh --browser --label ui-refresh`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 0 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 10 | files: 529 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 330 | [lint-client.log](lint-client.log) |
| types-server | ok | 4 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 215 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 102 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 87 | passed: 1676, total: 1676 | [unit-server.log](unit-server.log) |
| unit-client | ok | 4 | passed: 790 | [unit-client.log](unit-client.log) |
| tlc | ok | 97 | held: 364, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 58 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 53 | passed: 241, total: 241 | [db-tests.log](db-tests.log) |
| e2e | ok | 1469 | passed: 366 | [e2e.log](e2e.log) |
| browser | ok | 194 | passed: 13 | [browser.log](browser.log) |
| fault | ok | 182 | passed: 6 | [fault.log](fault.log) |
| upgrade-test | ok | 132 | passed: 65, failed: 0, reportedRows: 80 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 135 | passed: 78, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 2747 s.
All stages ran.
