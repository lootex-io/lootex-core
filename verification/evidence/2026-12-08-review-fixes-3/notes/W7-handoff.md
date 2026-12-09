# W7 handoff (docs) — requests for files W7 does not own

## W7-H1 apps/client/src/lib/lootex-server.ts (W5) or docker-compose.yml: dev SSR secret never reaches the client

`docker-compose.yml` gives the `frontend` service only `SSR_FORWARD_SECRET_FILE=/ssr-secret/ssr-forward`
(line ~368) and the mounted file, but `serverApiClient()` reads only `process.env.SSR_FORWARD_SECRET`
(grep: no `SSR_FORWARD_SECRET_FILE` anywhere in apps/client). W6-handoff §7 asked the client to fall back
to the file. Result today: in the dev stack no SSR request carries X-Visitor-IP / X-SSR-Auth (forwarding
silently off). Production is unaffected (prod compose passes the variable itself).

Either (a) in `lootex-server.ts`, when `SSR_FORWARD_SECRET` is empty, read the trimmed content of the file
named by `SSR_FORWARD_SECRET_FILE` (server-only; extend architecture.test.ts rule g to allow that read
there), or (b) in the frontend `command` of docker-compose.yml export it before `next dev`:
`export SSR_FORWARD_SECRET="$$(cat /ssr-secret/ssr-forward)"`.

README.md / README.CHINESE.md currently state this limitation ("in the development compose stack ...
server-rendered requests therefore still count under the frontend container"); remove that sentence in
both READMEs once fixed.
