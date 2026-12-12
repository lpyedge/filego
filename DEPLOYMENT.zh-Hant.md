# FileGo — 部署指南

[English](DEPLOYMENT.md) | [繁體中文](DEPLOYMENT.zh-Hant.md) | [日本語](DEPLOYMENT.ja.md) | [FileGo](README.zh-Hant.md)

## 1. 快速部署

三種方式，都不需要你自行產生或輸入密鑰。初始擁有者密碼會自動產生一次並私密保存（R2 儲存桶中的 `auth/initial-owner-password.txt`，或 Docker 資料卷）；於 `/portal/` 登入後在安全設定中變更，保存的副本隨即移除。

 [![Deploy with TapDeploy](https://raw.githubusercontent.com/lpyedge/TapDeploy/master/src/web/public/button.svg)](https://tapdeploy.27070.com/?config=https%3A%2F%2Fraw.githubusercontent.com%2Flpyedge%2FFileGo%2Fmain%2Fscripts%2Ftapdeploy.config.json) [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lpyedge/FileGo)

TapDeploy 於瀏覽器內安裝最新預建版本（一個 Worker 加一個私有 R2 儲存桶 `filego`）。在「附加資源（可選）」中，還可勾選帳號內任意數量既有的 R2 儲存桶（你自己的或其他服務的）：它們只會綁定到 FileGo，不會被建立或更動，並出現在「提供者」中作為檔案管理對象。可自行輸入擁有者密碼（至少 8 個字元，含字母與數字），或留空，再從儲存桶讀取自動產生的密碼。

**Cloudflare 自有程式碼副本（Deploy to Cloudflare）。** 按鈕會將本儲存庫複製到你的 GitHub 並設定 Workers Builds。請確認 **Build** 為 `npm run build`、**Deploy** 為 `npm run deploy:installer`（不可只用 `wrangler deploy`，否則網站回應 `SERVER_MISCONFIGURED`）。安裝器會在需要時建立儲存桶、確認其為私有、產生 `JWT_SECRET`、啟用首次設定並顯示後續步驟。

**Docker（任何伺服器）。**

```bash
docker run -d --name filego --restart unless-stopped -p 443:8080 -v filego-data:/data/filego ghcr.io/lpyedge/filego
docker exec filego cat /data/filego/state/auth/initial-owner-password.txt
```

第一行以 HTTPS 在 443 連接埠啟動 FileGo（首次啟動會產生自簽憑證：接受一次瀏覽器警告，或預先將自有憑證放在 `<data>/tls/cert.pem` 與 `key.pem`）。第二行顯示初始擁有者密碼；加上 `-e OWNER_SETUP_PASSWORD='...'` 可自訂。使用 Compose：`docker compose -f docker-compose.example.yml up -d`，詳見第 5 節。

每個 Cloudflare 安裝只用一種部署者：TapDeploy、Workers Builds 或自行執行 `npm run deploy`，不可並用。

## 2. 手動部署

建議 Node.js 24。依序執行 `npm ci`、`npx wrangler login`、`npm run deploy`。安裝器建置、建立缺少的儲存桶、確認私有存取、生成 `JWT_SECRET` 並設定 `SETUP_ARMED`，最後顯示 URL。首次 `/api/auth/methods` 建立擁有者。從私有控制儲存桶下載 `auth/initial-owner-password.txt`，登入 `/portal/` 後變更密碼並設定備用登入方式。TOTP **不是**密碼之外的第二因素。不可公開 R2 的 r2.dev 或儲存桶自訂網域。初始設定中斷時請參閱下方復原說明。


## 3. 設定

`PASSKEY_RP_ID` 應在註冊前設定最終主機名稱；`JWT_SECRET_PREVIOUS` 僅在受控密鑰輪替時使用；`INSTANCE_ID` 為選用限流範圍。預設 `R2_STORAGE` 為私有控制及資料儲存桶；選用 `R2_FILES` 也必須私有。使用 `AUTH_LIMITER`、`RETRIEVE_LIMITER`、`RETRIEVE_GLOBAL_LIMITER`。Workers Builds 使用本原始碼的 build `npm run build` 及 deploy `npm run deploy:installer`。

## 4. 首次使用與驗證

驗證使用的登入方式、各實際 Provider 上傳 21 MiB、101 MiB、1 GiB 並比對 SHA-256、取消、名稱衝突、即時分享及清理。請使用隔離的測試資源，並參閱下方運維與復原說明。

## 5. Docker 與 Compose

映像 `ghcr.io/lpyedge/filego` 隨每次發佈推送；也可用 `docker build -t filego .` 自行建置。它在 Node 上執行相同的 Worker 處理程式，僅提供 HTTPS。不需預先準備任何檔案：首次啟動時會將根密鑰產生至 `<data>/secrets/jwt-secret`，並將初始擁有者密碼產生至 `<data>/state/auth/initial-owner-password.txt`。以 `docker exec filego cat /data/filego/state/auth/initial-owner-password.txt` 讀取，於 `https://<host>/portal/` 登入並變更，檔案隨後移除。傳入 `--password <pw>` 或設定 `OWNER_SETUP_PASSWORD`（至少 8 個字元，含字母與數字）即可自選首次密碼；同一個參數之後也能重設遺失的密碼（見下）。請備份整個資料卷：`secrets/` 與 `state/` 必須一起（沒有密鑰就無法開啟金鑰環）。

```bash
docker compose -f docker-compose.example.yml up -d            # 已發佈的映像
docker compose -f docker-compose.example.yml up -d --build    # 從本原始碼建置
```

對外只設定兩項，以參數優先、環境變數其次（Node 安裝、`docker run`、Compose 相同）：

| 參數 | 環境變數 | 說明 |
| --- | --- | --- |
| `--port <n>` | `PORT` | 唯一的 HTTPS 連接埠（預設 8443；映像使用 8080） |
| `--data-dir <dir>` | `FILEGO_DATA_DIR` | 系統目錄（預設 `./data`；映像使用 `/data/filego`） |

獨立 Node：`npm run build && npm run build:server`，再執行 `node dist-server/main.mjs --port 8443 --data-dir /var/lib/filego`（首次啟動需要 `openssl` 產生自簽憑證，或事先把自有的 `cert.pem` 與 `key.pem` 放入 `<data>/tls`）。只提供 HTTPS。

系統目錄於首次啟動時自行初始化，無需其他準備。其中有 `state/`（帳號、工作階段、Provider）、`shares/`、`myfiles/`、`secrets/jwt-secret`、`tls/`，以及你自行建立才存在的 `config.json`：

```json
{ "mountRoots": ["/mnt", "/srv/photos"], "passkeyRpId": "share.example.com", "trustForwardedHeaders": false, "rclone": false, "tlsHost": "share.example.com", "instanceId": "" }
```

所有鍵皆為選填：`mountRoots` 是 Local Provider 可放置的主機目錄（Linux 與 macOS 預設 `/mnt`）；`passkeyRpId` 是通行密鑰綁定的唯一主機名稱；`trustForwardedHeaders` 僅在自有 TLS 終結代理後使用；`rclone` 允許選用的 RC 擴充；`tlsHost` 為自簽憑證的主機名稱。唯一選填的額外項目是擁有者密碼 `--password <pw>`（或環境變數 `OWNER_SETUP_PASSWORD`；至少 8 個字元，含字母與數字）。同一個參數涵蓋所有情況：首次設定時它是首次擁有者密碼（不寫入資料目錄）；之後任何一次啟動則會**重設**擁有者密碼並強制啟用密碼登入，同時結束現有登入工作階段。若密碼與目前相同則不做任何變更，所以一般重啟不會把人登出。若該連接埠上已有安裝在提供服務，指令只會套用密碼後結束，不會再啟動第二個伺服器，因此遺失密碼時只要執行 `node dist-server/main.mjs --data-dir <dir> --password '<pw>'`，Docker 則為 `docker exec filego node dist-server/main.mjs --password '<pw>'`。重設後請移除啟動時的密碼，否則每次重啟都會把密碼改回該值。長期設定建議使用環境變數，命令列參數會出現在行程清單中。

**Local Provider 與系統目錄。** 要管理主機檔案，請將目錄掛載或映射到 `/mnt` 之下（Docker 使用 `-v /srv/photos:/mnt/photos`），再於「提供者」新增。系統目錄及其所有子目錄，以及包含它的上層目錄，都不能作為 Local Provider：提供者會拒絕並說明原因。所有 Node/Docker 安裝皆適用。

請備份整個系統目錄（`secrets/` 與 `state/` 必須一起），以及已設定的遠端資料。

## 6. 運維與復原

- 一併備份控制狀態、使用者檔案、分享資料與簽章密鑰。不要刪除或修改 `auth/keyring.json`；遺失對應密鑰可能使憑證無法使用。
- 設定獨立的備援登入方式；Passkey 綁定主機名稱，註冊前設定 `PASSKEY_RP_ID` 或 `passkeyRpId`。
- Workers 僅憑 R2 存取權不能離線重設密碼。若首次設定中斷，暫停公開登入，使用有權限的 Cloudflare 帳號執行 `node scripts/recover-bootstrap.mjs --bucket filego`。工具只在沒有 Owner 時清除中斷的設定標記；`wrangler r2 object delete` 不是條件刪除。
- 所有登入方式均不可用時，先檢查 Passkey 網域、驗證器時間及鎖定狀態。清除 Owner 與設定標記是破壞性操作：先備份 `auth/owner.json`、安排維護窗口並確認 `SETUP_ARMED=yes`。這會使工作階段及已註冊的登入方式失效，也無法恢復鎖定的 keyring。
- Node/Docker 可依上方 `--password` 重設，完成後移除啟動密碼。Owner 密碼紀錄使用 `HMAC-SHA256-KEYED-V1`。
- 輪替 Workers 簽章密鑰前，停止寫入並備份狀態及密鑰；將 `JWT_SECRET_PREVIOUS` 設為目前密鑰，再設定新的 `JWT_SECRET`。確認登入和 Provider 存取正常後移除 `JWT_SECRET_PREVIOUS`。keyring 鎖定時恢復正確密鑰，勿替換資料密鑰。
- Workers 每小時清理、Node 定期清理過期或放棄的分享專用資料，不刪除引用檔案。未完成的 Multipart 由 Provider 生命週期規則處理。
- 僅在隔離帳號與資料上測試部署及復原；驗證登入、Provider 權限、上傳、雜湊、分享、撤銷及備份復原，勿記錄憑證。
