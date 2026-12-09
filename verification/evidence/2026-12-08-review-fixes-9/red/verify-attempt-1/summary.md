# verify: FAILED

2026-12-08T11:22:56Z - 2026-12-08T11:23:11Z, commit `7791f4c4c3d7` + 711 uncommitted files.
Command: `scripts/verify.sh --browser --label review-fixes-9`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 0 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 519 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 327 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | FAIL (exit 1) | 1 | passed: 3, failed: 1 | [prod-config.log](prod-config.log) |

Total: 15 s.
All stages ran.
