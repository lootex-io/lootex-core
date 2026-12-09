# WF handoff (review-fixes-6): requests for files WF does not own

## H1 (required for lint) apps/server/.eslintrc.cjs: R8 exception moves to the one provider HTTP module
X12: Alchemy / Moralis / NFTScan no longer call HttpService themselves; every request goes through
`src/core/third-party-api/gateway/provider-fetch.ts` (`providerGet`). Lint now reports, as it should,
`provider-fetch.ts:47 No raw HTTP calls`. In the R8 exceptions block (the one whose comment starts
"R8 exceptions. The keyed NFT APIs call their own fixed host"), replace its `files` with:

```js
      files: [
        // review 6, X12: the one module through which the optional keyed NFT
        // APIs (Alchemy, Moralis, NFTScan) make requests (fixed / configured
        // hosts with an API key; never a contract-supplied URL)
        'src/core/third-party-api/gateway/provider-fetch.ts',
      ],
```
Optional tightening: in the next block (`files: ['src/core/third-party-api/moralis/moralis-nft-api.service.ts', 'src/common/safe-fetch/safe-fetch.ts']`) drop the moralis entry (it has no raw HTTP any more; keep it only if CHAIN_ID_LITERAL complains). Alchemy / NFTScan stay in the chain-table block. `provider-clients.spec.ts` (class-9 guard) fails on any `httpService.get(` / `firstValueFrom(` / `fetch(` / `axios.` in third-party-api outside provider-fetch.ts (rpc/ excluded).

## H2 (required for the unit suite) public-endpoints.spec.ts + test-support/handler-writes.spec.ts
X11: `@CacheOrQueue` (GET refreshes) queues through `enqueueUnique`, which REMOVES a completed / failed
job of the same id before adding (a kept failed job blocked its id for good). The static check now sees
`enqueueUnique -> job.remove` under 4 GETs (assets/:chain/:contract/:tokenId, collections/:slug,
explore/assets, explore/assets/test). It only touches `LootexQueue:<queue>:` keys, already declared by
`queueRefresh` (refresh-scopes.ts). Please add to `REFRESH_DELETES` in `src/public-endpoints.spec.ts`:

```ts
      {
        via: 'enqueueUnique',
        call: 'job.remove',
        why: 'review 6 X11: a refresh job of the same key that already completed or failed (kept by older queue options) is removed so it can never block that key; only LootexQueue:<queue>: keys, declared by queueRefresh',
      },
```
and in `src/test-support/handler-writes.spec.ts` ("follows method decorators: @CacheOrQueue adds a queue job"):

```ts
    expect(reach('decoratedQueue')).toEqual([
      expect.objectContaining({ kind: 'queue', name: 'remove' }),
      expect.objectContaining({ kind: 'queue', name: 'add' }),
    ]);
```
(test title could become "@CacheOrQueue frees a finished job id and adds a queue job").

## H2b (required for the unit suite) src/api/v3/explore/proxy/explore-queue.spec.ts line 34
Its fake queue has no `getJob`; CacheOrQueue now asks it first (enqueueUnique), the refresh is best effort
(caught + logged), so nothing is queued and "assets and assetsTest each refresh their own answer" fails.
Replace line 34 with:
```ts
      moduleRef: { get: async () => ({ count: async () => 0, getJob: async () => null, add: async (name: string) => queued.push(name) }) },
```

## H3 apps/server/configs/.env.example (third-party providers section + Redis)
* `MORAILS_URL` example is WRONG today: the code appends `api/v2.2/...`, so `https://deep-index.moralis.io/api/v2`
  gives `.../api/v2/api/v2.2/nft/...`. Replace the providers block lines with:
```
# MORAILS_URL=https://deep-index.moralis.io
# MORAILS_API_KEY=
# MORAILS_API_BACKUP_KEY=
# NFTSCAN_API_KEY=
# Optional: NFTScan base URL (default https://<chain>.nftscan.com; a proxy or a test server)
# NFTSCAN_URL=
```
* Under the Redis section (REDIS_HOST=...), compose-only knob:
```
# docker compose only: memory limit of the redis service (maxmemory, policy noeviction:
# nothing is evicted, a write past the limit fails). A size such as 256mb or 1gb.
# REDIS_MAXMEMORY=256mb
```

## H4 → WE: docker-compose.prod.yml redis (same as the normal profile, which WF changed)
In the prod `redis` service: environment `REDIS_MAXMEMORY: ${REDIS_MAXMEMORY:-512mb}` (size to the host;
512mb is a suggestion), and in its command, after `: > /tmp/redis.conf` and BEFORE the requirepass
printf (which must then append with `>>`, not `>`):
```sh
        case "$$REDIS_MAXMEMORY" in
          *[!0-9kmgbKMGB]*|'')
            echo 'redis: REDIS_MAXMEMORY must be a size such as 256mb or 1gb' >&2
            exit 1 ;;
        esac
        printf 'maxmemory %s\nmaxmemory-policy noeviction\n' "$$REDIS_MAXMEMORY" >> /tmp/redis.conf
```
Checked on redis:7-alpine with the normal profile's script: `config get maxmemory` 268435456, policy
noeviction; `REDIS_MAXMEMORY='bad;x'` refused (red/X19-redis-config-green.txt). prod-profile-check may want
to assert `maxmemory-policy noeviction`.

## H5 (optional, design for a later round; NOT needed for the bound) separate cache instance
If running out of the Redis limit should only cost cache hits (not refused lock / queue writes), split the
answer cache onto its own instance: `redis-cache` service (`maxmemory 128mb`, `maxmemory-policy allkeys-lru`,
`save ""`, `appendonly no`, same password handling), server config `CACHE_REDIS_HOST` / `CACHE_REDIS_PORT`
(default: REDIS_HOST / REDIS_PORT), and in `common/cache/cache.service.ts` route ONLY `getCache` / `setCache`
of answers to it, keeping `setIfAbsent`, `takeCache` (sign-in nonces), `redisClient()` (runExclusive locks),
`delCache` of locks and Bull on the main instance. This touches CacheService callers that use getCache/setCache
for coordination (CacheOrQueue's `:lock` key is harmless to evict; check `moralis_used_count`, `asset.controller`
keys) - hence not done this round. Do NOT use a volatile-* policy on the shared instance: runExclusive /
setIfAbsent locks and sign-in nonces carry TTLs and would be evictable.

## H6 (info) read-only-guard.installer.ts / BullQueueModule: the `BiruStore` queue has no producer and no consumer
It is still registered (WF set its default job options to UNIQUE_JOB_OPTIONS). Removing it needs
read-only-guard.installer.ts (not WF's) too; left as is.

## H7 (done by WF, per coordinator / WG H3) order.sync.service.ts uses `byteaTextSql('soa.token')`
(bound as `STARTED_TOKEN_SQL` for lint R7) instead of `convert_from(soa.token, 'utf8')`.

## Proposed decisions.md text
* **Redis memory (review 6, X19).** The one Redis instance runs with `maxmemory` (compose `REDIS_MAXMEMORY`,
  default 256mb dev) and `maxmemory-policy noeviction`. Nothing is evicted: job locks (runExclusive,
  setIfAbsent), sign-in nonces and Bull queues share the instance with cached answers, and the locks and nonces
  carry TTLs, so a volatile-* policy could evict a lock (two replicas running one job) and allkeys-* could
  evict queued jobs. Cached answers always carry a TTL (CacheOrQueue / WaitAndCache / CacheService default) and
  expire by themselves. At the limit a write fails loudly; a GET with a cached answer still answers (the refresh
  is best effort). A separate evictable cache instance is the next step if that failure mode is too coarse.
* **Queue jobs with a fixed id (review 6, X11).** Every job queued under a fixed job id goes through
  `enqueueUnique` and is removed when it completes or fails; a failed job never blocks later jobs of its key.
  A best-order recompute requested while one runs is queued again once that one settles, whether it completed
  or failed.
* **Started orders (review 6, X9).** The started-orders cursor is bounded by the database clock read in the
  same statement as the offerable filter; the API host's clock is not used.
* **Optional NFT data providers (review 6, X12).** Alchemy, Moralis, NFTScan stay optional; each is unit-tested
  against a fake HTTP server; a failure is an error naming provider + HTTP status (never null, never the key);
  an unsupported chain is the error "<provider> does not serve chain <id>"; `nftLimit` counts NFTs.

## Proposed README text
EN (section on configuration / optional providers, and on Redis):
> **Optional NFT data providers.** Alchemy (`ALCHEMY_API_KEY`), Moralis (`MORAILS_URL=https://deep-index.moralis.io`,
> `MORAILS_API_KEY`, optional `MORAILS_API_BACKUP_KEY`) and NFTScan (`NFTSCAN_API_KEY`, optional `NFTSCAN_URL`)
> only speed up bulk NFT lookups on the chains they serve. Without a key nothing is called and the server reads
> the chain directly. A provider failure is logged with the provider name and HTTP status only; the key never
> appears in logs or Redis key names.
>
> **Redis memory.** The compose `redis` service has a memory limit (`REDIS_MAXMEMORY`, default 256mb) and never
> evicts keys (locks and queued jobs must not disappear). Cached answers expire on their own; if the limit is
> reached, writes fail and are logged, and pages with a cached answer keep working. Raise the limit for larger
> catalogs.

中文：
> **選用的 NFT 資料供應商。** Alchemy（`ALCHEMY_API_KEY`）、Moralis（`MORAILS_URL=https://deep-index.moralis.io`、
> `MORAILS_API_KEY`、選填 `MORAILS_API_BACKUP_KEY`）與 NFTScan（`NFTSCAN_API_KEY`、選填 `NFTSCAN_URL`）只用來加快
> 其支援鏈上的大量 NFT 查詢。沒有設定金鑰時完全不會呼叫，伺服器直接讀鏈。供應商出錯時日誌只記供應商名稱與 HTTP
> 狀態碼；金鑰不會出現在日誌或 Redis 的 key 名稱中。
>
> **Redis 記憶體。** compose 的 `redis` 服務設有記憶體上限（`REDIS_MAXMEMORY`，預設 256mb），且永不淘汰任何 key
> （鎖與佇列中的工作不能消失）。快取的回應會自行過期；若達到上限，寫入會失敗並記錄在日誌，已有快取回應的頁面
> 仍可正常回應。商品目錄較大時請調高上限。
