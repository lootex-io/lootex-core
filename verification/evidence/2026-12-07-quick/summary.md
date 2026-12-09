# verify: PASSED

2026-12-07T13:27:33Z - 2026-12-07T13:27:57Z, commit `7791f4c4c3d7` + 315 uncommitted files.
Command: `scripts/verify.sh --quick`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-server | ok | 3 | files: 233 | [lint-server.log](lint-server.log) |
| lint-client | ok | 1 | files: 248 | [lint-client.log](lint-client.log) |
| types-server | ok | 2 |  | [types-server.log](types-server.log) |
| types-client | ok | 1 |  | [types-client.log](types-client.log) |
| unit-server | ok | 16 | passed: 59, total: 59 | [unit-server.log](unit-server.log) |
| unit-client | ok | 1 | passed: 95 | [unit-client.log](unit-client.log) |

Total: 24 s.
Not run in this mode: TLC; DB-backed tests, e2e; browser flows.
