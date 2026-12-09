# verify: FAILED

2026-12-08T00:51:44Z - 2026-12-08T00:51:56Z, commit `7791f4c4c3d7` + 650 uncommitted files.
Command: `scripts/verify.sh --quick --label we-check`

| stage | result | seconds | counts | log |
|---|---|---|---|---|
| lint-config | ok | 1 |  | [lint-config.log](lint-config.log) |
| lint-server | FAIL (exit 1) | 11 | files: 454 | [lint-server.log](lint-server.log) |

Total: 12 s.
Not run in this mode: TLC; DB-backed tests, e2e; browser flows; upgrade test; production profile; boundary-rule probes; gate probes (prove-gates).
