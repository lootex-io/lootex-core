# WB handoff (review-fixes-6: X1, X10, X14)

## H1 — operator scripts that build a Nest context (not owned by WB)

Process entry points that call NestFactory (grep `NestFactory|bootstrap(` in apps/server/src):

| file | kind | self-test wired |
|---|---|---|
| src/main.ts | API process | yes (WB) |
| src/event-poller.ts | Seaport poller | yes (WB) |
| src/event-poller-nft-transfer.ts | NFT transfer poller | yes (WB) |
| src/scripts/backfill_smart.ts | operator script, `createApplicationContext` | NO — request below |
| src/scripts/audit-contract-standards.ts | operator script, `createApplicationContext` | NO — request below |
| src/core/log/process-logging.ts | only mentions NestFactory in a comment | n/a |

The guard `core/log/redaction-self-test.spec.ts` covers the top-level `src/*.ts` files that call
`NestFactory.create` (the three processes). Request for the owner of `src/scripts/`:

* `src/scripts/backfill_smart.ts`, first line of `bootstrap()`:
  ```ts
  import { enforceRedactionSelfTest } from '@/core/log/redaction-self-test';
  import { redactedErrorText } from '@/core/log/process-logging';
  ...
  async function bootstrap() {
    enforceRedactionSelfTest('backfill');
  ```
  and its catch (line ~483) prints `err?.stack ?? err` unredacted — replace by
  `` `backfill failed to start: ${redactedErrorText(err)}` ``.
* `src/scripts/audit-contract-standards.ts`: the same `enforceRedactionSelfTest('audit-contract-standards');`
  before `NestFactory.createApplicationContext`.
  Optional: extend the guard's file list in `redaction-self-test.spec.ts` to `src/scripts/*.ts` once wired (WB can do that; tell WB).

## H2 — configs/.env.example (coordinator / owner)

Add near the secrets block (after `SSR_FORWARD_SECRET` / before the RPC URLs):

```
# Log redaction (review 6, X1): every variable named like a secret (…_KEY,
# …_SECRET, …_PASSWORD, …_TOKEN, …_URL, …RPC_URL…) is redacted from every log
# line, whole. Only CHAIN_RPC_URL_MAIN / _BACKUP / _EVENT_POLLER and
# PRICE_FEED_RPC_URL are comma-separated URL lists; any other value is one
# secret, commas included. Each process checks at start that its secrets are
# redacted (canaries through the real logger): with NODE_ENV=production it
# refuses to start when one is not, or when a secret value is shorter than
# 8 characters (it could not be redacted without mangling ordinary words).
```

## H3 — README.md (EN), section on logging / configuration

> **Secrets never reach the logs.** Every server process redacts each line once, at the logger's
> destination: URLs lose user info, query and key-like path segments; credential fields
> (`password`, `authorization`, `privateKey`, …) lose their whole value — a non-string JSON value
> becomes the string `"<redacted>"`, so a JSON log line stays valid JSON; JWTs, `Bearer` tokens and
> PEM private keys are removed anywhere; and every configured secret value (every variable named
> like a key, secret, password, token or service URL) is removed as written, JSON-escaped and
> URL-encoded. Class instances (database rows, DTOs, errors with extra fields) are shaped like
> plain objects before they are logged. At start each process sends canaries built from each of
> its own secrets through the real logger; with `NODE_ENV=production` it refuses to start when a
> canary survives, the secret list cannot be loaded, or a secret is shorter than 8 characters
> (development prints a loud warning instead). The message names the variable, never its value.

## H3 — README.CHINESE.md（中文）

> **機密不會進入日誌。** 每個伺服器程序在 logger 的輸出端對每一行只做一次遮蔽：URL 去掉使用者資訊、
> 查詢字串與像金鑰的路徑段；憑證欄位（`password`、`authorization`、`privateKey` 等）整個值被遮蔽——
> 非字串的 JSON 值會變成字串 `"<redacted>"`，所以 JSON 日誌行仍是合法 JSON；JWT、`Bearer` token 與
> PEM 私鑰在任何位置都會被移除；每個設定中的機密值（名稱像金鑰、secret、密碼、token 或服務 URL 的
> 環境變數）不論原樣、JSON 跳脫或 URL 編碼都會被移除。類別實例（資料庫列、DTO、帶額外欄位的錯誤）
> 在寫入日誌前會被當成一般物件處理。每個程序啟動時會用自己的每個機密組出「金絲雀」字串，送過真正的
> logger 路徑；`NODE_ENV=production` 時只要有金絲雀存活、機密清單無法載入、或某個機密短於 8 個字元，
> 程序就拒絕啟動（開發模式則印出醒目的警告）。訊息只寫變數名稱，絕不寫出值。

## H4 — verification/decisions.md (coordinator), proposed text

> **2026-12-08 (review 6, X1 / X10) — log redaction fails closed.** The secret list of the log
> redactor can never be silently empty or partial: a value that cannot be percent-decoded is kept
> raw (and the decoded form added when it differs); a variable that cannot be parsed is listed
> whole and reported; only `CHAIN_RPC_URL_MAIN`, `CHAIN_RPC_URL_BACKUP`,
> `CHAIN_RPC_URL_EVENT_POLLER` and `PRICE_FEED_RPC_URL` are comma-split (a guard test compares this
> list with what `chain.config.ts` reads as lists); a source that throws keeps the last good list
> and is retried, it is never cached as empty. Every server process runs a boot self-test
> (canaries from each configured secret through the real pino path and the console path);
> production refuses to start on a surviving canary, an unloadable list, or a secret value shorter
> than 8 characters; other modes warn. Engineering decision (security default), not a product
> question.
>
> **2026-12-08 (review 6, X14) — embedded IPv4.** An IPv6 address carrying an IPv4 address —
> IPv4-mapped `::ffff:0:0/96`, IPv4-translated `::ffff:0:0:0/96`, NAT64 well-known `64:ff9b::/96`,
> in any text form — is rate-limited as that IPv4 address. The local-use NAT64 prefix
> `64:ff9b:1::/48` and the deprecated IPv4-compatible form are not decoded (they count by /64).

## H5 — invariants (coordinator, optional)

Proposed line for verification/invariants.md (logging): "LOG-1: no configured secret value (as
written, JSON-escaped, URL-encoded) appears in any log line of any process; LOG-2: a valid JSON log
line stays valid JSON after redaction. Checked by core/log/x10-redaction-properties.spec.ts
(fast-check) and at boot by core/log/redaction-self-test.ts."

## H6 — FYI, not a request

* `*_SECRET_FILE` variables (paths such as `/secrets/jwt`) match the secret-name pattern and are
  redacted from logs as values (unchanged behaviour since round 4; over-redaction only).
* Round 5 H2 (`poller-retry.ts` `redactUrls` quadratic regex) — check whether it was applied.
