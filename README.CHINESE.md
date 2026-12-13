# Lootex Core

[English](./README.md)

一個自行託管、單鏈的 NFT 交易市集，擁有自己的訂單簿。使用者可以瀏覽白名單內的收藏集、上架、購買（也可一次購買多件，或購買 ERC-1155 上架中的部分數量）、出價與接受出價，以及取消訂單；伺服器會讓每筆訂單的狀態與鏈上保持一致。交易在 **Seaport 1.6** 上結算，路徑上沒有任何閉源合約。

執行期相依：已設定之鏈的 **PostgreSQL、Redis、一個 RPC 端點**，以及供媒體使用的公開 IPFS 閘道。除此之外，關鍵路徑上沒有其他東西；可選服務（需金鑰的 NFT 資料 API、圖片 CDN、USD 價格來源）可獨立運作。USD 價格來源留空時會使用公開 Ethereum RPC。

## 選擇部署網路

- **[Ethereum 主網 14 個精選專案](docs/ethereum.md)** 包含 Wrapped CryptoPunks、BAYC、Azuki、Fidenza、The Currency、Cool Cats、Invisible Friends 等。啟動後會掃描完整的 token ID 範圍，並持續追蹤轉帳。首頁依 OpenSea 24 小時成交量排序，顯示已收錄數、掃描進度與重試批次。藍勾代表本站白名單。背景索引只讀取鏈上資料。需要個別 NFT 的圖片與屬性時，在詳情頁點 **Hard Refresh**。
- **[Soneium](#快速開始)** 沿用原本的示範設定。
- **[本機測試鏈](e2e/README.md)** 可用測試資產演練交易。

每個部署只服務一條鏈。請用獨立的 Compose 專案和資料庫，避免沿用其他鏈的資料。主網交易會動用真實資產，訂單簿從空白開始。

```bash
git clone https://github.com/lootex-io/lootex-core.git
cd lootex-core
docker compose -p lootex-ethereum -f docker-compose.yml -f docker-compose.ethereum.yml up -d
```

編譯後可開啟[收藏集頁面](http://localhost:3000/collections)。若同時執行兩套服務，請先依[部署說明](docs/ethereum.md)調整連接埠。Fidenza 僅限指定 ID 範圍內的單品交易，原生 CryptoPunks 不在白名單內。

## 目錄

- [快速開始](#快速開始)
- [執行內容](#執行內容)
- [設定參考](#設定參考)
- [費用、創作者費用、白名單](#費用創作者費用白名單)
- [訂單狀態架構](#訂單狀態架構)
- [維運注意事項](#維運注意事項)
- [更換鏈](#更換鏈)
- [開發與驗證](#開發與驗證)
- [專案結構](#專案結構)

## 快速開始

需要安裝 Docker 與 Compose v2。

```bash
cp apps/server/configs/.env.example apps/server/configs/.env   # defaults: Soneium mainnet, public RPC
docker compose up
```

這是**開發用**的 stack。第一次啟動會在容器內安裝相依套件並編譯伺服器（需數分鐘）；API 以 `NODE_ENV=development` 執行（開啟 Swagger），前端以 `next dev` 執行（頁面於第一次造訪時編譯），Postgres／Redis 在未設定 `POSTGRES_PASSWORD`／`REDIS_PASSWORD` 時使用開發用帳密 `lootexpassword`／無密碼。完成後：

- 前端：http://localhost:3000
- API：http://localhost:2999/api — Swagger UI：http://localhost:2999/api/doc
- NFT poller 會在背景匯入白名單內的收藏集（預設：某個 Soneium 收藏集的 token id 0–6665）；項目會隨匯入進度陸續出現。

開發 stack 的 JWT 與 cookie secret 會在第一次啟動時產生（`dev-secrets` 服務，各 64 個隨機字元，存放在 `dev_secrets` volume，經由 `JWT_SECRET_FILE`／`AUTH_COOKIE_SECRET_FILE` 讀取）；舊 `configs/.env` 中殘留的 `change-me-…` 值會被它們取代。明確設定的弱或預設 secret 只有在 API 僅能從本機連線時才會被接受：在 `NODE_ENV=production`、非 loopback 的 `BIND_ADDRESS`／`LISTEN_HOST`，或非 localhost 的 `PUBLIC_APP_URL`／`APP_URL` 下，API 會拒絕啟動（`apps/server/src/configuration/auth-secrets.ts`）。升級執行中的 stack 時請重建伺服器容器（`docker compose up -d`，而不是 `restart`），因為它們需要新的 `dev-secrets` volume 與變數；以舊 secret 簽發的登入會失效。

所有對外發布的連接埠都只監聽 `127.0.0.1`。`BIND_ADDRESS`（預設 `127.0.0.1`）可把 API 與前端的連接埠移到其他介面，例如 `BIND_ADDRESS=0.0.0.0`；Postgres 與 Redis 一律只在 `127.0.0.1`。主機連接埠可透過 `FRONTEND_HOST_PORT`、`API_HOST_PORT`、`POSTGRES_HOST_PORT`、`REDIS_HOST_PORT` 調整。瀏覽器若不是以 `localhost` 連到 API 或網站，請設定 `PUBLIC_API_BASE_URL`（例如 `https://example.com/api`）與 `PUBLIC_APP_URL`。這些 compose 變數從 shell 或 `docker compose --env-file <檔案>` 讀取，而不是從 `apps/server/configs/.env`。

前端容器不會拿到伺服器的 env 檔：一次性的 `frontend-config` 服務只從中複製公開的鏈設定（`CHAIN_ID`、`CHAIN_SHORT_NAME`、`CHAIN_EXPLORER_URL`、第一個 `CHAIN_SEAPORT_ADDRESS`、`APP_NAME`、`FRONTEND_RPC_URL`），前端也只掛載 `apps/client`。瀏覽器使用的 RPC 是 `FRONTEND_RPC_URL`（預設：該鏈的公開 RPC `https://rpc.soneium.org`；留空 = viem 內建的該 `CHAIN_ID` 公開 RPC；shell 中的值會覆蓋 env 檔），絕不會是 `CHAIN_RPC_URL_*`，因此後者可以含 API 金鑰。

### 正式環境

```bash
cp apps/server/configs/.env.example apps/server/configs/.env   # 鏈設定（正式環境強制 AUTH_LOCAL_COOKIE=false）
# secret：放在 checkout 之外、只有自己可讀（檔名不限）
umask 077; cat > /srv/marketplace/secrets <<EOF
JWT_SECRET=$(openssl rand -hex 32)
AUTH_COOKIE_SECRET=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
REDIS_PASSWORD=$(openssl rand -hex 24)
SSR_FORWARD_SECRET=$(openssl rand -hex 32)
PUBLIC_APP_URL=https://example.com
PUBLIC_API_BASE_URL=https://example.com/api
EOF
docker compose --env-file /srv/marketplace/secrets \
  -f docker-compose.yml -f docker-compose.prod.yml up -d
```

`docker-compose.prod.yml` 以 `NODE_ENV=production` 執行編譯後的伺服器（`node dist/main` 與兩個 poller）及前端（每次 `up` 由一次性的 `frontend-build` 服務建置一次，再由 `next start` 提供）（沒有 Swagger UI，`/api/doc` 回 404），且不在主機上發布 Postgres 與 Redis。除非 `JWT_SECRET`、`AUTH_COOKIE_SECRET`、`SSR_FORWARD_SECRET`（各 32 字元以上，三者彼此不同）、`POSTGRES_PASSWORD` 與 `REDIS_PASSWORD`（16 字元以上）都設為非預設值（`change-me…` 之類的預設值不分大小寫一律拒絕），否則拒絕啟動：`prod-check` 服務會指出有問題的變數名稱，其他服務都不會啟動。`REDIS_PASSWORD` 不得包含雙引號、反斜線或換行等控制字元（它會寫進 `redis.conf`；redis 服務與 prod-check 都會拒絕）；`openssl rand -hex 24` 產生的值沒問題。`SSR_FORWARD_SECRET` 由同一個變數傳給 API、兩個 poller 與前端的執行期環境（絕不傳給 `frontend-build`，因此不會被編進 bundle）。API 信任一層反向代理（`THROTTLER_TRUST_PROXY=1`，可由 shell 或 `--env-file` 覆蓋；CDN 加一層代理時設為 2）。以此方式提供的值會覆蓋 `apps/server/configs/.env` 中的值。`POSTGRES_PASSWORD` 只在建立資料庫 volume 時套用。API 與前端仍只監聽 `127.0.0.1`：請在前面放一個 TLS 反向代理（`/api` → 連接埠 2999，其餘 → 連接埠 3000）。`NEXT_PUBLIC_*` 由 `frontend-build` 編進前端，因此修改鏈設定或 `FRONTEND_RPC_URL` 後請再執行一次 `up -d`（只 `restart frontend` 會沿用舊的建置）。正式環境中 API、兩個 poller 與前端都以非特權的 `node` 使用者執行，以唯讀方式掛載 checkout，絕不讀取開發 stack 產生的 secret 檔，`backend-api`／`frontend` 有健康檢查（`/api/v3`、`/`）。Redis 從容器內的設定檔讀取密碼，而非命令列。已知但未變更：映像檔以 tag 拉取、未以 digest 固定；`migrate` 第一次執行時以 `go install …@v3.18.0` 安裝 goose（以 Go checksum 資料庫驗證，`GOSUMDB` 明確設定）；以環境變數傳入的 secret 對能執行 `docker inspect` 的人可見。

**正式環境不沿用任何開發預設（第六輪審查 X13）。** `apps/server/configs/.env.example` 裡是開發預設，正式環境的 compose 也會載入它，所以 `docker-compose.prod.yml` 會覆寫在正式環境沒有意義的值（`AUTH_LOCAL_COOKIE=false`，`APP_URL` 取自現在必填的 `PUBLIC_APP_URL`）；而且在 `NODE_ENV=production` 下，只要遇到 `AUTH_LOCAL_COOKIE=true`、非 loopback 的 http `APP_URL`／`API_PUBLIC_URL`／`CORS_ORIGINS` 項目、`THROTTLER_TRUST_PROXY=true`，或拼錯的 `ORDER_SHAPE_SWEEP`／`ORDER_SHAPE_SWEEP_MAX_SHARE`，每個伺服器程序都拒絕啟動（`configuration/production-settings.ts`）。前端與 API 在兄弟子網域（`app.example.com` + `api.example.com`）時必須設定 `AUTH_COOKIE_SAMESITE`（`example.com` 是你自己的網域就用 `lax`）。正式環境每個服務的實際環境變數列在 `scripts/prod-profile/expected-env.tsv`；在 `docker-compose.yml`、`docker-compose.prod.yml` 或 `.env.example` 新增或修改變數，會讓 `prod-config` 階段失敗（quick 模式也會執行，不啟動容器：`PRODCHECK_ONLY=config scripts/prod-profile-check.sh`），直到表格寫明正式環境拿到什麼值。Redis 以同一映像檔跑兩個實例（同一個相依、兩種角色；見維運說明「Redis：兩種角色」）：`redis` 是狀態儲存，以 `REDIS_MAXMEMORY`（正式環境預設 256mb，明寫在 `docker-compose.prod.yml`）限制記憶體、策略為 `noeviction`；`redis-cache` 是快取儲存，以 `REDIS_CACHE_MAXMEMORY`（預設 128mb）限制、策略為 `allkeys-lru`、不持久化。正式環境設定不會建立開發用的 secret 產生器 `dev-secrets`。

`scripts/prod-profile-check.sh`（`pnpm verify` 的 `prod-profile` 階段；`--quick` 與 `--no-prod` 會略過）會以 compose 專案 `lootex-prodcheck`、連接埠 22999/23000、絕不寫入檔案的一次性 secret 啟動此設定並檢查（API 健康與一次讀取、`/api/doc` 404、拒絕預設 secret、`next start`、首頁 200、前端環境與 bundle 中沒有 secret、Postgres／Redis 未發布、checkout 唯讀、非 root 程序、前端重啟不重新建置、Redis 密碼不在命令列、prod-check 拒絕預設與格式錯誤的密碼及過短的 `SSR_FORWARD_SECRET`、API 與前端的 `SSR_FORWARD_SECRET` 相同、`THROTTLER_TRUST_PROXY=1`、未知路由回 404 並帶 `X-Correlation-Id` 且不回顯；第六輪：每個容器的實際環境（`docker inspect`）與預期表格比對、從一次真正的錢包登入讀出 session cookie 的屬性、以及上述的正式環境拒絕啟動），最後連同 volume 一併移除。

## 執行內容

`docker-compose.yml` 會啟動：

| 服務 | 用途 |
|---|---|
| `postgres` | 訂單簿、資產、帳號 |
| `redis` | 狀態儲存：工作鎖、登入挑戰、節流鎖、佇列、poller 的記錄（`noeviction`） |
| `redis-cache` | 快取儲存：只放快取的回應（`allkeys-lru`、不持久化）；同一個 Redis 的第二個實例 |
| `migrate` | 以 goose 套用 `db/migrations/*.sql`，之後結束 |
| `dev-secrets` | 將 JWT 與 cookie secret 產生一次到 `dev_secrets` volume，並將 SSR 轉送 secret 產生到它自己的 `ssr_forward_secret` volume（前端只掛載這一個），之後結束 |
| `deps`、`backend-build` | 安裝 workspace 並編譯伺服器一次，之後結束 |
| `backend-api` | NestJS API（`apps/server`，連接埠 2999） |
| `event-poller` | Seaport poller：已設定之 Seaport 的 `OrderFulfilled`、`OrderCancelled`、`CounterIncremented`、`OrderValidated` → 訂單狀態 |
| `event-poller-nft-transfer` | NFT poller：白名單收藏集的轉移 → 持有者、餘額，以及依賴它們的上架；啟動時匯入白名單的 token id 範圍 |
| `frontend-config` | 從伺服器 env 檔複製公開的鏈設定給前端，之後結束 |
| `frontend` | Next.js 用戶端（`apps/client`，連接埠 3000）；`next dev`，搭配 `docker-compose.prod.yml` 時為 `frontend-build` 產出的 `next start` |
| `prod-check` | 僅在 `docker-compose.prod.yml`：拒絕缺少、過短或為預設值的 secret |

不使用 Docker 時：執行 `pnpm install`，準備本機的 Postgres 與 Redis，以 goose 套用 migration，然後執行 `pnpm dev`（API 與前端），再加上 `pnpm --filter @lootex-core/server event-poller` 與 `... event-poller-nft-transfer`；用戶端讀取 `apps/client/.env.local`（範本：`apps/client/.env.example`）。

## 設定參考

所有伺服器設定都放在 `apps/server/configs/.env`（附註解的範本：`apps/server/configs/.env.example`）。在 Docker Compose 下，前端只從該檔案取用 `CHAIN_ID`、`CHAIN_SHORT_NAME`、`CHAIN_EXPLORER_URL`、第一個 `CHAIN_SEAPORT_ADDRESS`、`APP_NAME` 與 `FRONTEND_RPC_URL`。Compose 層級的變數（shell 或 `--env-file`）：`BIND_ADDRESS`、各 `*_HOST_PORT`、`PUBLIC_API_BASE_URL`、`PUBLIC_APP_URL`、`FRONTEND_RPC_URL`（覆蓋檔案中的值）、`POSTGRES_PASSWORD`、`REDIS_PASSWORD`，以及正式環境的 `JWT_SECRET`、`AUTH_COOKIE_SECRET`、`SSR_FORWARD_SECRET`、`THROTTLER_TRUST_PROXY`（正式環境預設 1；參見[正式環境](#正式環境)）。

| 群組 | 變數 | 備註 |
|---|---|---|
| 鏈 | `CHAIN_ID`、`CHAIN_NAME`、`CHAIN_SHORT_NAME`、`CHAIN_CURRENCY_SYMBOL`、`CHAIN_CURRENCY_DECIMALS`、`CHAIN_BLOCK_TIME_MS`、`CHAIN_EXPLORER_URL` | `CHAIN_NAME` 必須是 `apps/server/src/common/libs/libs.service.ts` 中 `Chain` enum 的某個 key |
| RPC | `CHAIN_RPC_URL_MAIN`、`CHAIN_RPC_URL_BACKUP`、`CHAIN_RPC_URL_EVENT_POLLER`（以逗號分隔，失敗時輪替）、`FRONTEND_RPC_URL` | 前三者僅伺服器使用，可含金鑰；`FRONTEND_RPC_URL`（瀏覽器 RPC，預設為該鏈的公開 RPC）對每位訪客都可見：此處請使用不含金鑰的端點 |
| 合約 | `CHAIN_SEAPORT_ADDRESS`、`CHAIN_SEAPORT_VERSION`（`1.6`）、`CHAIN_MULTICALL_ADDRESS` | 前端使用第一個 Seaport 位址進行交易 |
| 收藏集 | `NFT_POLLER_WHITELIST_<CHAIN_NAME>` | 參見[白名單](#費用創作者費用白名單) |
| poller | `EVENT_POLLER_START_BLOCK`、`EVENT_POLLER_CONFIRMATIONS`（5）、`EVENT_POLLER_MAX_CATCH_BLOCK_NUMBER`、`EVENT_POLLER_MAX_ATTEMPTS`（20）、`EVENT_POLLER_RETRY_MAX_BACKOFF_MS`（60000）、`EVENT_POLLER_STALL_ALERT_AFTER`（30）、`EVENT_POLLER_SIDE_MAX_PER_EVENT`（20）、`EVENT_POLLER_SIDE_EVENT_BUDGET_MS`（10000）、`EVENT_POLLER_SIDE_ROUND_BUDGET_MS`（120000）、`EVENT_POLLER_MAX_RUN_MS`（1200000） | `EVENT_POLLER_CONFIRMATIONS` 同時是落後鏈頭的區塊數，也是每個範圍第二次讀取的深度（範圍最終性）；`EVENT_POLLER_SIDE_*` 限制易手 token 的未成交上架在事件內重新推導的數量（其餘延後交給 `order-revalidate` 重試，第九輪）；參見[維運注意事項](#維運注意事項) |
| 訂單形狀檢查 | `ORDER_SHAPE_SWEEP`（`dry-run`／`enforce`，預設 `dry-run`）、`ORDER_SHAPE_SWEEP_MAX_SHARE`（0.05） | 兩種模式下未通過的訂單都會被隱藏；參見[維運注意事項](#維運注意事項)的「訂單形狀檢查」 |
| 費用 | `SERVICE_FEE_ADDRESS`、`SERVICE_FEE_RATE`（百分比，最多 2 位小數，0–100） | 留空或 0 = 不收市集費用；`2.555` 或 `1e-1` 之類的值會讓 API 在啟動時停止；費率大於 0 而 `SERVICE_FEE_ADDRESS` 不是可用的收款位址（零位址、不是位址、或市集合約）時也會停止 |
| 驗證 | `JWT_SECRET`、`JWT_ALGORITHM`、`JWT_EXPIRES_IN`（4h）、`AUTH_COOKIE_SECRET`、`AUTH_JWT_COOKIE_KEY`、`AUTH_LOCAL_COOKIE`、`AUTH_COOKIE_DOMAIN`、`APP_NAME`、`JWT_SECRET_FILE`、`AUTH_COOKIE_SECRET_FILE` | 非正式環境未設定時：自動產生（compose）或每個程序隨機（`pnpm dev`）；正式環境，以及 API 可從 loopback 以外連線時，拒絕弱值 |
| 監聽 | `LISTEN_HOST`（`.env.example`：127.0.0.1；compose：容器內 0.0.0.0）、`PUBLISHED_BIND_ADDRESS`（compose 由 `BIND_ADDRESS` 設定） | `LISTEN_HOST` 留空 = 所有介面，視為可從其他機器連線 |
| 來源 | `APP_URL`（預設 `http://localhost:3000`；Compose 下取自 `PUBLIC_APP_URL`）、`CORS_ORIGINS`（預設為 `APP_URL` 的 origin）、`API_PUBLIC_URL`（API 的公開網址；正式環境 compose 由 `PUBLIC_API_BASE_URL` 設定；正式環境必填）、`AUTH_COOKIE_SAMESITE`（`lax`／`none`；留空 = 自動推導） | `APP_URL` 必須是前端的公開網址：錢包登入訊息（EIP-4361）綁定其 host，只有允許的 origin 能使用登入 cookie。正式環境的 session cookie 在 `APP_URL` 與 `API_PUBLIC_URL` 同站時為 `SameSite=Lax`，跨站時為 `None`（+ `Secure`）（規則見 `.env.example`）；沒有 session 撤銷清單：session cookie 在過期前一直有效。第五輪審查（V12）：只有在確定同站時（同一 host，或一個 host 在另一個之下）才推導為 `SameSite=Lax`；兄弟子網域（`app.example.com` + `api.example.com`）無法在沒有 Public Suffix List 的情況下判斷，`AUTH_LOCAL_COOKIE=false` 的正式環境程序會拒絕啟動，直到 `AUTH_COOKIE_SAMESITE` 設為 `lax` 或 `none` |
| API | `PORT`、`EVENT_POLLER_PORT`、`EVENT_POLLER_NFT_PORT`、`THROTTLER_TTL`、`THROTTLER_LIMIT`、`THROTTLER_TRUST_PROXY`、`ORIGIN_GUARD_ALLOW_SAME_SITE`（預設關閉）、`SSR_FORWARD_SECRET`（`SSR_FORWARD_SECRET_FILE`）、`READ_ONLY_GUARD`（`throw`／`log`／`off`）、`OPERATOR_TOKEN`（維運檢視；未設定 = 404）、`ADMIN_WALLET` | `THROTTLER_TRUST_PROXY`：留空 = 不信任任何代理（忽略 X-Forwarded-For）；正式環境 compose 設為 1（一層 TLS 反向代理）；CDN 加一層代理時設為 2。`ORIGIN_GUARD_ALLOW_SAME_SITE=true` 讓沒有 Origin／Referer、帶 cookie 的寫入請求在 `Sec-Fetch-Site: same-site`（同站的兄弟子網域）時也能通過；預設只接受 `same-origin`。`SSR_FORWARD_SECRET`：與前端伺服器共用；設定後，伺服器端渲染的請求會依訪客分別限流；至少 32 字元，且不同於 JWT／cookie secret；正式環境必填。`READ_ONLY_GUARD`：`NODE_ENV` 為 development／test 時預設 `throw`，其他情況為 `off`。`IS_VERIFY_ORDER` 已不存在（訂單 hash 一律檢查） |
| 資料庫／快取 | `POSTGRES_*`、`REDIS_*`、`REDIS_CACHE_HOST`、`REDIS_CACHE_PORT` | 在 Compose 下由 `docker-compose.yml` 設定（密碼來自 compose 變數 `POSTGRES_PASSWORD`／`REDIS_PASSWORD`；開發有預設值，正式環境必填）。`REDIS_*` 是狀態儲存，`REDIS_CACHE_*` 是快取儲存（第二個 Redis，同一組密碼）；compose 層級的大小設定為 `REDIS_MAXMEMORY`（256mb）與 `REDIS_CACHE_MAXMEMORY`（128mb） |
| 可選 | `PRICE_FEED_RPC_URL`（Chainlink USD 價格，以太坊主網 RPC）、`ALCHEMY_API_KEY`、`MORAILS_API_KEY`、`NFTSCAN_API_KEY` | 價格來源留空時使用公開 RPC，其餘服務未設金鑰時停用 |

僅用戶端的設定（`apps/client/.env.example`）：`NEXT_PUBLIC_LOOTEX_API_BASE_URL`、`NEXT_PUBLIC_CHAIN_ID`（viem 認得的鏈）、`NEXT_PUBLIC_CHAIN_SHORT_NAME`、`NEXT_PUBLIC_RPC_URL`、`NEXT_PUBLIC_SEAPORT_ADDRESS`、`NEXT_PUBLIC_WRAPPED_NATIVE_ADDRESS`（在 viem 不認得其包裝代幣的鏈上為必填）、品牌設定（`NEXT_PUBLIC_APP_NAME`、`…_DESCRIPTION`、`…_URL`）、`NEXT_PUBLIC_IPFS_GATEWAY`、可選的圖片 CDN；僅伺服器端（絕不可加 `NEXT_PUBLIC_` 前綴）：`API_INTERNAL_BASE_URL`（Next.js 伺服器看到的 API 位址）與 `SSR_FORWARD_SECRET`（與 API 相同的值；未設定 = 不送訪客標頭）。前端從 `X-Forwarded-For` 最右邊的項目（否則 `X-Real-IP`）取得訪客位址，因此前端必須恰好位於一層反向代理之後，且不可被直接連線。前端讀取 `SSR_FORWARD_SECRET`，未設定時改讀 `SSR_FORWARD_SECRET_FILE` 所指的檔案（開發用 compose stack 會掛載一個自動產生的檔案）。

**機密不會進入日誌（第六輪審查 X1／X10）。** 每個伺服器程序在 logger 的輸出端對每一行只做一次遮蔽：URL 去掉使用者資訊、查詢字串與像金鑰的路徑段；憑證欄位（`password`、`authorization`、`privateKey` 等）整個值被遮蔽——非字串的 JSON 值會變成字串 `"<redacted>"`，所以 JSON 日誌行仍是合法 JSON；JWT、`Bearer` token 與 PEM 私鑰在任何位置都會被移除；每個設定中的機密值（名稱像金鑰、secret、密碼、token 或服務 URL 的環境變數）不論原樣、JSON 跳脫或 URL 編碼都會被移除。只有 `CHAIN_RPC_URL_MAIN`、`CHAIN_RPC_URL_BACKUP`、`CHAIN_RPC_URL_EVENT_POLLER` 與 `PRICE_FEED_RPC_URL` 是逗號分隔清單；其他值即使含逗號也視為一個機密。類別實例（資料庫列、DTO、帶額外欄位的錯誤）在寫入日誌前會被當成一般物件處理。每個程序（以及維運腳本）啟動時會用自己的每個機密組出「金絲雀」字串，送過真正的 logger 路徑；`NODE_ENV=production` 時只要有金絲雀存活、機密清單無法載入、或某個機密短於 8 個字元，程序就拒絕啟動（開發模式則印出醒目的警告）。訊息只寫變數名稱，絕不寫出值。

**選用的 NFT 資料供應商（第六輪審查 X12）。** Alchemy（`ALCHEMY_API_KEY`）、Moralis（`MORAILS_URL=https://deep-index.moralis.io`、`MORAILS_API_KEY`、選填 `MORAILS_API_BACKUP_KEY`）與 NFTScan（`NFTSCAN_API_KEY`、選填 `NFTSCAN_URL`）只用來加快其支援鏈上的大量 NFT 查詢。沒有設定金鑰時完全不會呼叫，伺服器直接讀鏈。所有請求都經過同一個模組（`core/third-party-api/gateway/provider-fetch.ts`）；供應商出錯時日誌只記供應商名稱與 HTTP 狀態碼；金鑰不會出現在日誌或 Redis 的 key 名稱中；不支援的鏈會得到錯誤「<provider> does not serve chain <id>」。

## 費用、創作者費用、白名單

- **市集費用。** 每筆銷售的 `SERVICE_FEE_RATE` 百分比會付給 `SERVICE_FEE_ADDRESS`。前端從 `GET api/v3/orders/platform-fee` 讀取此費率，並加進每筆新訂單；API 會拒絕未支付此費用的新上架與出價（以單件價格的比例無條件捨去後乘以數量，以整數基點運算）。費用百分比（此費用與創作者費用）最多 2 位小數，範圍 0–100。
- **費用收款人重疊。** 應付給訂單掛單者本人的費用不收取（不建立該項目；付「費用」給自己的出價會被拒絕）。同時應收市集費用與創作者費用的位址，收到兩者之和（各自捨入）並合併為一個項目。若費用在簽署與送出之間變更，API 回 400 並附 `fee-changed:` 原因，對話框會請掛單者重新檢視並再次簽署。
- **創作者費用。** 收藏集合約的擁有者（鏈上的 `owner()`）在收藏集頁面（「Creator fee」；錢包須先登入簽署）設定。之後該收藏集的每筆新訂單都必須以訂單的幣別，將此費用付給所選位址；未支付的訂單會被 API 拒絕。變更此設定會清除快取的收藏集與資產回應。每次變更都會不經快取地從鏈上讀取擁有者，且最多只能設定 10%。
- **收藏集地板價。** 以鏈的原生幣或其包裝代幣支付（ETH 與 WETH 視為同一單位）、狀態為 active、未過期且通過形狀檢查的最低價上架；以其他幣別支付的上架不列入。同一個定義（`apps/server/src/core/dao/floor-price.ts`）供地板價端點、收藏集頁面與交易看板使用。
- **依價格排序。** 上架依總價（買方支付的金額）排序，出價依賣方淨得（出價金額扣除訂單本身的費用項目）排序，API 與用戶端皆同。
- **訂單形狀。** API 只儲存、前端只成交前端自己建立的訂單形狀（`apps/server/src/core/order-shape/order-shape.ts`，逐位元組複製到 `apps/client/src/sdk/order/order-shape.ts`）：上架是一個 NFT 換一種幣別（原生幣或 `currency` 表中的幣別），付給賣方與費用收款人；出價是一種 ERC-20 換一個 NFT（一律是 `consideration[0]`），加上同一代幣的費用項目；收藏集出價相同，criteria 為 0。每個費用收款人都恰好收到其費用，項目依用戶端簽署的順序排列，每個數值都是 uint256，金額固定、沒有 zone 或 conduit，一次 `POST orders/bulk` 最多 50 筆（全部儲存或全部不儲存）。同一掛單者對同一個 NFT 最多 20 筆未成交上架、最多 20 筆未成交出價（收藏集出價則以收藏集計），超過時以 400 拒絕且不儲存任何訂單；ERC-1155 的多個單位請以「一筆帶數量的上架」掛出（可部分成交），而不是每個單位一筆（第九輪；未檢查已上架單位總和是否超過持有數量）。`counter` 是標準十進位寫法，`salt` 是 uint256（十進位或 `0x` + 十六進位），訂單 hash 一律檢查。最佳出價是讓賣方淨得最多者，而非總額最高者。API 每次啟動都會以相同規則檢查既有的未成交訂單；預設只回報並隱藏它們（`ORDER_SHAPE_SWEEP=dry-run`，日誌「order shape sweep DRY-RUN」），設為 `enforce` 時才會設為 invalidated（參見維運注意事項的「訂單形狀檢查」）。前端只在訂單與對話框所顯示的內容（合約、token id、數量、幣別、金額）一致時才成交，不一致時 SDK 會拒絕。購買、接受出價或建立出價時，授權該筆交易花費的 ERC-20，加上錢包在該代幣仍有效的出價所需金額，且絕不低於目前的授權額度（只有勾選「Approve unlimited」才是無上限）；若無法讀完所有未成交出價，對話框會先詢問再繼續。
- **白名單。** `NFT_POLLER_WHITELIST_<CHAIN_NAME>` 列出市集要索引的收藏集：`ADDRESS:START:END` 會在啟動時匯入該 token id 範圍並追蹤轉移；單純的 `ADDRESS` 則只追蹤轉移。設定白名單後，只會為這些合約建立資產資料列，且白名單內的收藏集不會因中繼資料失敗而被停用。

## 訂單狀態架構

訂單的狀態為 `active`、`unfunded`（有效，但掛單者目前缺少 NFT 數量、幣別或授權——條件改變後會再次開放）、`expired`、`disabled`（由掛單者停用）、`invalidated`（NFT 已離開掛單者）、`filled` 或 `cancelled`（欄位 `seaport_order.status`；舊的旗標 `is_fillable` / `is_cancelled` / `is_expired` 皆由它推導而來）。

- **單一寫入者。** `apps/server/src/core/order-state/` 是唯一會改變訂單狀態的程式碼：一張純粹的轉移表（`order-state.ts`）加上 `OrderStateService.transition`，即一條有條件的 `UPDATE … WHERE status IN
  (allowed sources)`。已關閉與最終狀態不會再離開。資料庫 trigger 與 CHECK constraint 會拒絕其他任何寫法，lint 也會拒絕在其他位置直接寫入。
- **事實來自鏈上。** 擁有權、餘額、成交與取消都從已設定的鏈與 Seaport 合約讀取，絕不採信請求內容；公開的同步路由只能寫入鏈上所述的內容。
- **規格。** 狀態圖 `verification/statechart-order.md`（擁有權：`statechart-asset-ownership.md`）、性質 `verification/invariants.md`、產品決策 `verification/decisions.md`、`specs/` 中的 TLA+ 模型（結果：`verification/tlc-findings.md`）。要變更語意時，請先改模型（參見 `AGENTS.md`）。

## 維運注意事項

- **Dead letter（毒藥事件）。** poller 無法套用的事件（RPC、資料庫或程式錯誤）會以退避方式重試（1 秒、2 秒、4 秒……上限為 `EVENT_POLLER_RETRY_MAX_BACKOFF_MS`），期間 poller 不會越過它繼續前進。失敗達 `EVENT_POLLER_MAX_ATTEMPTS` 次後，該事件會被**擱置**到資料表 `poller_dead_letter`，以 `PARKED` 記錄一次日誌，poller 繼續往下；在有人處理之前，該訂單（或持有者）的資料可能是過時的。列出它們：

  ```bash
  # 僅在 apps/server/configs/.env 設定了 OPERATOR_TOKEN 時可用（否則 404）
  curl -H "X-Operator-Token: $OPERATOR_TOKEN" \
    'http://localhost:2999/api/v3/orders/event-poller/dead-letters?status=parked'
  # or, with all columns:
  docker compose exec postgres psql -U lootex -d dex-mainnet -c \
    "SELECT id, poller, block_number, tx_hash, attempts, last_error FROM poller_dead_letter WHERE status = 'parked'"
  ```

  修正原因後，重新排入其中一筆；poller 會在下一輪套用它並標記為 `resolved`：

  ```bash
  docker compose exec postgres psql -U lootex -d dex-mainnet -c \
    "UPDATE poller_dead_letter SET status = 'retrying', attempts = 0, next_attempt_at = now() WHERE id = <id>"
  ```

  RPC 端點、網路或資料庫的失敗絕不會擱置事件（依錯誤發生處的錯誤型別判斷，而非訊息文字）：poller 會等待。連續 `EVENT_POLLER_STALL_ALERT_AFTER`（30）次這類失敗後，每次再失敗都會以 error 等級記錄 `STALLED`，dead-letter 列表中該事件顯示 `stalled: true`。請對 `STALLED` 與 `PARKED` 設定告警。
- **確認延遲。** `EVENT_POLLER_CONFIRMATIONS`（預設 5，產品負責人已於 2026-12-08 確認）讓 poller 落後鏈頭那麼多個區塊：在 2 秒出塊的 L2 上，銷售或取消約在交易後 10 秒反映。在那之前 `PUT orders/sync/:chainId/:txHash` 回答 `{ status: 'unconfirmed', confirmations, required }`；購買與接受出價的對話框顯示「Confirming on chain (n of 5 blocks)…」，取消流程顯示「Confirming the cancellation…」。可以調低它以加快更新（reorg／節點落後的邊際較小；`0` 跟隨鏈頭），在重組較深的鏈上則請調高。
- **poller 的範圍最終性（`poller_range_read`）。** 每個區塊範圍都與其最後一個區塊的 header 在同一個 JSON-RPC batch 中讀取，因此落後的節點不會被當成「沒有事件」。poller 讀到一個範圍後立即套用（`last_polled_block` = 讀取檢查點），並把讀到的結果記錄在 `poller_range_read`。等該範圍再深 `EVENT_POLLER_CONFIRMATIONS` 個區塊後會再讀一次：日誌相同 → 刪除該列（最終）；不同 → 讀取檢查點退回該範圍起點，重新讀取並套用該範圍，並記錄 ERROR「… on the second read」。這能抓到把一個 batch 拆到多個節點的負載平衡器。Seaport poller 的最終檢查點：

  ```sql
  SELECT p.chain_id, coalesce(min(r.from_block) - 1, p.last_polled_block) AS final_block
    FROM poller_progress p
    LEFT JOIN poller_range_read r
      ON r.poller = 'seaport' AND r.scope = p.chain_id::text AND r.from_block <= p.last_polled_block
   GROUP BY p.chain_id, p.last_polled_block;
  ```

  （NFT poller：`poller_progress_project`、`poller = 'nft-transfer'`、`scope = project_name`。）反覆出現 `STALLED … finality` 錯誤表示第二次讀取一直失敗：讀取檢查點照常前進，最終檢查點則等待。請勿手動刪除 `poller_range_read` 的資料列：缺少的列會被視為最終。**reorg 仍不會被復原：**已從日後被取代之區塊套用的成交或取消紀錄會保留。
- **錯誤回應。** 每個錯誤回應的格式都是 `{ statusCode, code, message, error?, correlationId }`，並帶 `X-Correlation-Id` 標頭（透過 CORS 對瀏覽器公開）。5xx 絕不附上原因；請在 API 日誌中以該 id 查詢：`docker compose logs backend-api | grep <id>`。該日誌行中的 URL 會被截成 scheme://host（URL 路徑中的 RPC 金鑰絕不會被記錄）。`message` 是我們自己的文字；若文字看起來像 SQL、堆疊、路徑、ethers dump 或 JS 執行期錯誤，則改為原因短語（「Bad Request」）；驗證錯誤保留其欄位清單；因費用變更而被拒的訂單保留其 `fee-changed:` 原因。
- **工作鎖。** 每個排程工作（cron、兩個 poller 的每一輪、啟動時的白名單範圍同步）都會在 Redis 取得 `job-lock:<name>`，帶隨機擁有者 token，每經過 TTL 的三分之一續期一次；只有持有者能延長或刪除它，因此多個副本不會同時執行同一個工作。失去鎖的執行會記錄 `job lock lost while running`，並在下一次檢查時停止。當機副本的鎖會在其 TTL 後消失（最長 30 分鐘，即每週／每月的 view 重新整理）。沒有 Redis 時鎖只在單一程序內有效（請只執行一個副本）。狀態儲存給不了鎖時（Redis 停止、已滿，或 2 秒內沒有回應），該輪會被略過：以 error 等級記錄 `job lock could not be taken ... this round did NOT run`，之後在 1 秒、2 秒、4 秒……（最多 60 秒）後再試，第一次成功取得鎖就重設。
- **Redis：兩種角色（第七輪審查 Y1）。** 兩者都是 `redis:7-alpine` 映像檔、使用同一個 `REDIS_PASSWORD`；伺服器讀取 `REDIS_HOST`／`REDIS_PORT`（狀態）與 `REDIS_CACHE_HOST`／`REDIS_CACHE_PORT`（快取；由 compose 設定）。

  | | `redis`（狀態儲存） | `redis-cache`（快取儲存） |
  |---|---|---|
  | 存放 | 工作鎖、登入挑戰、節流／匯入鎖、Bull 佇列、poller 的記錄（事件去重、計數） | 快取的回應（`@Cacheable`、資產／合集資訊、最佳訂單與計數快取、瀏覽去重） |
  | 記憶體 | `REDIS_MAXMEMORY`，預設 256mb，`noeviction`：從不淘汰任何鍵 | `REDIS_CACHE_MAXMEMORY`，預設 128mb，`allkeys-lru`，不持久化 |
  | 大小 | 依設計就很小：值 ≤ 16 KB（更大的會被拒絕並記錄）、每個鍵都有 TTL、佇列有上限（verification/public-endpoints.md「Redis memory」） | 由爬蟲要求的量決定，以上限為界；單一值 ≤ 512 KB、TTL ≤ 24 小時 |
  | 滿了 | 寫入失敗：登入回 503 並帶 `Retry-After: 5`，poller 該輪被略過並以 error 記錄（見工作鎖），不淘汰任何東西 | Redis 淘汰最久未用的回應；沒有任何東西失敗，那些回應會重新計算 |
  | 停止／沒有回應 | 需要它的請求在約 2 秒內回 503 並帶 `Retry-After`（絕不是 500，也絕不是「未知的挑戰」）；poller 各輪被略過並記錄，之後自行恢復 | 每次讀取都是未命中、每次寫入都被丟棄，立即發生（不排隊，指令逾時 300 ms）：回應直接來自資料庫；`response cache read failed` 每分鐘最多記錄一次 |

  兩者必須是不同的實例：`REDIS_CACHE_*` 指向狀態儲存時，回應快取會被關閉（啟動時記錄）；`REDIS_CACHE_HOST` 為空時也是關閉。狀態儲存依佇列與鎖的需求估算大小，快取儲存依想保持熱的回應量估算；以 `redis-cli -h redis info memory` 觀察 `used_memory` 與 `maxmemory`，快取另看 `info stats` 的 `evicted_keys`。狀態儲存滿了的恢復方式：提高 `REDIS_MAXMEMORY`（或 `CONFIG SET maxmemory`），並找出變大的東西（`redis-cli --bigkeys`）；寫入一恢復成功，伺服器就會自行恢復。
- **相依服務中斷時服務的行為（第八輪審查，A 類）。** 所有對外連線的 client 都在同一處建立（`apps/server/src/core/clients/`），有明確的逾時與有限次重試；基礎設施錯誤絕不會被轉成答案：一律回 503 並帶 `Retry-After`（poller 則重試該輪），絕不回 500、不回「找不到」、也絕不改變訂單狀態或最佳訂單指標。公開路由的行為由故障注入測試（`e2e/run.sh fault`，verify 的 `fault` 階段）對路由矩陣中每一條路由實測；上限寫在 `verification/public-endpoints.md`「Dependency outages」：
  - *狀態 Redis（`redis`）停止：* 登入與會寫入狀態的路由約 2 秒內回 503 + `Retry-After`；已快取的頁面立即由快取儲存回應（更新改為不等待地排入佇列）；其他讀取來自 Postgres（每個狀態指令 2 秒放棄）。poller 與排程工作略過該輪（error 日誌），恢復後自動追上。上限 5 秒。
  - *快取 Redis（`redis-cache`）停止：* 所有快取讀取立即視為未命中；頁面改由 Postgres／RPC 產生（較慢、內容相同）。上限 3 秒。
  - *RPC 失敗或不回應：* 一次鏈上讀取最多 12 秒（`@RpcCall`：2 次嘗試；各函式庫每個請求 10 秒）；必須讀鏈的路由回 503 + `Retry-After`，其餘由資料庫回應。poller 保留進度並於恢復後追上。上限 15 秒。
  - *RPC 落後（負載平衡後方有一台落後的節點）：* 決策固定在節點已有的區塊上讀取；讀不到時重試，之後回 503。POST orders、GET／PUT orders/sync 絕不會以低於 poller 已處理區塊的 head 做決定。上限 10 秒。
  - *Postgres：* 連線 5 秒、取得連線池連線 10 秒、單一查詢 30 秒（`POSTGRES_STATEMENT_TIMEOUT_MS`，0 = 關閉）；無法連線 = 503。
  - `GET /health` 會回 503 並指出是哪個相依中斷（Docker 與負載平衡器讀取它）。任何中斷結束後都不需要重新啟動。
- **啟動工作（start-up jobs，第八輪審查 Z5）。** API 每次啟動都把啟動步驟當成工作執行：`signed-item-order-repair`、`signed-order-hash-check`、`shape-sweep`（這三個依序）、`collection-offer-targets`、`quarantined-orders`、`counter-check`、`creator-fee-recipients`。工作若無法執行——別的副本持有鎖、已停止的程序留下的鎖尚未過期（最多 60 秒）、Redis 失敗、步驟失敗或尚有剩餘工作（被延後的訂單）——每 30 秒自動重試，不需要重新啟動。每次狀態變化都會記錄 `STARTUP_JOB <名稱> state=<pending|running|done|failed> attempt=<n> progress=<json> [reason=…]`：`reason=lock-held` 屬正常（info）；`reason=state-store-error`（error）表示狀態 Redis 沒有回應、該步驟「沒有」執行；`state=failed`（error）附帶錯誤內容。查詢狀態：帶 `X-Operator-Token` 呼叫 `GET /api/v3/operator/startup-jobs`（未設定 `OPERATOR_TOKEN` 時回 404），或 `SELECT name, state, attempts, progress, last_error, run_started_at, finished_at, runner FROM startup_job ORDER BY name;`。舊訂單的簽署項目順序搜尋若一再超時會被重試；5 次後記錄中出現 `STARTUP_JOB_ALERT signed-item-order-repair order=<hash>`（error），`SELECT * FROM order_signed_item_deferral WHERE alerted_at IS NOT NULL` 可列出；該訂單維持隱藏（不上架、不可成交），之後每次啟動再試一次。修復後的訂單會重新計算最佳訂單指標（Z9）。
- **GET 為唯讀（`READ_ONLY_GUARD`）。** 每個 GET handler 都宣告它會寫入什麼（`@ReadOnly()` 或 `@Refreshes('why', refreshScope(…))`）。在開發與測試環境中，API 會拒絕 GET 執行期間（包含它在背景啟動的工作）任何其他寫入並回 500；日誌行以 `READ_ONLY_GUARD` 開頭。正式環境預設為 `off`；設為 `log` 時只回報此類寫入而不拒絕。Bull job consumer 與 cron 不是請求，不受檢查。
- **限流與 SSR secret。** API 依連線端位址計算請求數；只有 `THROTTLER_TRUST_PROXY` 中的代理層才會採信其 X-Forwarded-For（留空 = 都不採信；正式環境 compose：1）。伺服器端渲染的頁面會送出 `X-Visitor-IP` 與 `X-SSR-Auth`；只有當 `X-SSR-Auth` 等於 API 的 `SSR_FORWARD_SECRET` 時，API 才把該請求算在訪客名下（否則兩個標頭都會被忽略）。請為 API 與前端設定相同的 secret，並一起輪替。
- **登出只會清除 cookie。** session JWT 在到期（`JWT_EXPIRES_IN`，預設 4 小時）前仍然有效；沒有撤銷清單。若這點重要，請縮短 `JWT_EXPIRES_IN`。
- **到期延遲。** 讀取路徑會立即依結束時間過濾；儲存的狀態會在約 30 秒內（cron）變為 `expired`。
- **出價。** 出價者花掉出價所用的幣別時，鏈上沒有對應事件；出價會在讀取該 token 的出價或其資產頁面時重新檢查。
- **NFT metadata 抓取。** tokenURI 由部署合約的人決定，所以伺服器只透過 `https:`（或經公開 gateway 的 `ipfs://`、`ar://`，或在本機解碼的 `data:` URI）抓取，只連公開位址（絕不連 loopback、私有網段、link-local／雲端 metadata 位址或 CGNAT，每次轉址都重新檢查），期限 10 秒、上限 2 MB（`apps/server/src/common/safe-fetch/`）。以純 `http:` 提供、或放在你自己內網主機上的 metadata 會被視為無法取得；請放到 IPFS 或公開的 `https:` URL。沒有可放寬此限制的設定。
- **儲存的連結。** 使用者儲存的連結（收藏集 banner、logo、精選圖片／影片、外部連結、帳號頭像）必須是 `https:`；圖片與影片欄位也可以是 `ipfs:`。不接受 `http:`、`mailto:`。此規則之前儲存的連結不會重新檢查；可用以下查詢找出：`SELECT id, slug FROM collections WHERE external_links::text ~* '"url": *"(http|mailto):'`。
- **訂單形狀檢查：如何閱讀 dry-run。** API 每次啟動都會以訂單形狀規則檢查既有的未成交訂單，並記錄「order shape sweep DRY-RUN (ORDER_SHAPE_SWEEP=enforce invalidates them): …」，內容包含數量、占未成交訂單的比例、依規則分類的數量，以及最多 20 個訂單 hash 與未通過的規則。不論哪種模式，這些訂單都會被標記為 `seaport_order.shape_failing`，並排除在地板價、最佳上架／出價與所有可成交訂單列表之外，因此即使在 dry-run 也不會被展示；之後再次通過的訂單會被取消標記。列出它們：`SELECT id, hash FROM seaport_order WHERE shape_failing AND status IN ('active', 'unfunded')`。在檢查存在之前儲存的訂單（沒有 `item_index`）只以保護成交方的規則判斷；既有訂單的費用金額永不重新檢查。`salt` 寫法不同（較短的十六進位）的舊訂單也會被標記。**何時啟用 enforce**（決策 27，產品負責人 2026-12-08：預設關閉，由維運者在部署時決定）：當樣本都是你不希望上架的訂單（抽查幾個 hash）、比例也符合預期時，設定 `ORDER_SHAPE_SWEEP=enforce` 並重啟 API；它會把這些訂單永久改為 `invalidated`，由掛單者重新上架。若鏈上未設定任何支援的幣別，或會讓超過 `ORDER_SHAPE_SWEEP_MAX_SHARE`（預設 0.05）的未成交訂單失效，enforce 不會做任何變更（日誌 `ABORTED`）。與此設定無關，每次啟動也會把目標不是本市集可匯入之 NFT 收藏集的未成交收藏集出價設為失效（只做一次；每筆一行警告；鏈上未回應的目標會保留，下次啟動再檢查）。
- **升級。** `docker compose up` 會重新執行 `migrate`，在伺服器啟動前將新的 migration 套用到既有的資料庫。
  - *第三輪審查（2026-12-08）的 migration。* `202612080010_collection_creator_fee_decimals.sql`（CHECK：創作者費用最多 2 位小數）；`202612080020_order_uint_text.sql`（將既有訂單的 counter 改寫為標準十進位，並對 counter 與 salt 加上 CHECK）。自第四輪審查起兩者都不會因既有資料列而停止，原本會讓它們停止的資料列改由下列 migration 處理；`202612080021_order_shape_failing.sql`（欄位 `seaport_order.shape_failing`）；`202612080030_poller_range_read.sql`（資料表 `poller_range_read`；在此之前的歷史視為最終）。**請在啟動新的 poller 映像檔之前套用 202612080030**：沒有這張表時每一輪都會失敗（`relation "poller_range_read" does not exist`），poller 會停止前進。Compose 的 `migrate` 會處理；另外執行 goose 的部署必須先執行它。
  - *第四輪審查（2026-12-08）的 migration：升級不再因使用者資料而中止。* 新約束拒絕的值若意義相同就正規化，否則將該列隔離，並記錄每一筆被變更的資料列。`202612080040_migration_quarantine.sql`（報告表 `migration_quarantine`）；`202612080041_collection_creator_fee_quarantine.sql`（創作者費用超過 2 位小數：在 0–10 之內就以四捨五入（半數捨去）到 2 位；其他情況，以及零位址／無效的收款位址，會停用該收藏集的創作者費用；CHECK：0–10、2 位小數、收款位址非零）；`202612080042_order_uint_quarantine.sql`（拼法不同的 counter／salt 改成標準形式，例如 `007` → `7`；不是 uint256 的值保留原文字，標記 `legacy_quarantined = true` 與 `shape_failing = true`——隱藏但仍會過期；之後驗證 CHECK）；`202612080043_address_canonical.sql`（所有位址欄位改為小寫，並以 CHECK `<table>_<column>_canonical` 維持；小寫後在唯一鍵上衝突的資料列：標準形式（否則最舊）的那列保留位址，其他列被標記；清單見 `verification/sql-inventory.md`）；`202612080044_legacy_schema_defaults.sql`（新收藏集預設為未驗證；`seaport_order_history.seller_inferred`）；`202612080050_poller_range_target.sql`（資料表 `poller_range_target`，**請在啟動新的 NFT poller 之前套用**，沒有它每一輪都會失敗）。**升級後請讀報告：** `SELECT * FROM migration_quarantine ORDER BY id;`（每列的舊值、新值與原因）。`legacy_quarantined = true` 的資料列保持原樣，不受標準形式 CHECK 約束；請手動修正後清除該旗標。`scripts/upgrade-test.sh`（`verify` 的一個階段）會在塞了這類資料列的拋棄式資料庫上預演整個升級。
  - *第五輪審查（2026-12-08）的 migration。* 請在 API 與 poller 停止時執行（compose 的 `migrate` 服務會在它們之前執行）。`202612080043_address_canonical.sql` 是**單一交易**：其 ALTER TABLE 會對 `contract`、`currency`、`collections`、`user_wallets`、`asset_as_eth_account`、`collection_trading_data`、`seaport_order`、`seaport_order_asset`、`seaport_order_history` 持有 ACCESS EXCLUSIVE 鎖直到提交（讀取會等待），並改寫每一筆位址不是小寫的資料列——對舊版程式寫入的資料而言就是每個訂單項目與活動紀錄。停機時間隨這些資料列數量增加（未在正式環境規模的資料庫上量測——請先在副本上計時）。它的 18 個 CHECK 以 NOT VALID 加入；`202612080052_address_checks_validate.sql` 在各自的短交易中逐一驗證（SHARE UPDATE EXCLUSIVE：讀寫可繼續；中斷後 `goose up` 會重試）。`202612080051_legacy_quarantine_review5.sql`：1–63 位的十六進位 salt 改為 32 位元組字（0x + 64 位，同一數值；報告為 `202612080051 salt normalised`）；被隔離的訂單一律隱藏（trigger）；執行過第四輪版本 0043 的資料庫會收斂到下述規則。`202612080070_order_sync_cursor.sql`（資料表 `order_sync_cursor`、索引 `seaport_order_start_time_id_index`）：每 30 秒的 order-sync 工作把「已開始訂單」的位置存在資料庫而非程序記憶體，停機期間開始的訂單仍會被排名；升級後的頭幾輪會把所有可成交訂單走過一次，每輪 500 筆；索引不以 CONCURRENTLY 建立（`seaport_order` 短暫寫入鎖）。**小寫後重複的資料列**（決策 50，orchestrator 預設，尚未經產品負責人確認）：`contract`、`currency`、`collections` 或 `user_wallets` 中兩列在小寫後為同一位址時，**最早建立**的那列保留位址（小寫），其他列標記 `legacy_quarantined`，永不自動合併；ETH 錢包的小寫位址若已是其他鏈族錢包的文字，則標記該 ETH 列（另一列不變）。應用程式從不寫入此旗標，儲存時也不會把這類資料列重新正規化。舊預設值 `owner_address = 'eth'` 改為 NULL，不產生報告列（一則 NOTICE 附數量）。**只因舊欄位預設值而「已驗證」的收藏集**（決策 51）：無法與 metadata 提供者確認過的收藏集區分，因此**不重設**。檢視與決定：`SELECT id, slug, chain_id, contract_address, created_at, updated_at FROM collections WHERE verified_collection ORDER BY created_at;`，再 `UPDATE collections SET verified_collection = false WHERE id IN (…);`。**現在會被拒絕的創作者費用收款位址**（決策 49：該鏈任何幣別合約）：既有設定不變，可用 `SELECT c.slug, c.creator_fee_address FROM collections c JOIN currency cu ON lower(convert_from(cu.address, 'utf8')) = lower(c.creator_fee_address) WHERE cu.deleted_at IS NULL;` 找出。**執行過已編輯 migration 舊版文字的資料庫**（決策 53）：202512180084、202612080010、202612080020（第四輪編輯）與 202612080043（第五輪編輯）在維護者的開發與 e2e 資料庫上執行過後才被修改；舊版文字在 `scripts/upgrade-test/applied-before-edit/`，升級測試的「edited migrations」分支證明這類資料庫在套用目前的 migration 後得到相同的 schema 與資料列。查詢某資料庫執行的是哪個版本：`SELECT version_id, tstamp FROM goose_db_version WHERE version_id IN (202512180084, 202612080010, 202612080020, 202612080043) ORDER BY 1;`——0084／0010／0020 在 2026-12-07 19:00 UTC 之前、0043 在 2026-12-07 21:36 UTC 之前套用者執行的是舊版。**設定：** 正式環境 compose 現在必須設定 `PUBLIC_API_BASE_URL`（原本會退回 localhost），並以 `--frozen-lockfile` 安裝相依套件；應用程式與 API 位於兄弟子網域的正式部署，升級前必須設定 `AUTH_COOKIE_SAMESITE=lax`（或 `none`），否則伺服器程序會拒絕啟動並說明原因；JSON body 上限為 256 KB。
  - *移除與變更的設定。* `IS_VERIFY_ORDER` 已移除（訂單 hash 一律檢查；請從 env 檔刪除它）。`THROTTLER_TRUST_PROXY` 留空時現在不信任任何代理（原本信任 loopback 與私有網段）：位於反向代理之後時請設定代理層數（正式環境 compose 設為 1）。`SERVICE_FEE_RATE` 超過 2 位小數時，API 現在會在啟動時停止。正式環境 compose 要求 `SSR_FORWARD_SECRET`。`AUTH_LOCAL_COOKIE=true` 在 `APP_URL` 為 https 時仍會設定 `Secure` cookie。
  - *本輪之前記錄的合約。* 現在只有透過 ERC-165 宣告 ERC-721／ERC-1155 的合約才會建立合約資料列；既有資料列不會重新檢查（舊的探測方式可能把 ERC-20 記成 NFT 合約）。請以唯讀腳本 `apps/server/src/scripts/audit-contract-standards.ts` 稽核（透過設定的 RPC 呼叫 ERC-165 `supportsInterface`，在 READ ONLY 交易中執行；不會自動執行；建置後：`node dist/scripts/audit-contract-standards.js [--all]`；用法見檔頭），它只回報不一致，不做任何變更。
  - *確認數。* `EVENT_POLLER_CONFIRMATIONS` 未設定或為空時預設為 5（第二輪審查之前為 0）；明確設為 `0` 則繼續跟隨鏈頭。參見上方「確認延遲」。
  - *改為 POST 的路由。* `api/v3/auth/web3/sign-out`、`api/v3/auth/challenge/get`、`api/v3/assets/fetch`、`api/v3/assets/syncCollection` 現在是 POST；任何 GET 都不再改變狀態，帶 cookie 的寫入請求需要允許的 `Origin`（或 `Sec-Fetch-Site: same-origin`；`same-site` 只在 `ORIGIN_GUARD_ALLOW_SAME_SITE=true` 時接受）。以 GET 呼叫它們的腳本必須改用 POST。`GET explore/assets_old` 已移除。
- **日誌不含機密。** 每個程序（API、兩個 poller、腳本）的每行日誌都經過 logger 內的同一個遮蔽器（`apps/server/src/core/log/redact.ts`）：網址只保留 scheme://host，移除設定中的機密值與 `key`／`apikey`／`token`／`secret` 參數，ethers／viem 錯誤物件內部亦同。伺服器程式碼不得使用 `console.*`（lint）。API 回應永遠不帶錯誤物件、`debug` 欄位、SQL、堆疊或 RPC 網址（lint，以及 e2e 回應檢查會檢查整個測試套件的每一個回應）。
- **匯入的 metadata 有上限。** 每個 token 最多儲存 200 個 trait，名稱與 trait 文字最多 256 字元，描述最多 10,000 字元；過長的網址會被捨棄。公開請求永遠不會暫停收藏集的匯入（只有 poller 自身的失敗會計數）。
- **未宣告的請求欄位會被拒絕。** 路由未宣告的 query 或 body 欄位一律回 400；布林 query 值必須是 `true`、`false`、`1` 或 `0`。
- **請求大小上限。** 在任何解析或驗證之前，API 以不回顯輸入的固定內容拒絕過大的請求：JSON body 超過 256 KB（413；原為 1 MB）、超過 10,000 個節點、巢狀超過 16 層、單一 key 超過 64 字元或字串超過 16 KB（400）；query string 超過 12 KB、query key 超過 128、值超過 4 KB 或超過 256 組（400）；單一標頭值超過 8 KB、標頭合計超過 16 KB 或超過 100 行（431）。完整表格：`verification/public-endpoints.md`「Request size bounds」。驗證訊息最多引用 key 的 40 個字元。
- **訂單重新推導失敗（`order-revalidate` dead letter）。** 轉移或成交讓 poller 重新推導該 token 的其他未成交上架時，每筆訂單各自處理；失敗者記錄在 `poller_dead_letter`（poller `order-revalidate`，key = 訂單 id），由每一輪 Seaport poller 重試，與其他事件一樣會 `STALLED`／擱置。事件本身照常套用，poller 繼續前進。被擱置者的重新排入方式同上。
- **每次啟動的檢查（第五輪審查）。** API 會把 migration 202612080042 因不可能的 counter 或 salt 而隔離的未成交訂單設為失效（日誌「quarantined orders …」），也會把儲存的 counter 高於掛單者鏈上 counter 的未成交訂單設為失效（日誌「counter check …」；若會讓超過 `ORDER_SHAPE_SWEEP_MAX_SHARE` 的未成交訂單失效則不做任何變更）。兩者皆可重複執行（決策 44、45）。

- **已簽訂單雜湊（啟動檢查，第六輪審查 X7）。** 在記錄項目位置（`item_index`，2026-12-07）之前存入的訂單，會在此版本第一次啟動時修復：伺服器逐一嘗試該訂單項目的排列順序，直到儲存的參數雜湊值等於儲存的訂單雜湊，並記錄該順序。找不到任何吻合順序（或儲存值不是 Seaport 能承載的訂單）的訂單會被列出；仍在開放狀態者會被作廢——除非會被作廢的訂單超過開放訂單的 `ORDER_SHAPE_SWEEP_MAX_SHARE`（此時一筆都不作廢，並記錄錯誤）。接著檢查每一筆開放訂單：儲存的參數必須雜湊為儲存的雜湊；`ORDER_SHAPE_SWEEP=dry-run`（預設）只回報，`enforce` 會作廢。結果：`SELECT outcome, count(*) FROM order_signed_item_repair GROUP BY 1;`，以及日誌中的「signed item order repair」／「signed order hash check」。
- **升級後第一次啟動：簽名項目順序修復（第七輪審查 Y2／Y5／Y7）。** 修復在每次啟動時於背景執行，同一時間只有一個副本在做（工作鎖）。訂單修好之前**不會顯示為可購買，也不會把成交參數交給買家**（訂單回應中 `seaportOrder: null`、`isFillable: false`）；可修復的掛單在修復到它時就會重新出現。請看 API 日誌這一行：

  ```
  signed item order repair: N order(s) without item_index looked at, M recovered from the order hash (R not in the order read),
  P not recoverable (Q open), D deferred to the next start; C open unrecoverable order(s) in the log, I invalidated
  ```

  - `M recovered`：已修好，重新上架。`R not in the order read`：資料庫中的項目順序與簽名時不同（這些訂單之前其實無法成交）。
  - `P not recoverable`：任何項目順序都算不出存下的 hash；其中仍開放的會被作廢（`I`）。若出現 **ABORTED (share limit)**，代表會被作廢的開放訂單超過 `ORDER_SHAPE_SWEEP_MAX_SHARE`：什麼都沒改，這些訂單保持開放但不顯示；請先查明原因再調高上限。
  - `C open unrecoverable order(s) in the log`：包含先前某次啟動已發現、但還沒來得及作廢（中途停止或中止）的訂單，這次會作廢（清單每次啟動都從 `order_signed_item_repair` 讀取，中途重啟不會遺漏）。
  - `D deferred`：搜尋超過每筆 30 秒上限的訂單；保持隱藏，下次啟動再找。搜尋先試儲存的順序，再只試相同項目之間的順序，過程中會讓出事件迴圈。
  - `signed item order repair: running on another replica (job lock held); skipped here`：多個 API 副本時屬正常（該副本這次也略過雜湊檢查與形狀檢查）。

  明細：`SELECT outcome, count(*) FROM order_signed_item_repair GROUP BY 1;` 以及
  `SELECT r.*, o.status FROM order_signed_item_repair r JOIN seaport_order o ON o.id = r.order_id WHERE r.outcome <> 'matched';`
- **最佳訂單指標（第七輪，migration 202612080095）。** `asset_extra.best_listing_order_id`、`best_offer_order_id` 與 `collections.best_collection_offer_order_id` 改為外鍵（ON DELETE SET NULL；刪除訂單時一併清除儲存的最佳價格）。migration 會先清除指向已刪除訂單的指標，並逐筆記在 `migration_quarantine`（`migration = '202612080095'`、`action = 'cleared'`）；下次重新計算時會再填回。
- **仍掛在被隔離重複列上的資料列（第六輪審查 X21）。** 兩筆 contract／currency／collection 在轉為小寫後是同一個地址時，升級會保留最早建立的那筆並標記其餘各筆；以 id 參照被標記列的資料（資產、訂單項目、特徵）仍掛在被標記列上。用 `SELECT * FROM legacy_quarantine_children;` 列出，若屬於保留列，請手動改指過去。

- **鏈上讀取固定在區塊上（第六輪審查 X2）。** 凡是決定訂單狀態的鏈上讀取（持有、餘額、授權、Seaport 狀態、counter），都只向已到達「該讀取必須有效的區塊」的 RPC 節點讀：事件所在區塊、poller 已存的最新進度、以及該訂單目前狀態所依據的區塊（`seaport_order.chain_read_block`）。落後的節點只會得到「稍後再試」，不會成為判決：poller 記錄後重試，`POST orders` 回 503，`GET orders/sync` 不改變訂單。counter 超前的等待時間（120 秒）以鏈上時間計算，從建立訂單時讀取 counter 的區塊起算（X17）；在記錄這個區塊之前存入的訂單，會在第一次發現其 counter 為當前值的重新推導時補上（第七輪）。
- **每次推導一個讀取工作階段；負載均衡的 RPC（第七輪 Y3／Y4／Y9）。** 推導一筆訂單狀態時只讀一次鏈頭（以帶抖動的退避重試，最多約 1 秒），所有讀取都固定在該區塊；還沒有該區塊的後端（「header not found」）會在同一區塊重試，revert 則立即視為合約的答覆。推導一筆上架需要 1 次 `eth_blockNumber` + 4 次 `eth_call`（原為 4 + 4）；一次上架的 `POST orders` 共 8 次 RPC 呼叫（原為 18）。`POST orders` 會在**儲存之前**推導訂單狀態，並以該狀態儲存（`active`，或掛單者尚未授權／付不起時為 `unfunded`）：不再有「儲存後重新推導失敗、訂單卻維持 `active`」的情況。拒絕或 `unfunded` 的判定，若有節點已有更新的區塊，會在更新的區塊再確認一次（掛單者自己剛送出的授權或購買，可能比落後後端回答的區塊更新）。在後端相差一個區塊的負載均衡端點之後，上架／出價／購買／接受／取消都不會出現 5xx（e2e 情境 31）。
- **poller 已存進度高於鏈頭（第七輪 Y6）。** 重新 fork 的開發鏈、未來的 `EVENT_POLLER_START_BLOCK` 或過時的 `poller_progress` 列，會讓 poller 無事可做。兩個 poller 都會在第一輪以及之後每 5 分鐘以 error 等級記錄（「the saved progress (block …) is ABOVE the chain head」），且不會自行移動進度。決定狀態的讀取在 2 分鐘內視為「節點落後」，之後以看過的最高鏈頭取代其中「已觀察進度」的部分（每次都以 error 記錄；事件所在區塊與訂單自己的上次讀取永不降低）。請修正進度列或起始區塊。
- **側面重新推導失敗（第六輪 X16／X18）。** 轉移／成交後無法重新推導的掛單記在 `poller_dead_letter`（poller `order-revalidate`），在每輪 Seaport poller 處理完事件範圍後重試（每輪最多 10 筆、30 秒；讀取逾時的合約會暫停 10 分鐘，日誌記為 "circuit breaker open"）。一旦 parked，該訂單即隱藏（不列為可成交），直到維運人員重新排入且重試成功：`UPDATE poller_dead_letter SET status = 'retrying', attempts = 0, next_attempt_at = now() WHERE poller = 'order-revalidate' AND event_key = '<order id>';`
- **被拒絕清單擋下的創作者版稅收款地址（第六輪審查，決策 58）。** API 每次啟動時，若某個 collection 儲存的版稅收款地址是 Seaport 合約、本鏈的任一幣種合約，或 collection 自己的合約（付到那裡的版稅會遺失），就關閉該 collection 的創作者版稅，寫一筆 `CreatorFee` 警告日誌，並列入：`SELECT row_id AS collection_id, old_value AS recipient, reason, created_at FROM migration_quarantine WHERE migration = 'api-start:creator-fee-recipient' ORDER BY id;` 版稅比例與地址仍保留；擁有者改設其他收款地址後可重新開啟（版稅開啟時 `PUT collections/:slug` 會拒絕原地址）。
- **遷移時原樣保留的資料列（`legacy_quarantined`，第六輪 X8）。** 查詢不再因它們失敗：所有對儲存值的轉型或解碼都經過 `apps/server/src/core/dao/castable.ts`（不是數字或地址的值讀成 NULL，被排除；守門測試 `castable.spec.ts`），而不是讓整條 SQL 出錯。不是數字的 NFT 特徵值也一樣。
- **被隔離的錢包不賦予任何權利（第九輪審查 S2，不變式 S57w）。** migration 標記為 `legacy_quarantined` 的 `user_wallets` 資料列（另一個帳號地址在小寫後的較晚重複列，或根本不是地址）就地址而言屬於另一個帳號：不能登入、指名它的 session 會被拒絕（401）、不給任何訂單／出價／收藏集權利，也不會顯示在該帳號上。伺服器只透過 `Wallet` model 的預設 scope 與 `ACTIVE_USER_WALLETS_SQL` 讀取錢包（`apps/server/src/model/entities/wallet.entity.ts`；守門測試 `wallet-quarantine.review9.spec.ts`）。營運者處理方式：先判斷該地址屬於哪個帳號；若屬於被隔離列的帳號，把保留列移過去（`UPDATE user_wallets SET account_id = … WHERE id = <保留列>`）；無論哪種情況都刪除被隔離列（`DELETE FROM user_wallets WHERE id = … AND legacy_quarantined`）。
- **API 行為變更（第六輪）。** 非擁有者帳號呼叫 `PUT collections/:slug` 回 **403**（決策 60）。列舉型查詢參數（`category`：listing/offer/auction/bundle/other；`offerType`：Normal/Collection/Specify；大小寫不拘）若不是其中之一，以及不是正整數的 `limit`，回 **400**（過去會被忽略或改用預設值）。所有列表端點都可省略 `page`／`limit`：預設 page 1、limit 20（決策 61）。`PUT orders/sync/:chainId/:txHash` 的 body 可省略，格式為 `{ type?: 'swap'|'sync', data?: { tokenIn, tokenOut, amountIn, amountOut } }`（字串，最多 80 字元），其他內容回 400。單一查詢參數值最長可與整個查詢字串相同（12 KB；原為 4 KB，會擋下約 31 個中日韓文字的特徵篩選）；collection 側欄最多接受 50 個特徵篩選（編碼後 10 KB），超過時會顯示訊息。
- **用戶端：路徑、網址狀態、接受出價（第六輪）。** 所有 API 路徑都由 `apiPath(...)` 以固定字詞與 `segment.<種類>(值)` 組成（`apps/client/src/sdk/api/path.ts`）：每個值（collection slug、鏈簡稱、地址、token id、chain id、交易雜湊）先依其格式檢查，再編碼成恰好一個路徑片段，因此訪客輸入的網址無法讓伺服器端渲染去請求其他 API 路由；`src/architecture.test.ts`（規則 h）禁止在 `sdk/api/endpoints/**` 以其他方式組路徑；不合法的路由值回 404。`?search=` 只保存訪客自己的篩選條件：頁面本身擁有的條件（collection 頁的 collection、鏈、帳號頁的錢包）最後套用，無法由網址改變。接受出價視窗交出的是你點選的那個物品（未帶物品而開啟的單品出價會被拒絕）。只有在扣除費用後你實際拿到的更多時，出價才算「比顯示的更好」而不需再次確認，提示會寫出扣費後的淨額；費用超過市集＋創作者版稅政策的出價會被拒絕（視窗與 SDK 皆然）；幣別符號不同時一律需要明確按下「Accept new price」（決策 62）。輸入的 ERC-1155 數量若不是至少為 1 的整數，會顯示訊息並拒絕（過去會被當成 1）。

## 更換鏈

1. 在 `apps/server/configs/.env` 中設定 `CHAIN_ID`、`CHAIN_NAME`（`apps/server/src/common/libs/libs.service.ts` 中 `Chain` enum 的 key；若沒有就新增一個）、`CHAIN_SHORT_NAME`、`CHAIN_CURRENCY_*`、`CHAIN_BLOCK_TIME_MS`、`CHAIN_EXPLORER_URL`、RPC URL、`CHAIN_SEAPORT_ADDRESS`（該鏈上的 Seaport 1.6）、`CHAIN_MULTICALL_ADDRESS`，以及新的 `NFT_POLLER_WHITELIST_<CHAIN_NAME>` 下的白名單。
2. 該鏈與其幣別必須存在於資料庫中：Soneium 的資料列來自 `db/migrations/202512180080_insert_blockchain_data.sql` 與 `…0081_insert_currency_data.sql`。若是其他鏈，請新增一個 migration，插入它的 `blockchain` 資料列，以及原生幣與包裝原生幣的 `currency` 資料列。
3. 前端必須是 viem 認得的鏈（`NEXT_PUBLIC_CHAIN_ID`）；若用戶端沒有該鏈內建的包裝代幣（`apps/client/src/sdk/token/constants.ts`），請設定 `NEXT_PUBLIC_WRAPPED_NATIVE_ADDRESS`。
4. 以空的資料庫啟動，或設定 `EVENT_POLLER_START_BLOCK`；poller 的進度是依鏈分開儲存的。

## 開發與驗證

```bash
pnpm install
pnpm verify:quick   # lint, type check, unit tests of both apps (~30 s)
pnpm verify         # + TLA+ model check, Postgres-backed tests, e2e on a fork (needs Docker; ~15 min)
```

`scripts/verify.sh` 會在第一個失敗的階段停止，並寫出 `verification/evidence/<date>-<label>/verify.json` 與 `summary.md`（旗標：`--quick`、`--no-tlc`、`--no-e2e`、`--no-fault`、`--no-upgrade`、`--no-prod`、`--no-prove-rules`、`--browser`、`--label`；完整執行也會證明 lint 規則（`prove-rules`），在 fork RPC 無法連線時失敗（`fork-rpc`，於 e2e 環境之前），最後是 `upgrade-test` 與 `prod-profile` 階段，後者即 `scripts/prod-profile-check.sh`；`ci-workflow` 階段（quick 模式也會執行）檢查 CI workflow 已釘選版本並執行完整檢查）。CI 直接執行 `scripts/verify.sh --label ci`（`.github/workflows/verify.yml`）。個別執行：

| 指令 | 內容 |
|---|---|
| `pnpm lint`、`pnpm check-types` | 兩個應用程式（`apps/server` 使用帶有邊界規則的 ESLint，`apps/client` 使用 Biome + `src/architecture.test.ts`） |
| `pnpm --filter @lootex-core/server test`、`pnpm --filter @lootex-core/client test` | 單元測試與性質測試 |
| `specs/run-tlc.sh` | TLA+ 模型（Docker；`specs/README.md`） |
| `pnpm test:e2e` | 在 anvil fork 上建立乾淨的 e2e 環境、執行情境測試、以 Postgres 為後端的測試，最後拆除（`e2e/README.md`） |
| `e2e/run.sh up` / `test` / `db-test` / `browser` / `fault` / `down` | 分步驟執行相同流程；`browser` 會執行 `e2e/browser/` 中的 Playwright 流程；`fault` 執行故障注入測試 `e2e/fault/`（每條公開路由在單一相依中斷下的行為；會停止並重啟 stack 中的服務；verify 的 `fault` 階段，`--quick` 不執行） |
| `scripts/prove-rules.sh` | 證明每條 lint／架構規則都會拒絕違規寫法 |
| `scripts/upgrade-test.sh` | 升級預演：基準 commit `7791f4c4c3d7` 的 schema + 惡意的舊資料列 → 所有 migration → 啟動伺服器、形狀檢查、過期處理；確認不中止、不無限迴圈，並比對隔離報告；第二條分支：已編輯 migration 的舊版文字再加上目前的 migration，與直接套用得到相同的 schema 與資料列（compose 專案 `lootex-upgrade`，埠 25432／26379／24999；`verify` 階段 `upgrade-test`，`--quick` 與 `--no-upgrade` 會略過） |

**閘門不能空轉通過（第六輪審查 X22）。** 完整的 `scripts/verify.sh` 會跑 `scripts/prove-gates.sh`（階段 `prove-gates`，`--quick` 不跑）：故意弄壞每一道閘門（少一個 TLC 設定檔、空的測試檔、收集到 0 個測試、e2e 堆疊起不來、升級測試的 fixture 損毀、正式環境容器退出、lint 設定檔讀不到、沒有可用的 fork RPC），每一道都必須變紅；報告是證據資料夾裡的 `prove-gates.md`。凡是有計數的階段（測試、性質、檢查、檔案）計數都必須大於 0；`lint-config` 與 `prod-config` 階段在 quick 模式也會執行。`E2E_FORK_URL` 是依序嘗試的逗號分隔清單（預設 `https://rpc.soneium.org,https://soneium.drpc.org`，`scripts/fork-rpc.sh`），只有對設定的 `CHAIN_ID` 有回應的端點才算數；全部都沒有回應時，verify 在 `fork-rpc` 階段失敗。

給代理與貢獻者的規則：[`AGENTS.md`](./AGENTS.md)。

## 專案結構

```
apps/client/        Next.js frontend; src/sdk is the marketplace SDK (Seaport orders, checked transactions)
apps/server/        NestJS API and the two pollers (src/core/order-state: order state)
db/migrations/      SQL migrations (goose)
e2e/                end-to-end scenarios on an anvil fork, browser flows
specs/              TLA+ models and the TLC runner
verification/       statecharts, invariants, decisions, findings, evidence
scripts/            verify.sh, prove-rules.sh
docker-compose.yml  the full stack; docker-compose.e2e.yml is the fork override
```
