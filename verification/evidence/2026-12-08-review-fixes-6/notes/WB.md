# WB — X1, X10, X14 (unit tests only; no stack used)

PROGRESS: done — notes final.

Process entry points (grep `NestFactory|bootstrap(` in apps/server/src): src/main.ts (API),
src/event-poller.ts, src/event-poller-nft-transfer.ts — self-test wired in all three (WB).
Operator scripts src/scripts/backfill_smart.ts and src/scripts/audit-contract-standards.ts
(`createApplicationContext`) are not owned → handoff H1. src/core/log/process-logging.ts only
names NestFactory in a comment.

## X1 (reviewer CRITICAL; orchestrator "HIGH if as described") — real, effect exactly as claimed
- Reproduced: `secretPartsOfUrl('redis://:p%ssword-9876@cache.internal:6379')` throws
  `URIError: URI malformed` (log-secrets.ts:37); `secretValuesOf` propagates it; `secretState()`
  catches and caches `values=[]`, `rpcHosts={}`; after 5 s it reloads, throws again, caches [] again,
  so for the life of the process no configured secret is redacted. Test: with
  `{REDIS_URL: <% URL>, JWT_SECRET: J}` the line `signing with J` came out unredacted. Also the
  "throws once" case: a source that failed on the first line kept the list empty for 5 s.
  Comma split confirmed: `JWT_SECRET=abc,defghijk12` → `x abc,<redacted> y` (the `abc` part kept).
- Severity as I measure it: MED. The effect is total for the exact-value pass (and `rpcHosts`),
  but the structural redaction keeps working (URL user info/query/key-like path segments,
  credential names, JWT, Bearer, PEM), and the trigger needs a `%` not followed by two hex digits
  inside a URL-valued secret variable's user info or a key-like path segment (in
  configs/.env.example no URL variable carries a password; provider keys are alphanumeric).
  A bare secret (JWT_SECRET, OPERATOR_TOKEN…) printed on its own would leak while it lasts.
- Red: red/X1-red.txt (14/15 failing on the old code; new-API tests fail as "not a function").
- Fix (class: loading can never be silently empty or partial), configuration/log-secrets.ts:
  every decodeURIComponent guarded (raw kept; decoded added when it differs); parts are also read
  from the URL text as written (the WHATWG parser percent-encodes `}`/space etc., so its parts
  differed from what a library prints; user info to the LAST `@`, path read with and without user
  info); `loadSecretList` → `{values, byName, problems, tooShort}`: a variable whose parse throws is
  listed raw and reported; only `URL_LIST_ENV_NAMES` (CHAIN_RPC_URL_MAIN/_BACKUP/_EVENT_POLLER,
  PRICE_FEED_RPC_URL) are comma-split, and their whole value is listed too.
  core/log/redact.ts `secretState`: a throwing source is never cached — the last good list stays
  and the next line retries; with no list yet a one-time stderr warning. Lone surrogates no longer
  throw out of the variant builder (`encodeURIComponent` guarded).
- Guards: x1 spec "URL-list variables are exactly those chain.config.ts reads as lists" (parses
  chain.config.ts source); boot self-test (below) refuses production on an unloadable list.
- Green: red/X1-green.txt (15/15).

## X10 (reviewer HIGH; orchestrator MED) — real, two parts, severities differ
1. Class instances: `shapeValue` returned any non-plain object untouched.
   - Pino path (sink): NOT a leak for the masked names in practice — the line is JSON.stringify'd and
     the text pass catches `"password"`, `"apiKey"`… (CREDENTIAL_NAME ⊇ SECRET_KEY). Red test
     "through the real logger: an instance in a merging object leaks nothing" PASSED on the old code
     (kept as a regression test). Lost there: non-string masking and string clipping inside
     instances. LOW.
   - Console path (`redactForLog`, used before the app logger exists and on boot failure): REAL leak —
     an instance was returned as is, its strings never redacted (red: "the console path …").
     LOW–MED (only pre-app / boot-failure output).
2. Invalid JSON: `{"password":null,"msg":"x"}` → `{"password":<redacted>"msg":"x"}` — confirmed.
   No secret leaked; the log line is unparseable for a collector. MED (log integrity).
   Found while fixing (same class, worse than reported):
   - a credential after a JSON escape was NOT redacted: `{"msg":"line1\npassword=hunter22"}` kept
     `hunter22` (lookbehind saw the `n` of `\n` as a letter) — a real leak for multi-line messages
     (red test). Same for JWT/`Bearer` after `\n`.
   - a secret value starting right after an escape (`\n` + secret starting with `n`) or ending in a
     backslash broke JSON; a PEM header without footer ate the rest of the line (or ran to another
     string's footer); clipping was quadratic in a secret's length (by inspection: nested
     endsWith over k = len…4).
   - the property test found: pino writes short strings with only `"`/`\` escaped (lone surrogates
     raw), a form the variant list did not have → a secret with `\` + lone surrogate survived a pino
     line; URL-path keys with `}`/`%`/`@` were listed only in the parser's re-encoded form.
- Red: red/X10-red.txt (16/19 failing on the old redactor; run with the OLD redact.ts copied into
  place and restored, cmp-verified).
- Fix (core/log/redact.ts):
  - `shapeValue` walks every object: Errors as before; Map → object, Set → array, typed arrays →
    marker, `toJSON` honoured when it does not throw/return itself (Sequelize model → dataValues,
    Date → ISO), else enumerable own properties; getters that throw → `[unreadable]`; cycles;
    depth 8, 200 keys, 2 000 nodes per call; http IncomingMessage/ServerResponse and streams still
    passed to pino's own serializers; bigint/function/symbol to text.
  - JSON-context credential value (key with a closing quote + `:`): `null/true/false` kept; numbers,
    objects, arrays (to the matching bracket at the key's escape level, or the enclosing string's
    end) → the STRING `"<redacted>"` quoted at the key's escape level. Plain text keeps the V4 rule
    (to end of line).
  - Credential names / JWT / Bearer also after a `\n` `\r` `\t` escape.
  - Secret replacement widens a match to a whole escape sequence it starts or ends inside.
  - Secrets replaced before the other steps (non-URL values) and after (all values); variants:
    raw, JSON-escaped and pino-escaped once and twice, URL-encoded (+escaped).
  - PEM without footer stops at the enclosing string's end; a footer after that end does not count.
  - `clip` uses KMP (linear in the secret length).
- Tests: core/log/x10-redact-shapes-json.spec.ts (19), core/log/x10-redaction-properties.spec.ts
  (fast-check 3.23.2 — already a devDependency, no new dependency; seed 20261208; property 1: 400
  runs × 8 configs × corpus of text/URL raw+encoded/JSON/JSON-in-JSON/real pino path with instances,
  Maps, Errors/console path/clipped string; property 2: 1 500 random JSON lines with credential keys,
  null/numbers/objects/nested JSON text/escapes/secrets → valid JSON and idempotent; also passed with
  seeds 1, 42, 777), core/log/x10-redact-linear-time.spec.ts (new shapes up to 2 MB through
  redactUnclipped/redactText/redactLine, clip with a 2.2 MB secret, wide instance graphs).
  Round-5 linear tests (v2-redact-linear-time.spec.ts) green unchanged.
- Green: red/X10-green.txt (42/42 incl. self-test spec), red/WB-log-suites-green.txt (18 suites,
  248 tests: core/log, core/exception, currency-price-redact, configuration/).

## Boot self-test (class guard for X1 + X10)
- core/log/redaction-self-test.ts: for each configured secret (per variable) canaries
  `canary-prefix<s>canary-suffix`, in URL user info raw and URL-encoded, `{"password":"<s>"}`, as a
  field value and an Error message; sent through pino-http built from `loggerParams()` (the same hook
  and redacting sink every process uses) and the console path (`redactForLog`, `redactedErrorText`).
  Survives = output contains the secret raw / JSON-escaped / pino-escaped / URL-encoded, or a non-URL
  secret not replaced WHOLE in plain text (catches the old comma split). Production throws →
  entry point's bootstrap catch exits 1; otherwise one loud `!!` warning. Messages name the
  variable only. Also reports: source throws (`loadFailed`, error NAME only), `tooShort`
  (secret-valued names: KEY/SECRET/PASSWORD/TOKEN/PRIVATE/MNEMONIC/CREDENTIAL with a value of 1–7
  chars that is not a flag/number) → production refuses, `unparsable` → warning only.
- Wired: main.ts (after enforceAuthSecrets, before NestFactory), event-poller.ts,
  event-poller-nft-transfer.ts (first line of bootstrap()).
- Guard: redaction-self-test.spec.ts — the set of top-level src/*.ts calling NestFactory.create is
  exactly the three, and each calls enforceRedactionSelfTest before NestFactory.create.
- What it found when first switched on (temporary spec, deleted; env built from
  configs/.env.example uncommented values + base64(48 bytes) stand-ins for the dev-secrets files,
  docker-compose.yml x-backend-environment, docker-compose.e2e.yml x-e2e-chain + per-process RPC
  URLs api/poller/nft, the commented provider keys filled with key-shaped values, and the X1 values
  `REDIS_URL=redis://:p%ssword-9876@…` + `JWT_SECRET=abc,defghijk12`): survived=[], unparsable=[],
  tooShort=[] in every case. Variables exercised in e2e: AUTH_COOKIE_SECRET(+_FILE),
  CHAIN_RPC_URL_MAIN/_BACKUP/_EVENT_POLLER, JWT_SECRET(+_FILE), OPERATOR_TOKEN, POSTGRES_PASSWORD,
  SSR_FORWARD_SECRET(+_FILE). e2e runs NODE_ENV=development, so it could only warn anyway.
  (With the OLD loader/redactor the same canaries are what the X1 tests show: JWT_SECRET survives
  when a `%` URL is configured; JWT_SECRET is caught as "partly kept" under the old comma split —
  unit test "a secret redacted only in pieces".)

## X14 (reviewer MED; orchestrator LOW–MED) — real; LOW for the documented deployment
- Red: red/X14-red.txt (13/15 failing). Old buckets: every hex/expanded/SIIT mapped form →
  `0:0:0:0::/64` (7 cases; the same bucket as `::1`); every NAT64 WKP address → `64:ff9b:0:0::/64`.
- Who shares a bucket today: (a) all clients whose address arrives in a non-dotted IPv4-mapped
  form, together with loopback `::1`; Node's socket address is always dotted
  (`::ffff:a.b.c.d`), so this needs a proxy that writes the hex/expanded form into
  X-Forwarded-For (or the SSR frontend's proxy doing so) — not the documented setup; a client can not
  choose it (only the trusted hop counts). (b) every IPv4 client behind an IPv6-only edge that maps
  IPv4 sources into `64:ff9b::/96` (SIIT-DC / NAT64 reverse) — then ALL IPv4 visitors share one
  bucket: a rate-limit DoS (429s), not a bypass. Neither occurs with docker-compose.prod.yml.
- Fix: common/guards/ssr-visitor.ts `embeddedIpv4` (by hextets, so every text form): mapped
  `::ffff:0:0/96`, translated `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96` → dotted IPv4; used by
  `parseVisitorIp` and `throttleBucketOfIp`. Not decoded (stay /64): local-use NAT64
  `64:ff9b:1::/48` (embedding position is operator-chosen), IPv4-compatible `::a.b.c.d`
  (would make `::1` an IPv4 address).
- Test: common/guards/x14-embedded-ipv4.spec.ts (15). Green: red/X14-green.txt (with
  throttle-ipv6.spec.ts and ssr-visitor.spec.ts: 24/24).

## Files changed
apps/server/src/configuration/log-secrets.ts, apps/server/src/core/log/redact.ts,
apps/server/src/core/log/redaction-self-test.ts (new), apps/server/src/main.ts,
apps/server/src/event-poller.ts, apps/server/src/event-poller-nft-transfer.ts,
apps/server/src/common/guards/ssr-visitor.ts.
New tests: configuration/x1-log-secrets-fail-closed.spec.ts, core/log/x10-redact-shapes-json.spec.ts,
core/log/x10-redaction-properties.spec.ts, core/log/x10-redact-linear-time.spec.ts,
core/log/redaction-self-test.spec.ts, common/guards/x14-embedded-ipv4.spec.ts.
Not changed: core/exception/redact.ts, core/log/pino-options.ts, app-log.ts, process-logging.ts.
Existing tests edited: none (u21, v2, v4, v16, currency-price-redact pass unchanged).
Migrations: none. New env vars: none. Dependencies: none (fast-check already a devDependency;
pino-http already a dependency — the self-test uses it to build the real logger).
Behaviour changes to note: production now refuses to start when a secret-named variable holds a
1–7 character secret value, or a canary survives; logged class instances are shaped (keys masked,
strings clipped) instead of passed through; a JSON non-string credential value is logged as the
string "<redacted>" (null/true/false kept).
Product-owner questions: none.

## Checks I ran after my last change
- `pnpm --filter @lootex-core/server check-types` (tsc --noEmit): my files clean; at the time of the
  last run the tree had errors only in other workers' in-progress files
  (src/api/v3/order/order.service.ts ×5, src/core/order-state/order-state.review5.dbtest.ts ×4).
  An earlier run (before those edits landed) was fully clean.
- `npx eslint --max-warnings 0` on every file I touched/added: 0 problems.
  Full `pnpm run lint`: 25 errors, all in files I do not own (explore.service.ts,
  marketplace-contracts.ts, collection-dao.ts, floor-price.ts, provider-fetch.ts) — other workers' WIP.
- Full server unit suite `NODE_ENV=test npx jest --runInBand`: 1206 passed, 5 failed, 54 suites
  failed — every suite failure is "Test suite failed to run" on TypeScript errors in other workers'
  files (order.service.ts:331 TS2554 ×44, order-state.service.ts:1380 TS2345 ×38,
  event-poller*.service.ts blockNumber TS2345, asset-dao.ts atObserved); the 5 failing tests are
  route/DTO guards (T3 CacheOrQueue, U20 QueryBoolPipe, U12 pipe exceptions, V3 price fields, e2e-21
  null account) — none in a file I touched. throttle.spec / throttle.ssr.spec could not compile for
  the same reason (they import the app); their logic is covered by x14/throttle-ipv6/ssr-visitor specs.
- My suites: `NODE_ENV=test npx jest --runInBand core/log core/exception currency-price-redact configuration/`
  → 18 suites, 248 tests pass (red/WB-log-suites-green.txt); x14+guards → 24 pass.

STATUS: DONE
