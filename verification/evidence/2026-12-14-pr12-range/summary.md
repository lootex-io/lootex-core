# verify: PASSED

2026-12-14T05:11:06Z - 2026-12-14T05:12:44Z, commit `808136278606` + 10 uncommitted files.
Command: `scripts/verify.sh --quick --label pr12-range`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 1 |  | [lint-config.log](lint-config.log) |
| lint-server | ok | 8 | files: 529 | [lint-server.log](lint-server.log) |
| lint-client | ok | 0 | files: 334 | [lint-client.log](lint-client.log) |
| types-server | ok | 3 |  | [types-server.log](types-server.log) |
| types-client | ok | 2 |  | [types-client.log](types-client.log) |
| ci-workflow | ok | 0 |  | [ci-workflow.log](ci-workflow.log) |
| prod-config | ok | 2 | passed: 4, failed: 0 | [prod-config.log](prod-config.log) |
| unit-server | ok | 78 | passed: 1685, total: 1685 | [unit-server.log](unit-server.log) |
| unit-client | ok | 4 | passed: 792 | [unit-client.log](unit-client.log) |

Total: 98 s.
Not run in this mode: TLC; DB-backed tests, e2e; browser flows; fault-injection suite; upgrade test; production profile; boundary-rule probes; gate probes (prove-gates).
