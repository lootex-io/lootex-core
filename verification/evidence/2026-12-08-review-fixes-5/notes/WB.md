# WB — V2, V4, V16, GAP 2 (stack B)

## V2 (HIGH) quadratic redactor → event-loop stall
- Real? YES. Unit timing: `a.a.a.` 128 KB took 4 s per redactText (budget 150 ms); also quadratic: `password=` + spaces (adjacent `\s*\s*`), `eyJ-…` / `eyJa.` (URL scheme pattern). e2e on stack B (old code, key shortened to 150 000 chars so WD's stack recovered): a concurrent `GET /health` got no answer within 20 s.
- Red: red/V2-red.txt (core/log/v2-redact-linear-time.spec.ts, 6 failing), red/GAP2-e2e29-red.txt (e2e 29, 4 failing).
- Fix (by design):
  - core/log/redact.ts rewritten: URLs found with indexOf('://') + character scans (`mapUrls`, linear); credentials by a literal-alternation name regex + manual separator/value scan; JWT pattern with lookbehind (one start per run); PEM by indexOf; every string clipped before redaction (`clip`, drops a cut token and any tail that is a secret prefix); `redactLine` caps a line at 64 KB (longer -> one JSON line with level, time and redacted 8 KB head).
  - Redact ONCE per line: pino hook and AppLogger now only shape (`prepareForLog`: Errors -> plain objects, credential-named fields masked, strings clipped 16 KB, keys 128); the sink is the one text redaction; the exception filter no longer redacts (clips echoed response to 2 KB, logDetail to 16 KB). Console/uncaught paths still call redactText/redactForLog themselves (they do not reach the sink).
  - Request bounds before anything (new common/validators/request-bounds.ts, first middleware in main.ts + body-shape middleware after the parsers; query parser skips > 12 KB). Body limit 1 MB -> 256 KB. Constant 413/431/400 bodies.
  - RequestValidationPipe: keys in messages cut to 40 chars, ≤ 20 messages, ≤ 300 chars each. errorResponseBody: ≤ 20 messages.
- Green: red/V2-green.txt (31/31), red/GAP2-e2e29-green.txt (4/4 on stack B after rebuild, with the full 1 MB key and a 200 KB parsed key).

## V4 (MED) only first word redacted; userinfo cut at first @
- Real? YES. Red: red/V4-red.txt (16/29 corpus cases failing: Basic, cookies, set-cookie, JWT in prose, private key JSON, PEM, mnemonics, `redis://:p/ss@w0rd@host` -> `redis://:p`, passwords with spaces in JSON / quoted / key=value).
- Fix: credential value redacted to its closing quote at the same JSON escape level (or the enclosing string's end) / line end; unquoted values to line end, quote, `&`, `<`, `>` or closing bracket (spaces included). Names extended (cookie, set-cookie, jwt, seed/seedPhrase, passphrase, secret, id/session tokens, DB_PASSWORD-style `_` prefixes). Userinfo cut at the LAST `@`. JWT, `Bearer x`, PEM private-key blocks anywhere.
- Test: core/log/v4-credential-corpus.spec.ts (raw, JSON line, JSON-in-JSON line; JSON stays valid; readability cases; idempotent). Green: red/V4-green.txt (29/29).

## V16 (LOW) every URL cut to host
- Real? YES. Red: red/V16-red.txt (6 failing: ipfs, ipfs.io gateway, metadata host, userinfo, 0x path, ar:).
- Fix: path kept for http(s)/ipfs/ipns/ar; dropped for configured service-URL hosts (from loaded secrets), hosts named like RPC/providers, non-web schemes, and any key-like segment (≥ 8 chars letters+digits, not a CID or 0x hex — same rule as log-secrets.ts). Query/fragment/userinfo always dropped. Over-redaction possible on metadata paths with segments like `collection1` (by design: more dropped, never a key).
- Test: core/log/v16-url-paths.spec.ts. Green: red/V16-green.txt (16/16). e2e 23 on stack B after rebuild: 6/6 pass (keyed RPC URL never in logs). The first guard found on its first run: currency-price-redact.spec.ts caught a 12-char key (`/v2/SECRETKEY123`) under my first rule (≥ 20 chars); rule tightened to ≥ 8.

## GAP 2
- Linear-time tests (adversarial inputs up to 2 MB; helper apps/server/src/test-support/linear-time.ts, client copy apps/client/src/sdk/utils/linear-time.test-support.ts):
  - server common/validators/gap2-linear-time.spec.ts (153 tests): query parser (also within 12 KB, repeated keys/list keys), request bounds, query-fields / stored-url / trait filters / safe-transforms via class-validator, validation pipe on 1 MB key (echo ≤ 40 chars), publicMessage / errorResponseBody, likeLiteral + collectionKeywordSearch, server order-shape. Green: red/GAP2-unit-server-green.txt.
  - client utils/safe-url.gap2-linear-time.test.ts and sdk/order/order-shape.gap2-linear-time.test.ts (38). Green: red/GAP2-unit-client-green.txt.
  - Found on first run: likeLiteral took 923 ms on 2 MB of `%` (callback per char) -> replaced by `'\\$&'` replacement (collection-keyword-search.ts). Everything else (validators, query parser, safe-url, order shape, explore keyword use) was already linear; no change. explore.service.ts: no change needed (likeLiteral on ≤ 20×200-char keywords).
- Size bounds documented in verification/public-endpoints.md "Request size bounds" (body 256 KB/413; nodes 10 000, depth 16, key 64, string 16 KB/400; query 12 KB, key 128, value 4 KB, 256 pairs/400; header value 8 KB, total 16 KB, 100 lines/431; Node's 16 KB header cap noted).
- e2e/tests/29-size-bounds.test.ts: 1 MB key (413 via declared length) and 200 KB parsed key (400) with concurrent /health < 1 s, constant bodies, no key in log, log lines < 70 KB; body/query/header abuses.

## Files changed
apps/server/src/core/log/{redact.ts, app-log.ts, pino-options.ts}, core/exception/all-exception.filter.ts, main.ts, common/validators/{request-bounds.ts (new), request-validation.pipe.ts, query-string.ts}, api/v3/collection/collection-keyword-search.ts, verification/public-endpoints.md.
New tests: core/log/{v2-redact-linear-time,v4-credential-corpus,v16-url-paths}.spec.ts, common/validators/gap2-linear-time.spec.ts, test-support/linear-time.ts, client sdk/utils/linear-time.test-support.ts, utils/safe-url.gap2-linear-time.test.ts, sdk/order/order-shape.gap2-linear-time.test.ts, e2e/tests/29-size-bounds.test.ts.
Existing tests edited: none. (u21-log-redaction.spec.ts passes unchanged.)
Deps / migrations / env vars: none. Body limit 1 MB -> 256 KB.

## Verification run
- server unit full: 1251 pass, 2 fail: (a) all-exception.filter.spec "logs the detail with every URL cut down" — expected, by V2 "redact once"; fix requested in handoff H1; (b) public-endpoints.spec "every table a GET can write" (poller_dead_letter via revalidateListingsOfAsset) — not my change (another worker's), also failed before my docs edit.
- server check-types: clean; server lint: clean (0 warnings).
- client unit full: 401/401 (after moving the helper into sdk/ per coordinator's architecture note); client check-types clean; client lint clean.
- e2e stack B after `rebuild`: 29 4/4, 23 6/6 (response guard active in both).

## Incident
One run by mistake went to stack A: a shell variable holding the stack-B env was not word-split by zsh, so e2e 29 and e2e 23 ran once against stack A (default env) — 29 failed (old code there), 23 had one test fail on a docker command. Both are read-only/self-restoring scenarios (23 sets and clears rpc-proxy faults); if stack A's owner saw an odd RPC fault window around then, that was it. Re-ran correctly on stack B.

## Not done / open
- poller-retry.ts `redactUrls` still has the quadratic regex (not my file) -> handoff H2.
- No new product-owner questions.

STATUS: DONE
