# verify: FAILED

2026-12-13T04:01:08Z - 2026-12-13T04:07:37Z, commit `e295841728c2` + 46 uncommitted files.
Command: `scripts/verify.sh --browser --label ethereum-builders`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 0 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 10 | files: 524 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 328 | [lint-client.log](lint-client.log) |
| types-server | ok | 4 |  | [types-server.log](types-server.log) |
| types-client | ok | 3 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| prove-rules | ok | 190 | rules: 45 | [prove-rules.log](prove-rules.log) |
| prove-gates | ok | 99 | gates: 25 | [prove-gates.log](prove-gates.log) |
| unit-server | FAIL (exit 1) | 80 | failed: 4, passed: 1666, total: 1670 | [unit-server.log](unit-server.log) |

Total: 387 s.
All stages ran.
