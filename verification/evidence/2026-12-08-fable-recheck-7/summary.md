# verify: PASSED

2026-12-08T02:40:52Z - 2026-12-08T03:11:49Z, commit `7791f4c4c3d7` + 654 uncommitted files.
Command: `scripts/verify.sh --browser --label fable-recheck-7`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 1 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 462 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 322 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 194 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 66 | gates: 16 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 48 | passed: 1487, total: 1487 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 756 | [unit-client.log](unit-client.log) |
| tlc | ok | 31 | held: 256, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 49 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 36 | passed: 177, total: 177 | [db-tests.log](db-tests.log) |
| e2e | ok | 982 | passed: 324 | [e2e.log](e2e.log) |
| browser | ok | 183 | passed: 11 | [browser.log](browser.log) |
| upgrade-test | ok | 124 | passed: 54, failed: 0, reportedRows: 77 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 101 | passed: 68, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 1833 s.
All stages ran.
