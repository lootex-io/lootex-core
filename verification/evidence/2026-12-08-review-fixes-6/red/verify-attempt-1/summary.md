# verify: FAILED

2026-12-08T01:17:59Z - 2026-12-08T01:41:42Z, commit `7791f4c4c3d7` + 654 uncommitted files.
Command: `scripts/verify.sh --browser --label review-fixes-6`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 1 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 7 | files: 462 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 322 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 1 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 184 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 66 | gates: 16 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 45 | passed: 1487, total: 1487 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 756 | [unit-client.log](unit-client.log) |
| tlc | ok | 28 | held: 256, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 2 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 46 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 36 | passed: 177, total: 177 | [db-tests.log](db-tests.log) |
| e2e | FAIL (exit 1) | 998 | failed: 3, passed: 321 | [e2e.log](e2e.log) |

Total: 1422 s.
All stages ran.
