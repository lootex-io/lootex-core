# verify: PASSED

2026-12-08T05:23:01Z - 2026-12-08T05:57:23Z, commit `7791f4c4c3d7` + 674 uncommitted files.
Command: `scripts/verify.sh --browser --label review-fixes-7`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 0 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 478 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 322 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 1 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 2 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 240 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 89 | gates: 23 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 62 | passed: 1547, total: 1547 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 756 | [unit-client.log](unit-client.log) |
| tlc | ok | 32 | held: 293, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 53 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 39 | passed: 185, total: 185 | [db-tests.log](db-tests.log) |
| e2e | ok | 1099 | passed: 329 | [e2e.log](e2e.log) |
| browser | ok | 176 | passed: 11 | [browser.log](browser.log) |
| upgrade-test | ok | 124 | passed: 56, failed: 0, reportedRows: 79 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 106 | passed: 70, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 2039 s.
All stages ran.
