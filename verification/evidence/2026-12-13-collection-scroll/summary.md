# verify: PASSED

2026-12-13T13:54:02Z - 2026-12-13T13:55:33Z, commit `e295841728c2` + 111 uncommitted files.
Command: `scripts/verify.sh --quick --label collection-scroll`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 0 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 9 | files: 529 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 334 | [lint-client.log](lint-client.log) |
| types-server | ok | 4 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 2 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| unit-server | ok | 70 | passed: 1678, total: 1678 | [unit-server.log](unit-server.log) |
| unit-client | ok | 4 | passed: 792 | [unit-client.log](unit-client.log) |

Total: 91 s.
Not run in this mode: TLC; DB-backed tests, e2e; browser flows; fault-injection suite; upgrade test; production profile; boundary-rule probes; gate probes (prove-gates).
