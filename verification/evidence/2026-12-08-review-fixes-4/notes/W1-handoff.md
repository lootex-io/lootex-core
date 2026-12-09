# W1 handoff requests (error disclosure and logging: U16, U20, U21, B1)

## H1 — apps/server/src/main.ts (W6): the API process's own pre-logger / crash output
Why: U21. The pollers' entry points now do this (src/event-poller.ts, src/event-poller-nft-transfer.ts); the API is the third process.
Change, in `bootstrap()` / module top:
1. `import { RedactingConsoleLogger, installProcessErrorRedaction, redactedErrorText } from '@/core/log/process-logging';`
2. at module top (after the configuration import): `installProcessErrorRedaction('backend-api');`
3. `NestFactory.create<NestExpressApplication>(ServerModule, { bufferLogs: true, logger: new RedactingConsoleLogger() })`
   (logs buffered while the app is created are flushed to this logger when creation fails; Nest's default printed them unredacted)
4. the bootstrap catch: `` `API failed to start: ${redactedErrorText(err)}` `` instead of `urlsToHost(String(err?.stack ?? err))`, and drop the `urlsToHost` import.
Test: covered by apps/server/src/core/log/u21-log-redaction.spec.ts for the redactor; the boot path itself has no unit test (same as the pollers').

## H2 — apps/server/src/common/utils/poller-retry.ts (owner: coordinator / pollers): one redactor
Why: U21 asks for one redactor. `redactUrls` replaces URLs with `<url>` but not secret values or `apikey=` parameters.
Change: `export const redactUrls = (text: string): string => redactText(text).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\]},\\]+/gi, '<url>');`
with `import { redactText } from '@/core/log/redact';` (dead-letter text keeps `<url>`, and additionally loses configured secrets and key parameters). Callers unchanged (order.controller.ts, order.service.ts, order-shape-sweep.service.ts, poller-retry.ts itself). Existing tests on `<url>` keep passing.

## H3 — apps/server/src/common/utils/simple.util.ts (owner: coordinator): `SimpleException.fail` must not have `debug`
Why: U1 / new lint rule (eslint/error-disclosure.cjs, "No `debug` field") — lint currently fails on simple.util.ts:47 and :55.
Change: remove the `debug` parameter and field: `static fail(params?: { statusCode?: string; message?: string; httpStatus?: HttpStatus })` and build `new HttpException({ statusCode, message }, httpStatus)`; fix the doc comment (`throw SimpleException.fail({ message: '…' })`).

## H4 — apps/server/src/api/v3/order/order.service.ts:595 (W2)
Why: same lint rule; `throw SimpleException.fail({ debug: 'order price is 0' })` — the text never reached the client (the global filter drops `debug`) but the pattern is the U1 one.
Change: `throw new HttpException('order price is 0', HttpStatus.BAD_REQUEST);` (the client then sees the reason; if the old opaque `LT0961` code must stay, `SimpleException.fail({ message: 'LT0961' })` and log the reason with this.logger.warn).

## H5 — apps/server/src/scripts/backfill_smart.ts (owner: coordinator)
Why: the only Nest bootstrap that never calls `app.useLogger(app.get(AppLogger))`: its Nest `Logger` lines go to Nest's console logger, unredacted.
Change: `NestFactory.createApplicationContext(AppModule, { bufferLogs: true, logger: new RedactingConsoleLogger() })` then `app.useLogger(app.get(AppLogger))`.

## H6 — e2e/browser (W5): browser flows are outside the response guard
Why: B1. The vitest suite's fetch is hooked (e2e/helpers/response-guard.ts); Playwright's page requests are not.
(response-guard.ts no longer imports vitest — W5 H1 applied — so Playwright can import it.)
Change: in the browser fixture, `page.on('response', async (r) => { if (r.url().startsWith(API_URL)) problems.push(...answerProblems(await r.text(), r.headers()['content-type'])) })` with `answerProblems` imported from `../helpers/response-guard`. Fail the test when `problems` is non-empty in afterEach.

## H7 — docker-compose.e2e.yml (coordinator; product/ops question first): currency price feed is not exercised by e2e 23
Why: U21 brief lists the price feed among the paths to force. It reads Ethereum mainnet (PRICE_FEED_RPC_URL, default public RPCs) on a 5-minute cron, not through the rpc-proxy, so the e2e can not fail it. Its error shape (ethers v5 StaticJsonRpcProvider) is covered by the unit test. Pointing PRICE_FEED_RPC_URL at the proxy would make the e2e price feed fail always (no Chainlink feeds on the Soneium fork) — not done; decide whether that is acceptable.

## Remaining console.* in files I do not own
None that are code: only commented-out `// console.log` lines in core/dao/order-dao.ts:101,110 (W2) and api/v3/explore/explore.service.ts:871,879 (W3). `isValidateSeaportOrdersSignature`'s console.error (U20) is already gone from the tree (W2). The no-console rule passes on the tree as of my last lint run.
