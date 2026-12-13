# verify: PASSED

2026-12-13T11:15:12Z - 2026-12-13T11:16:48Z, commit `e295841728c2` + 107 uncommitted files.
Command: `scripts/verify.sh --quick --label clean-browse`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 1 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 9 | files: 529 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 334 | [lint-client.log](lint-client.log) |
| types-server | ok | 4 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 1 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| unit-server | ok | 76 | passed: 1678, total: 1678 | [unit-server.log](unit-server.log) |
| unit-client | ok | 3 | passed: 792 | [unit-client.log](unit-client.log) |

Total: 96 s.
Not run in this mode: TLC; DB-backed tests, e2e; browser flows; fault-injection suite; upgrade test; production profile; boundary-rule probes; gate probes (prove-gates).
