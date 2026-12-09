# W6 handoff: changes needed in files W6 does not own

## 1. ESLint: wire the error-disclosure rule (apps/server/.eslintrc.cjs, W1's file)

At the top, next to the other selector constants:

```js
// T2 / B2: no caught error (text or object) in an HTTP exception or a response
const ERROR_DISCLOSURE = require('./eslint/error-disclosure.cjs');
```

Append `...ERROR_DISCLOSURE` to the base `no-restricted-syntax` list (the line with
`...CORS_ORIGIN, ...QUERY_STRUCTURE`) and to every override that redefines
`no-restricted-syntax` (order-state, constants/seeders, the three RAW_HTTP-exempt
overrides). The spec/dbtest/test-support override turns the rule off already, which is right.

What it found when first run over `apps/server/src` (W6 runner, see section 3):
* On the BASELINE tree (`scratchpad/baseline/apps/server/src`, line numbers of the baseline): 40 non-test
  lines — 32× `throw new HttpException(err.message, 400)`, 4× `HttpException(error.message, 400)`,
  1× `new HttpException(err, HttpStatus.INTERNAL_SERVER_ERROR)` (the error OBJECT, Sequelize fields serialised),
  1× template `Could not check the collection contract: ${error?.message}`, the poller-status
  `result.push({ chainName, error: e })`, and order-shape's `reason: error.message`:
  account.controller 105 125; account.service 132 182 213; asset.controller 112 167 255 271 295 365 409 436 446;
  collection.controller 103 136 245 264 283 362 395 413; collection.service 1301 (object);
  collection/proxy/collection-data.service 144; contract.controller 45 68; explore.controller 61 79 109 122;
  explore.service 329 834; order.controller 84 144 190 254; order.service 503 (template) and the
  getEventPollerStatus push; wallet.controller 45; core/order-shape/order-shape.ts 582.
* Last run (end of W6's work, after W1/W2 removed their sites): 1 non-test hit left:
  * `apps/server/src/core/order-shape/order-shape.ts:616`
    `return { ok: false, reason: error.message, rule: error.rule };` inside `catch (error)` of
    `checkOrderShape`. A false positive: `error` is our own `ShapeError` here (checked by `instanceof`
    the line above). Suggested: add above it
    `// eslint-disable-next-line no-restricted-syntax -- ShapeError messages are written by order-shape.ts, not upstream text`.
    (The fallback two lines below, `malformed order: ${(error as Error)?.message ?? error}`, is upstream text
    — e.g. an ethers BigNumber parse error — that can reach a 400 answer; the global filter now replaces it
    when it carries `code=…`/`version=…`, but the owner of order-shape.ts may prefer `'malformed order'` only.)
  * `src/microservice/event-poller/event-poller.service.spec.ts:81` — a spec file, the rule is off there.

Re-run: `node verification/evidence/2026-12-08-review-fixes-3/notes/W6-run-error-disclosure-rule.js "$PWD" "$PWD/eslint/error-disclosure.cjs" 'src/**/*.ts'` from `apps/server`.

## 2. scripts/prove-rules.sh probes (same format as the existing probes)

```bash
probe R-B2a "no caught error text in an HTTP exception (T2 / B2)" "$S/api/v3/order/__rule_probe__.ts" \
  'Do not put a caught error' "$(SLINT $S/api/v3/order/__rule_probe__.ts)" \
  'import { HttpException } from "@nestjs/common";
export const probe = async (load: () => Promise<number>) => {
  try {
    return await load();
  } catch (err) {
    throw new HttpException(err.message, 400);
  }
};'
probe R-B2b "no caught error object in a response (T2 / B2)" "$S/api/v3/order/__rule_probe__.ts" \
  'Do not put a caught error' "$(SLINT $S/api/v3/order/__rule_probe__.ts)" \
  'export const probe = async (load: () => Promise<number>) => {
  try {
    return await load();
  } catch (e) {
    return { chainName: "x", error: e };
  }
};'
```

The selector set itself is checked by `notes/W6-error-disclosure-rule-cases.js` (17 forbidden forms incl.
odd catch-param names, template literals, `.catch((e) => …)`, `res.json(e)`, `result.push({ error: e })`; 7 allowed forms incl.
`new HttpException('msg', 502, { cause: err })` and rethrow): `node …/W6-error-disclosure-rule-cases.js "$PWD"`
from `apps/server` → "all cases ok".

## 3. apps/server/configs/.env.example (replace the THROTTLER_TRUST_PROXY block, add one)

```
# Whose X-Forwarded-For the API believes when it counts requests per client
# (Express "trust proxy"). Empty / `false` = nobody: the peer's own address
# counts (third review T16; it used to be every loopback / private-network peer,
# so any container on the Docker network chose its address). A number = that
# many reverse-proxy hops; docker-compose.prod.yml sets 1 for the one TLS proxy
# in front. A list such as `loopback, uniquelocal` or addresses / CIDRs = only
# those peers. Never `true` on an API that clients can reach directly.
THROTTLER_TRUST_PROXY=
# true = a write that carries the login cookie but no Origin / Referer also
# passes with `Sec-Fetch-Site: same-site` (a sibling subdomain of the frontend).
# Empty (default) = only `same-origin` (third review T18).
ORIGIN_GUARD_ALLOW_SAME_SITE=
```

And the AUTH_LOCAL_COOKIE comment (behaviour change in auth.decorator.ts):

```
# true  = plain-http friendly cookie (sameSite=lax) for localhost; it is still
#         `secure` whenever APP_URL is https
# false = cross-site https cookie (sameSite=none, secure) for production
AUTH_LOCAL_COOKIE=true
```

## 4. README.md

* Configuration table, row "API": add `ORIGIN_GUARD_ALLOW_SAME_SITE` (default off) next to
  `THROTTLER_TRUST_PROXY`, and change its note to: "`THROTTLER_TRUST_PROXY`: empty = trust no proxy;
  production compose sets 1 (one TLS reverse proxy). Behind a CDN + proxy set 2; without a proxy `false`."
* Operator notes, new paragraph "Error answers":

  > Every error answer has the shape `{ statusCode, code, message, correlationId }` and an
  > `X-Correlation-Id` header (exposed to the browser through CORS). A 5xx never carries the cause; look it up
  > in the API log by the id: `docker compose logs backend-api | grep <id>`. URLs in that log line are cut
  > to scheme://host (RPC keys in a URL path are never logged). `message` is our own text, or the reason
  > phrase ("Bad Request") when the text looked like SQL, a stack, a path, an ethers dump or a JS runtime
  > error; validation errors keep their field list.

* Production section: "`REDIS_PASSWORD` may not contain a double quote, a backslash or a control character
  (the redis service and prod-check refuse it); `openssl rand -hex 24` is fine. Placeholder passwords are
  refused in any letter case."

## 5. apps/client (none required)

The client reads only `message` and `statusCode` of an error body (`sdk/api/request.ts`), both kept.
The new `code` / `correlationId` fields are additive. If the coordinator wants the correlation id shown in
the UI's error toasts, `ApiError` could carry `response.headers.get('x-correlation-id')` (not done).

## 6. e2e

`e2e/tests/23-error-disclosure.test.ts` needs the rebuilt server (filter + W1/W2's removal of the
`HttpException(err.message…)` sites). Its RED on the baseline stack: `red/T2-W6-e2e.txt` (38 violations).
Two routes are broken independently of disclosure and only pass because the test accepts any status < 600:
`GET explore/assets/simple?collectionSlug=x` always fails with Postgres `syntax error at or near "limit"`
(any slug; seen on the baseline stack), and `GET collections/order/floor-price?collectionSlug='` /
`GET accounts/list/by-asset?assetId=zz` throw TypeErrors. Owners of explore / collection / account should
look at them (not W6's files).

## 7. Wave 2 — for W5 (client) and the coordinator

* Contract (decision 2026-12-08): every SSR call of the Next.js server to the API sends
  `X-Visitor-IP: <visitor address>` and `X-SSR-Auth: <secret>`. Secret: env `SSR_FORWARD_SECRET`, else the trimmed
  content of the file named by `SSR_FORWARD_SECRET_FILE` (dev compose: `/ssr-secret/ssr-forward`, mounted
  read-only into the frontend; prod compose: the variable). Server-only code; never NEXT_PUBLIC_*; never from the
  browser. If the secret is missing, send neither header.
* `.env.example` / README / decisions.md blocks: `notes/W6.md`, "Wave 2".
* `apps/client/.env.example`: `SSR_FORWARD_SECRET=` (server-only, same value as the API's).
