# verify: PASSED

2026-12-08T00:00:35Z - 2026-12-08T00:29:09Z, commit `7791f4c4c3d7` + 613 uncommitted files.
Command: `scripts/verify.sh --browser --label fable-recheck-6`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-server | ok | 7 | files: 424 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 312 | [lint-client.log](lint-client.log) |
| types-server | ok | 2 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prove-rules | ok | 184 | rules: 45 | [prove-rules.log](prove-rules.log) |
| unit-server | ok | 41 | passed: 1274, total: 1274 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 401 | [unit-client.log](unit-client.log) |
| tlc | ok | 26 | held: 226, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 50 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 29 | passed: 134, total: 134 | [db-tests.log](db-tests.log) |
| e2e | ok | 950 | passed: 316 | [e2e.log](e2e.log) |
| browser | ok | 170 | passed: 10 | [browser.log](browser.log) |
| upgrade-test | ok | 130 | passed: 44, failed: 0, reportedRows: 67 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 95 | passed: 62, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 1691 s.
All stages ran.
