# verify: FAILED

2026-12-07T18:35:54Z - 2026-12-07T18:50:52Z, commit `7791f4c4c3d7` + 479 uncommitted files.
Command: `scripts/verify.sh --browser --label fable-recheck-4`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-server | ok | 7 | files: 340 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 286 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| unit-server | ok | 30 | passed: 761, total: 761 | [unit-server.log](unit-server.log) |
| unit-client | ok | 2 | passed: 269 | [unit-client.log](unit-client.log) |
| tlc | ok | 19 | held: 170, violated: 2, expectedViolations: 2 | [tlc.log](tlc.log) |
| e2e-stack-up | ok | 51 |  | [e2e-stack-up.log](e2e-stack-up.log) |
| db-tests | ok | 14 | passed: 87, total: 87 | [db-tests.log](db-tests.log) |
| e2e | FAIL (exit 1) | 770 | failed: 1, passed: 126 | [e2e.log](e2e.log) |

Total: 898 s.
All stages ran.
