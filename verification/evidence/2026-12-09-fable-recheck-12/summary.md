# verify: PASSED

2026-12-08T19:14:04Z - 2026-12-08T19:56:07Z, commit `7791f4c4c3d7` + 713 uncommitted files.
Command: `scripts/verify.sh --browser --label fable-recheck-12`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 1 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 522 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 327 | [lint-client.log](lint-client.log) |
| types-server | ok | 4 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 188 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 79 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 72 | passed: 1661, total: 1661 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 782 | [unit-client.log](unit-client.log) |
| tlc | ok | 81 | held: 360, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 2 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 49 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 51 | passed: 239, total: 239 | [db-tests.log](db-tests.log) |
| e2e | ok | 1407 | passed: 366 | [e2e.log](e2e.log) |
| browser | ok | 159 | passed: 12 | [browser.log](browser.log) |
| fault | ok | 167 | passed: 6 | [fault.log](fault.log) |
| upgrade-test | ok | 114 | passed: 65, failed: 0, reportedRows: 80 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 112 | passed: 78, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 2500 s.
All stages ran.
