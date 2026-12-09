# verify: PASSED

2026-12-08T12:07:02Z - 2026-12-08T12:48:59Z, commit `7791f4c4c3d7` + 711 uncommitted files.
Command: `scripts/verify.sh --browser --label review-fixes-9`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 1 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 519 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 327 | [lint-client.log](lint-client.log) |
| types-server | ok | 4 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 189 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 88 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 74 | passed: 1661, total: 1661 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 782 | [unit-client.log](unit-client.log) |
| tlc | ok | 40 | held: 340, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 56 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 46 | passed: 229, total: 229 | [db-tests.log](db-tests.log) |
| e2e | ok | 1376 | passed: 362 | [e2e.log](e2e.log) |
| browser | ok | 189 | passed: 12 | [browser.log](browser.log) |
| fault | ok | 183 | passed: 6 | [fault.log](fault.log) |
| upgrade-test | ok | 125 | passed: 65, failed: 0, reportedRows: 80 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 109 | passed: 78, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 2495 s.
All stages ran.
