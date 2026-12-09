# verify: FAILED

2026-12-08T11:23:49Z - 2026-12-08T11:32:13Z, commit `7791f4c4c3d7` + 711 uncommitted files.
Command: `scripts/verify.sh --browser --label review-fixes-9`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 0 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 519 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 327 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 188 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 85 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 70 | passed: 1661, total: 1661 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 782 | [unit-client.log](unit-client.log) |
| tlc | ok | 40 | held: 340, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 2 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 53 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | FAIL (exit 1) | 48 | failed: 1, passed: 228, total: 229 | [db-tests.log](db-tests.log) |

Total: 504 s.
All stages ran.
