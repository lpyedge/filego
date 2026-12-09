# FileGo

[English](README.md) | [繁體中文](README.zh-Hant.md) | [日本語](README.ja.md)

## 產品介紹

FileGo 是面向個人單一擁有者的輕量自架檔案管理及取件碼分享工具。我的檔案 管理永久檔案，新增分享 分享上傳檔案、文字或即時引用。取件者無需帳號，使用 8 字元取件碼或連結即可。有效期限為 1、3、7、14、30、90 天或永久，擁有者可延長或撤銷。不提供多人協作、背景同步服務或公開上傳服務。

## 畫面截圖

<p><img src="docs/screenshots/portal-zh-Hant.png" alt="我的檔案與新增分享視窗" width="49%"> <img src="docs/screenshots/share-records-zh-Hant.png" alt="分享記錄" width="49%"></p>
<p><img src="docs/screenshots/security-settings-zh-Hant.png" alt="安全設定" width="49%"> <img src="docs/screenshots/retrieve-zh-Hant.png" alt="取件頁" width="49%"></p>
<p><img src="docs/screenshots/portal-zh-Hant-mobile.png" alt="手機上的我的檔案" width="220"> <img src="docs/screenshots/retrieve-zh-Hant-mobile.png" alt="手機上的取件頁" width="220"></p>

## 安裝

請使用私有 R2 儲存桶或空的 Node 資料目錄部署。建議 Node.js 24。

```bash
npm ci
npx wrangler login
npm run deploy
```

免輸入任何密鑰的快速部署：[![Deploy with TapDeploy](https://raw.githubusercontent.com/lpyedge/TapDeploy/master/src/web/public/button.svg)](https://tapdeploy.27070.com/?config=https%3A%2F%2Fraw.githubusercontent.com%2Flpyedge%2FFileGo%2Fmain%2Fscripts%2Ftapdeploy.config.json) [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lpyedge/FileGo)，或在任何有 Docker 的伺服器上：

```bash
docker run -d --name filego --restart unless-stopped -p 443:8080 -v filego-data:/data/filego ghcr.io/lpyedge/filego
docker exec filego cat /data/filego/state/auth/initial-owner-password.txt
```

詳見[部署指南](DEPLOYMENT.zh-Hant.md)（TapDeploy、Deploy to Cloudflare、GitHub Actions、Docker、Compose），不依賴 Cloudflare。安裝器產生 Worker 簽章密鑰，初始擁有者密碼私密保存於 `auth/initial-owner-password.txt`（R2 儲存桶或 Docker 資料卷），登入 `/portal/` 後請立即變更。密碼、驗證器（TOTP）、通行密鑰為獨立登入方式，TOTP **不是**密碼之後的第二步。請保留備用登入方式。

## 儲存

| Provider | 原生實作 | Workers | Node/Docker |
| --- | --- | --- | --- |
| R2 儲存桶／前綴（可綁定任意數量的儲存桶） | R2 Binding | 支援 | 透過 S3 端點 |
| S3 相容 | HTTP / SigV4 | 支援 | 支援 |
| WebDAV | HTTP WebDAV | 支援 | 支援 |
| Local | 原生檔案系統 | 不支援 | 支援 |
| Rclone RC | 選用 Node RC 程序 | 不支援 | 選用 |

所有檔案操作使用同一 Driver。Rclone 預設停用，R2、S3、WebDAV、Local 不依賴它。選用擴充（`FILEGO_RCLONE=1`）在遠端允許時支援讀寫、原生複製移動及刪除。Web UI 的 Rclone 管理視窗列出已安裝且允許的獨立遠端後端（Drive、OneDrive、Dropbox、S3、WebDAV、SFTP、Azure、B2 等）。限制主機檔案系統、包裝類後端及命令／檔案設定欄位。可在「提供者」新增及測試原生儲存；非內建原生 Provider 可以編輯及刪除，移除設定不會刪除資料。額外 Provider 預設唯讀，憑證只留在伺服器端。

Workers 預設使用一個私有 R2 儲存桶，我的檔案 位於 `files/`，額外 R2 掛載位於 `mounts/`。Node 將一般使用者檔案放在 `myfiles/`、分享上傳與暫存放在 `shares/`、控制資料放在 `state/`。不可將控制目錄掛載為 Provider。

## 檔案操作與上傳

單擊 Provider 或目錄進入，核取方塊選取。支援瀏覽、預覽、下載、建目錄、編輯支援的文字檔、刪除、複製、移動和分享，依 Provider 能力提供操作。20 MiB 以下使用一般上傳（每次請求最大 64 MiB），較大檔案以 20 MiB 分片、最多 3 路並行。R2/S3/Local 直接對目標 Multipart 寫入；WebDAV/RC 先在 R2 或本機磁碟暫存合併，再串流整檔至目的端。Workers 單次 HTTP 請求 100 MB 限制、遠端限制及 Worker 配額仍存在。

選取多個檔案／資料夾，指定另一 Provider 及目的地即可複製或移動。資料在伺服器端傳輸，優先使用原生操作（同檔案系統目錄 rename、設定允許的 WebDAV MOVE、超過 5 GiB 的 S3 UploadPartCopy）；大型 Range 傳輸使用簽章續傳游標。其他目錄展開為含空目錄的有上限順序佇列。無路徑鎖。不會靜默覆寫。明確選擇取代時，透過物件／檔案系統提交或暫存後 WebDAV MOVE 置換目標；不支援的 Provider 拒絕覆寫。實際行為取決於遠端伺服器。**複製／移動歷程**顯示執行中、等待、完成、失敗、未處理、兩端路徑及已傳輸位元組。停止於請求間生效，個別或一併重試未完成項目，不重複已完成的檔案。跨 Provider 移動將複製與刪除來源分開，透過 24 小時有效的簽章游標驗證兩端後可僅重試刪除。子項完成後才刪除空來源目錄。每批操作綁定來源及目的 Provider 的設定，綁定變更即停止。歷程儲存在伺服器端（保留最近 30 筆已完成記錄），任何瀏覽器看到的都相同。Node/Docker 版由伺服器在背景執行批次：關閉瀏覽器不會中斷，伺服器重新啟動後，原本執行中的項目會標為失敗並等待重試（不會自動續跑）。Workers 版由瀏覽器驅動批次並即時寫回：請保持分頁開啟（關閉前會要求確認，並會中斷批次）；約 45 秒沒有動靜後，其他瀏覽器會將未完成項目顯示為失敗，可直接重試。我的檔案 與公開分享 ZIP 均使用短期授權 URL 直接串流下載。

## 分享

| 方式 | 行為 | 到期／撤銷 |
| --- | --- | --- |
| 上傳 | 獨立檔案與文字 | 清除分享專用資料 |
| 即時檔案／目錄引用 | 選取路徑目前的內容 | 僅移除存取 |

修改或同路徑取代均會反映。移動或刪除的路徑不可用；有效期限內以相同類型重建即可恢復引用。目錄只保存根路徑，瀏覽及重新整理時取得新增、修改、刪除、巢狀子目錄等最新內容。ZIP 列舉當前內容，無需背景同步。空目錄亦可瀏覽。單一分享內的引用來自同一 Provider，並可混合上傳項目。**僅分享未來新增檔案也可公開的目錄。** 存取限制於分享根路徑內，Provider 連線變更時拒絕存取。撤銷引用不會刪除原始資料。

## 安全與運維

HTTPS、擁有者限定寫入、CSRF／Origin 檢查、敏感設定重新驗證、路徑隔離，以及登入、單一用戶端與全域取件三種限流。簽章密鑰可重新包裝獨立資料密鑰，舊工作階段失效，密碼／TOTP／Provider 憑證維持可用。請一併備份私有狀態、使用者檔案和密鑰。不提供離線重設密碼。參閱[運維](docs/OPERATIONS.md)及[復原](docs/RECOVERY.zh-Hant.md)。

上傳工作階段 24 小時；分享 ZIP 最大 1 GiB，目錄遍歷最多 1,000 項。上傳分享檔案及引用檔案支援 HEAD 與單一 Range 下載，依 Provider 能力提供；Rclone 轉送 Range 並驗證部分回應。每個選取根目錄的批次掃描上限為 10,000 步驟，歷程保存在伺服器端。單次串流無法提供持續位元組進度，依請求／分片完成更新。一般 WebDAV 需接受整檔 outbound PUT。Workers Free 超大檔案不保證成功。從歷程重試失敗或未處理項目。若結果不明、目的地已存在且無有效的刪除游標，請檢查兩端並手動解決衝突；重試不會自動覆寫或刪除既有檔案。游標過期須手動核對。使用儲存桶生命週期規則清理未完成 Multipart。正式使用前請做[實際環境驗收](docs/REMOTE_ACCEPTANCE.zh-Hant.md)。

## 開發

```bash
npm ci
npm run setup:local
npm run preview
npm run typecheck
npm test
npm run build
npm run build:server
```

[架構](docs/ARCHITECTURE.md) · [API](docs/API.zh-Hant.md) · [運維](docs/OPERATIONS.md) · [開發](docs/DEVELOPMENT.md) · [授權](LICENSE)
