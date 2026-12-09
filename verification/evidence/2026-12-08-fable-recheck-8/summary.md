# verify: FAILED

2026-12-08T06:24:26Z - 2026-12-08T06:53:34Z, commit `7791f4c4c3d7` + 674 uncommitted files.
Command: `scripts/verify.sh --browser --label fable-recheck-8`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 0 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 478 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 322 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 196 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 90 | gates: 23 | [prove-gates.log](prove-gates.log) |
| unit-server | ok | 59 | passed: 1547, total: 1547 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 756 | [unit-client.log](unit-client.log) |
| tlc | ok | 31 | held: 293, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| fork-rpc | ok | 1 |  | [fork-rpc.log](fork-rpc.log) |
| e2e-stack-up | ok | 49 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 36 | passed: 185, total: 185 | [db-tests.log](db-tests.log) |
| e2e | ok | 1066 | passed: 329 | [e2e.log](e2e.log) |
| browser | FAIL (exit 1) | 201 | failed: 1, passed: 10 | [browser.log](browser.log) |

Total: 1747 s.
All stages ran.
