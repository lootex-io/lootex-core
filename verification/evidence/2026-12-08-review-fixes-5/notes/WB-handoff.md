# WB handoff requests

## H1 (needed: the server suite has one red test until applied) — apps/server/src/core/exception/all-exception.filter.spec.ts
Why: V2 asks for ONE redaction per line. The exception filter no longer cuts URLs itself (it clips; the logger's sink redacts the final line). The test "logs the detail with every URL cut down to scheme://host" spies `Logger.prototype.error` and so sees the text BEFORE the logger redacts it.
Change, in that test only:
- add `import { redactText } from '@/core/log/redact';`
- replace `const logged = lines.join('\n');` (in "logs the detail with every URL cut down to scheme://host") with
  `const logged = redactText(lines.join('\n')); // the logger's sink redacts the line once (review 5, V2)`
- optionally rename the test to "logs the detail; the logger's redaction cuts every RPC URL to scheme://host".
The `urlsToHost` unit test in the same file ("urlsToHost strips userinfo, path, query and fragment") still passes unchanged (RPC hosts and non-web schemes keep host only).

## H2 (recommended, V2 class) — apps/server/src/common/utils/poller-retry.ts ~202
`redactUrls` = `redactText(text).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\]},\\]+/gi, '<url>')` re-introduces the quadratic URL pattern (V2) on error text (used by order.controller.ts, order.service.ts, order-shape-sweep.service.ts). Replace with the linear scanner:
```ts
import { mapUrls, redactText } from '@/core/log/redact';
export const redactUrls = (text: string): string => mapUrls(redactText(text), () => '<url>');
```
(`mapUrls` finds exactly what that regex found, in linear time; covered by core/log/v2-redact-linear-time.spec.ts.)

## H3 (recommended, same class, not my file) — apps/server/src/core/exception/redact.ts
`publicMessage` uses the same quadratic URL_PATTERN (`text.replace(URL_PATTERN, '<url>')`) but only after the `length > 600` check, so input is ≤ 600 chars: bounded, measured linear-enough in gap2-linear-time.spec.ts. For uniformity it could become `mapUrls(text, () => '<url>')`; and the first UPSTREAM_PATTERNS entry (`\b(SELECT|…)\b[\s\S]*\b(FROM|…)\b`) is quadratic in general — only safe because `looksUpstream` callers pass ≤ 600 chars. Suggest a comment there saying so (or cap inside looksUpstream).

## H4 (advisory, WG) — apps/server/src/core/order-shape/order-shape.ts and the client mirror
Measured linear (gap2 tests added next to them: server via common/validators/gap2-linear-time.spec.ts, client sdk/order/order-shape.gap2-linear-time.test.ts). One note only: the `malformed order: ${error.message}` reason can echo a whole field (V8's "Cannot convert <value> to a BigInt"), up to the 16 KB body-string bound. The filter's publicMessage replaces any message > 600 chars by the reason phrase, so nothing long reaches a client; WG may still want to clip the reason (e.g. 200 chars) at the source.

## H5 (decisions.md / README, optional)
No product question. If the coordinator keeps a list of env/limits: request body limit lowered 1 MB -> 256 KB (main.ts, REQUEST_BOUNDS.bodyBytes); all request bounds are documented in verification/public-endpoints.md "Request size bounds".
