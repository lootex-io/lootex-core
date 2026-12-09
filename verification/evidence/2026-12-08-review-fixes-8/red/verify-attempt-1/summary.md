# verify: FAILED

2026-12-08T08:23:27Z - 2026-12-08T08:56:09Z, commit `7791f4c4c3d7` + 704 uncommitted files.
Command: `scripts/verify.sh --browser --label review-fixes-8`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 1 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 513 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 326 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 193 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 101 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 67 | passed: 1650, total: 1650 | [unit-server.log](unit-server.log) |
| unit-client | ok | 4 | passed: 773 | [unit-client.log](unit-client.log) |
| tlc | ok | 37 | held: 323, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 58 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 49 | passed: 212, total: 212 | [db-tests.log](db-tests.log) |
| e2e | FAIL (exit 1) | 1436 | failed: 1, passed: 359 | [e2e.log](e2e.log) |

Total: 1961 s.
All stages ran.
