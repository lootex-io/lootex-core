# verify: PASSED

2026-12-08T13:20:43Z - 2026-12-08T14:01:34Z, commit `7791f4c4c3d7` + 711 uncommitted files.
Command: `scripts/verify.sh --browser --label fable-recheck-10`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 0 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 9 | files: 519 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 327 | [lint-client.log](lint-client.log) |
| types-server | ok | 4 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 189 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 91 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 71 | passed: 1661, total: 1661 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 782 | [unit-client.log](unit-client.log) |
| tlc | ok | 40 | held: 340, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 54 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 50 | passed: 229, total: 229 | [db-tests.log](db-tests.log) |
| e2e | ok | 1331 | passed: 362 | [e2e.log](e2e.log) |
| browser | ok | 172 | passed: 12 | [browser.log](browser.log) |
| fault | ok | 179 | passed: 6 | [fault.log](fault.log) |
| upgrade-test | ok | 116 | passed: 65, failed: 0, reportedRows: 80 | [upgrade-test.log](upgrade-test.log) |
| prod-profile | ok | 113 | passed: 78, failed: 0 | [prod-profile.log](prod-profile.log) |

Total: 2426 s.
All stages ran.
