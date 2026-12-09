# verify: FAILED

2026-12-08T11:34:37Z - 2026-12-08T12:02:05Z, commit `7791f4c4c3d7` + 711 uncommitted files.
Command: `scripts/verify.sh --browser --label review-fixes-9`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 1 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 519 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 327 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 187 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 82 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 73 | passed: 1661, total: 1661 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 782 | [unit-client.log](unit-client.log) |
| tlc | ok | 38 | held: 340, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 57 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 50 | passed: 229, total: 229 | [db-tests.log](db-tests.log) |
| e2e | FAIL (exit 1) | 1140 | passed: 353, skipped: 9 | [e2e.log](e2e.log) |

Total: 1647 s.
All stages ran.
