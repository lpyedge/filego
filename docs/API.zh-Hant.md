# API 參考

[English](API.md) | [繁體中文](API.zh-Hant.md)

FileGo 的瀏覽器介面與 Worker 共用同一個來源。所有 API 路由都在 `/api/*` 下；其他路徑都當作靜態資產提供。**不設定 CORS 標頭**：其他來源的瀏覽器頁面無法帶著 Owner Cookie 呼叫這些路由。

## 通用規則

- **錯誤格式**：所有 4xx／5xx 回應都是：

  ```json
  { "error": "安全訊息", "code": "固定代碼" }
  ```

  `error` 供人閱讀記錄使用；介面只依 `code` 翻譯。它絕不會包含堆疊、R2 鍵、祕密、密碼、取件碼或 Cookie。
- **快取**：已登入的回應與敏感公開回應（登入、取件、下載授權）使用 `Cache-Control: no-store`。每個 API 回應都帶 `X-Content-Type-Options: nosniff` 與 `Referrer-Policy: no-referrer`。
- **網址中絕不出現**：密碼、一次性代碼、Session Cookie、上傳權杖、取件碼或單檔下載憑證。ZIP 使用獨立且僅限指定範圍的 60 秒授權 URL，不可寫入日誌。`/retrieve/#CODE` 把取件碼放在 URL fragment，瀏覽器不會送到伺服器。
- **只用 HTTPS，本地開發除外。** 非本地的 `http://` 一律回 `301` 到同樣的 `https://`，並帶 `Strict-Transport-Security`（`max-age=31536000; includeSubDomains`）；`http://localhost`（開發伺服器、測試）不受影響。Node／Docker 預設以自簽憑證只提供 HTTPS（見 [DEPLOYMENT.zh-Hant.md](../DEPLOYMENT.zh-Hant.md#5-docker-與-compose)）；Cloudflare 側由平台提供 HTTPS。
- **Owner Cookie 與 CSRF**：已登入請求使用 `__Host-filego_owner` Cookie。透過該 Cookie 改變狀態的路由，還要求相符的 `Origin` 與 `X-FileGo-CSRF` 標頭；其值來自 `GET /api/auth/session`。
- **近期重新驗證**：敏感的安全變更需要 5 分鐘內以密碼、驗證器代碼或 Passkey 重新驗證；否則回應 `403 REAUTH_REQUIRED`。
- **請求限制**：JSON 主體最多 256 KiB，但 multipart 完成清單可容納 10,000 個 ETag（4 MiB），管理檔案儲存（`PUT /api/admin/files/content`）的內容上限為 1 MiB 檔案位元組（base64 主體在傳輸上約大三分之一）。複製／移動的續傳 JSON 主體亦可使用 4 MiB。編號上傳分段不得超過 20 MiB 或宣告的檔案大小（取較小者）。分段會依實際收到的位元組檢查，包含沒有 `Content-Length` 的請求。
- **狀態碼**：`400` 格式錯誤或狀態輸入無效 · `401` 未登入或憑證無效 · `403` 權限、CSRF、Origin、重新驗證或唯讀儲存 · `404` 找不到，或已過期／撤銷（兩者同一答案，避免列舉存在性） · `409` 狀態或 CAS 衝突 · `413` 超過限制 · `429` 限流或鎖定 · `500` 內部錯誤 · `501` 儲存不支援該能力 · `503` 儲存已設定但無法使用。

## 錯誤代碼

| 代碼 | HTTP | 意義 |
|---|---|---|
| `INVALID_REQUEST` | 400 | 請求格式或欄位無效 |
| `INVALID_CODE` | 400 | 取件碼格式無效 |
| `INVALID_SESSION` | 400 | 上傳 Session ID 與權杖不符 |
| `INVALID_PATH` | 400 | 永久檔案路徑或名稱無效（穿越、點段、控制字元、超過長度） |
| `INVALID_CURSOR` | 400 | 列舉游標對此儲存無效 |
| `EMPTY_CHEST` | 400 | 分享完成時沒有任何檔案或文字項目 |
| `FILENAME_TOO_LONG` | 400 | 檔名超過 255 個 UTF-8 位元組（分享用的相對路徑計算全長） |
| `FILE_NOT_IN_SESSION` | 400 | 提交的檔案不屬於此 Session |
| `SIZE_MISMATCH` | 400 | 上傳大小與宣告不符 |
| `PASSKEY_VERIFY_FAILED` | 400 | Passkey 驗證失敗 |
| `TOTP_CODE_INVALID` | 400 | 驗證器代碼不適用於目前時間步 |
| `PASSWORD_MISMATCH` | 400 | 目前密碼不正確 |
| `PASSWORD_TOO_SHORT` / `PASSWORD_TOO_LONG` | 400 | 新密碼不在 8–1024 字元內 |
| `PASSWORD_NEEDS_LETTER_AND_DIGIT` | 400 | 新密碼未同時包含字母與數字 |
| `PASSWORD_TOO_WEAK` | 400 | 新密碼過於明顯或重複 |
| `PASSWORD_UNCHANGED` | 400 | 新密碼與目前密碼相同 |
| `CHALLENGE_INVALID` | 400 | 一次性挑戰已過期、已使用或不相符 |
| `AUTH_REQUIRED` | 401 | 缺少驗證 |
| `AUTH_INVALID` | 401 | 驗證失敗（權杖、Cookie 或 Owner Session 無效／過期） |
| `AUTH_INVALID_CREDENTIALS` | 401 | 密碼、驗證器代碼或 Passkey 驗證失敗 |
| `AUTH_METHOD_DISABLED` | 403 | 該登入方式已關閉 |
| `CSRF_REJECTED` | 403 | Origin 或 CSRF 標頭不符 |
| `PASSKEY_DOMAIN_MISMATCH` | 403 | 此主機名不是設定的 `PASSKEY_RP_ID` |
| `REAUTH_REQUIRED` | 403 | 需要近期重新驗證（5 分鐘） |
| `REAUTH_METHOD_REQUIRED` | 403 | 重新驗證必須使用這項變更要求的方式 |
| `REAUTH_OTHER_METHOD_REQUIRED` | 403 | 關閉某方式時，重新驗證必須使用會保留的方式 |
| `TOKEN_MISMATCH` | 403 | 權杖與 Session 或檔案不屬於彼此 |
| `STORAGE_READ_ONLY` | 403 | 嘗試寫入唯讀儲存 |
| `LAST_AUTH_METHOD` | 409 | 最後一個可用登入方式不能關閉 |
| `AUTH_METHOD_NOT_CONFIGURED` | 409 | 開啟從未設定的方式 |
| `PASSKEY_ALREADY_REGISTERED` | 409 | 該 Passkey 已註冊 |
| `CONFLICT` | 409 | 條件寫入在 CAS 競爭中失敗；重新讀取再試 |
| `MULTIPART_CLOSED` | 409 | Multipart 上傳已不再開放 |
| `DIRECTORY_NOT_EMPTY` | 409 | 未加 `recursive` 的目錄刪除發現內容 |
| `SHARE_EXPIRED` | 409 | 分享已過期，無法延長 |
| `FILE_VERSION_CHANGED` | 409 | 物件在呼叫者讀取的版本之後已變更 |
| `PATH_CONFLICT` | 409 | 目的端已有不同內容的檔案或目錄 |
| `STORAGE_CHANGED` | 409 | 傳輸游標在不支援續傳的 driver 上被重用 |
| `SHARE_NOT_FOUND` | 404 | 沒有該 Session id 的有效分享 |
| `FILE_NOT_FOUND` | 404 | 檔案不存在或不在此分享中 |
| `CHEST_NOT_FOUND` | 404 | 取件碼不存在或已過期 |
| `SESSION_NOT_FOUND` | 404 | 上傳 Session 不存在或已完成 |
| `UPLOAD_NOT_FOUND` | 404 | Multipart 上傳不存在 |
| `STORAGE_NOT_FOUND` | 404 | 指定的儲存未設定 |
| `PASSKEY_NOT_FOUND` | 404 | 沒有該 Passkey 憑證 |
| `NOT_FOUND` | 404 | 沒有符合的路由 |
| `PAYLOAD_TOO_LARGE` | 413 | 超過請求主體或檔案大小限制 |
| `STORAGE_UPLOAD_REJECTED` | 413 | 目的端拒絕上傳；請檢查大小限制、配額與反向代理設定 |
| `FILE_TOO_LARGE` | 413 | 一般上傳超過小檔限制 |
| `TOO_MANY_FILES` | 413 | 一個上傳 Session 超過 100 個檔案 |
| `SESSION_QUOTA_EXCEEDED` | 413 | 超過 200 GiB 的上傳 Session 總量 |
| `TEXT_TOO_LARGE` | 413 | 文字項目超過 1 MiB |
| `DIRECTORY_TOO_LARGE` | 413 | 遞迴刪除或批次超過每請求項目上限 |
| `AUTH_TEMPORARILY_LOCKED` | 429 | 連續失敗後該方式暫停，附 `Retry-After` |
| `RATE_LIMITED` | 429 | 用戶端或共用取件額度超過限流，附 `Retry-After` |
| `CAPABILITY_NOT_SUPPORTED` | 501 | 儲存不提供操作所需的能力 |
| `STORAGE_UNAVAILABLE` | 503 | 儲存已設定但無法使用（缺憑證、執行環境錯誤、驅動失敗） |
| `AUTH_NOT_CONFIGURED` | 500 | 此方式所需的簽章根源缺少或無法使用 |
| `SERVER_MISCONFIGURED` | 500 | `JWT_SECRET` 缺少、太短或仍是範例值 |
| `RATE_LIMIT_NOT_CONFIGURED` | 500 | 缺少必要的限流綁定 |
| `CODE_GENERATION_FAILED` | 500 | 重複碰撞後仍無法分配取件碼 |
| `KEYRING_LOCKED` | 500 | 無法使用設定的密鑰解開資料密鑰 |
| `INTERNAL_ERROR` | 500 | 其他錯誤（固定訊息，細節只在記錄中） |

## 路由


### 公開與登入

| # | 方法 | 路徑 | 權限 | 狀態 | 說明 |
|---|---|---|---|---|---|
| 1 | GET | `/api/auth/methods` | 公開 | Implemented | 回傳設定狀態，以及密碼、驗證器、Passkey 三種方式的啟用旗標。全新安裝且首次設定已啟動（`SETUP_ARMED`）時，第一次呼叫會建立 Owner。Worker 產生密碼，只保存在私人 R2 物件 `auth/initial-owner-password.txt`。 |
| 3 | GET | `/api/auth/session` | Owner Cookie | Implemented | 回傳 `{authenticated, csrfToken?}`。所有改變狀態的 Cookie 路由都需要這個 CSRF 權杖。 |
| 4 | POST | `/api/auth/logout` | Owner Cookie + CSRF | Implemented | 撤銷目前 Session。 |
| 5 | POST | `/api/auth/login/password` | 公開 | Implemented | 成功後發出 Owner Cookie。 |
| 6 | POST | `/api/auth/login/totp` | 公開 | Implemented | 驗證器代碼本身就能登入（不是密碼之後的第二步）。 |
| 7 | POST | `/api/auth/passkey/login/options` | 公開 | Implemented | 一次性 WebAuthn 挑戰。 |
| 8 | POST | `/api/auth/passkey/login/verify` | 公開 | Implemented | 成功後發出 Owner Cookie。 |
| 9 | POST | `/api/auth/reauth/password` | Owner Cookie + CSRF | Implemented | 在已登入 Session 內重新輸入密碼。 |
| 10 | POST | `/api/auth/reauth/totp` | Owner Cookie + CSRF | Implemented | 重新輸入驗證器代碼。 |
| 11 | POST | `/api/auth/reauth/passkey/options` | Owner Cookie + CSRF | Implemented | 重新驗證挑戰。已關閉的方式會回應 `403 AUTH_METHOD_DISABLED`。 |
| 12 | POST | `/api/auth/reauth/passkey/verify` | Owner Cookie + CSRF | Implemented | 完成重新驗證。 |

### Owner 安全設定

| # | 方法 | 路徑 | 權限 | 狀態 | 說明 |
|---|---|---|---|---|---|
| 13 | GET | `/api/admin/security` | Owner Cookie | Implemented | 只回傳摘要，絕不回傳雜湊、種子或公開金鑰。 |
| 14 | PATCH | `/api/admin/security/methods` | Owner Cookie + CSRF + 近期重新驗證 | Implemented | `{method, enabled}`，一次一種。關閉某方式時，重新驗證必須使用會保留的方式，否則 `403 REAUTH_OTHER_METHOD_REQUIRED`。最後一個可用方式不能關閉（`409 LAST_AUTH_METHOD`）。 |
| 15 | POST | `/api/admin/security/password` | Owner Cookie + CSRF + 近期重新驗證 | Implemented | 變更密碼並輪替 Session。至少 8 個字元、同時有字母與數字、不是明顯或重複的值（`PASSWORD_TOO_SHORT`、`PASSWORD_NEEDS_LETTER_AND_DIGIT`、`PASSWORD_TOO_WEAK`）。 |
| 16 | POST | `/api/admin/security/totp/prepare` | Owner Cookie + CSRF + 近期重新驗證 | Implemented | 建立新種子與一次性確認挑戰。 |
| 17 | POST | `/api/admin/security/totp/confirm` | Owner Cookie + CSRF + 近期重新驗證 | Implemented | 驗證代碼並開啟驗證器。 |
| 18 | POST | `/api/admin/passkeys/register/options` | Owner Cookie + CSRF + 近期重新驗證 | Implemented | 註冊挑戰。 |
| 19 | POST | `/api/admin/passkeys/register/verify` | Owner Cookie + CSRF + 近期重新驗證 | Implemented | 加入一組憑證。 |
| 20 | DELETE | `/api/admin/passkeys/{id}` | Owner Cookie + CSRF + 近期重新驗證 | Implemented | 移除一組 Passkey。移除最後一組會關閉該方式，因此重新驗證必須使用其他方式（`403 REAUTH_OTHER_METHOD_REQUIRED`）。 |
| 21 | PATCH | `/api/admin/passkeys/{id}` | Owner Cookie + CSRF | Implemented | 重新命名一組 Passkey（`{label}`，會去除首尾空白，最多 64 字，空白則為 `Passkey`）。名稱僅供顯示：不會輪換 Session。未知 id 回 `404 PASSKEY_NOT_FOUND`。 |

### Owner 分享記錄

| # | 方法 | 路徑 | 權限 | 狀態 | 說明 |
|---|---|---|---|---|---|
| 22 | GET | `/api/admin/shares?limit=&cursor=` | Owner Cookie | Implemented | 目前有效的分享；`limit` 1–50（預設 20）。回傳 `{shares:[{sessionId, retrievalCode, createdAt, expiresAt, fileCount, dirCount, totalSize}], cursor}`。`fileCount` 只計頂層檔案（不含資料夾），`dirCount` 計即時資料夾參照。只有最後一頁的 `cursor` 是 `null`；一頁可能少於 `limit` 項，請持續跟隨。未完成、已過期、已撤銷或損壞的記錄不會列出。`Cache-Control: no-store`。 |
| 23 | PATCH | `/api/admin/shares/{sessionId}` | Owner Cookie + CSRF | Implemented | 從現在起為未過期的分享設定新的到期時間 —— `{validityDays: 1\|3\|7\|14\|30\|90\|-1}` —— 可延長或縮短，或設為永久（`-1`）。已過期回 `409 SHARE_EXPIRED`；已撤銷、已移除或未完成回 `404 SHARE_NOT_FOUND`。回傳 `{expiresAt}`。 |
| 24 | DELETE | `/api/admin/shares/{sessionId}` | Owner Cookie + CSRF | Implemented | 撤銷分享：Session `COMPLETED → REVOKED`（CAS，終態），然後移除取件碼、索引與檔案。已在進行中的下載不保證會停止。沒有該有效分享時回 `404 SHARE_NOT_FOUND`。 |

### Owner 永久檔案（我的檔案）

所有永久檔案路由都只限 Owner。讀取需要 Owner Cookie；寫入還需要 CSRF 與相符的 Origin。路徑是相對於儲存的邏輯路徑：沒有開頭斜線、沒有 `.`／`..`、沒有反斜線或控制字元；根目錄是空路徑。儲存根目錄以外的東西不可觸及，應用程式內部鍵範圍也永遠不是有效檔案路徑。

| # | 方法 | 路徑 | 權限 | 狀態 | 說明 |
|---|---|---|---|---|---|
| 25 | GET | `/api/admin/storages` | Owner Cookie | Implemented | 已設定的提供者，含 `id`、名稱、類型（`local`、`r2`、`s3`、`webdav`、`rclone-rc`）、模式、唯讀旗標、Rclone 遠端標籤與真實能力（Range、multipart、原生複製／移動、限制、`versionBoundRead`）。絕不回傳憑證或端點。每個項目都是一般的受管提供者，沒有預設旗標、沒有保留 id：`id` 是 key，`root`/路徑是該 id 的綁定目錄。R2 接受除控制平面範圍外的任意非空前綴；允許同目錄綁定。無法使用的項目會列為 `available: false`；其操作回 `503 STORAGE_UNAVAILABLE`，且永不阻擋其他提供者。 |
| 24a | POST | `/api/admin/storages/{id}/test` | Owner Cookie + CSRF | Implemented | 探測一個已設定的提供者，不搬移任何位元組（只列其根目錄下一頁）。回 `{id, available, entries, latencyMs}`；設定不良的項目回 `503 STORAGE_UNAVAILABLE`。 |
| 24b | POST | `/api/admin/storages` | Owner Cookie + CSRF | Implemented | 新增一個由擁有者管理的提供者（本機、額外 R2、S3、WebDAV 或 Rclone RC）。回 `201 {storage}`；定義無效或 id 已被佔用回 `400 INVALID_REQUEST`，併發寫入衝突回 `409 CONFLICT`。定義保存在控制平面，憑證值加密保存在伺服器且絕不回傳；S3 掛載需先填好金鑰才能儲存。 |
| 24c | DELETE | `/api/admin/storages/{id}` | Owner Cookie + CSRF | Implemented | 移除 Provider 設定，不刪除檔案；以 id 即時解析，既有分享、上傳及操作沿用目前綁定。 |
| 24h | GET | `/api/admin/storages/{id}` | Owner Cookie | Implemented | 完整非私密定義加即時狀態，供編輯表單用。含端點，絕不含私密值，只標示哪些憑證欄位已設定。未知 id 回 `404 STORAGE_NOT_FOUND`。 |
| 24i | PATCH | `/api/admin/storages/{id}` | Owner cookie + CSRF | Implemented | 原生 Provider 可更新連線、根目錄、憑證及唯讀政策；ID 與類型不可變。內建及 Rclone RC 僅可修改名稱。版本衝突回 409；以 id 即時解析，改綁後既有連結沿用目前目錄。 |
| 24p | POST | `/api/admin/storages/default` | Owner Cookie + CSRF | [removed] | 預設旗標已移除：所有管理檔案／分享呼叫都要帶自己的 `storageId`，此列回 `404 NOT_FOUND`。 |
| 24q | POST | `/api/admin/files/bundle/authorize` | Owner Cookie + CSRF | Implemented | `{storageId,dir}` 或 `{storageId,files:[{path,name}],filename}`，回 60 秒有效的 `{url}`。 |
| 24qa | GET | `/api/admin/files/bundle?token=` | Owner Cookie | Implemented | 依授權串流 ZIP。 |
| 24ta | GET | `/api/admin/storages/r2-tree?binding=&path=` | Owner Cookie | Implemented | 列出額外 R2 儲存桶中 `path` 下一層的資料夾（鍵前綴），供 Provider 表單的資料夾選擇使用；回傳格式與 `local-tree` 相同。只能瀏覽額外儲存桶，不含 `R2_STORAGE` 與 `R2_FILES`。 |
| 24tb | GET | `/api/admin/storages/r2-buckets` | Owner Cookie | Implemented | 列出綁定到 Worker 的額外 R2 儲存桶的綁定名稱（依型別發現，不含 `R2_STORAGE` 與 `R2_FILES`），供 Provider 表單的儲存桶選擇使用；Node 為空。Provider 以定義中的 `binding` 使用（`type: "r2"`，`root` 可為空表示整個儲存桶）。 |
| 24r | GET | `/api/admin/storages/local-tree?path=` | Owner Cookie | Implemented | 列出伺服器絕對路徑下的子目錄；僅 Node 支援，未指定時顯示根目錄，控制目錄不可列出。 |
| 24s | POST | `/api/admin/storages/local-tree` | Owner Cookie + CSRF | Implemented | `{parent,name}` 在允許的伺服器路徑建立子目錄；僅 Node 支援。 |
| 24j | GET | `/api/admin/rclone` | Owner cookie | Implemented | Node 擴充狀態，不連線檢查發佈版本；Workers 不支援。 |
| 24k | POST | `/api/admin/rclone/install` | Owner cookie + CSRF + recent reauth | Implemented | 安裝固定 v1.72.1，驗證校驗和及執行檔。 |
| 24l | POST | `/api/admin/rclone/update` | Owner cookie + CSRF + recent reauth | Implemented | 僅在指定版本較新時安裝。 |
| 24m | POST | `/api/admin/rclone/check-update` | Owner cookie + CSRF + recent reauth | Implemented | 手動查詢發佈版本，需要近期重新驗證。 |
| 24n | POST | `/api/admin/rclone/enable` | Owner cookie + CSRF + recent reauth | Implemented | 啟用已安裝的 Rclone，需部署端選用且符合 RC 能力檢查。 |
| 24o | POST | `/api/admin/rclone/disable` | Owner cookie + CSRF + recent reauth | Implemented | 停止擴充，不刪除遠端檔案。 |
| 24t | GET | `/api/admin/rclone/providers` | Owner cookie | Implemented | 已安裝且允許的遠端後端。 |
| 24u | POST | `/api/admin/rclone/sessions` | Owner cookie + CSRF + recent reauth | Implemented | 建立設定草稿。 |
| 24v | GET | `/api/admin/rclone/sessions/{uuid}` | Owner cookie | Implemented | 取得目前記憶體中的設定步驟。 |
| 24w | POST | `/api/admin/rclone/sessions/{uuid}/answer` | Owner cookie + CSRF + recent reauth | Implemented | 提交預期步驟、revision、requestId、value 或 useDefault。 |
| 24x | POST | `/api/admin/rclone/sessions/{uuid}/verify` | Owner cookie + CSRF + recent reauth | Implemented | 驗證根路徑。 |
| 24y | POST | `/api/admin/rclone/sessions/{uuid}/commit` | Owner cookie + CSRF + recent reauth | Implemented | 啟用可寫 RC 掛載。 |
| 24z | POST | `/api/admin/rclone/sessions/{uuid}/cancel` | Owner cookie + CSRF + recent reauth | Implemented | 取消已知草稿；結果不明時須核對設定。 |
| 24aa | POST | `/api/admin/rclone/config/export` | Owner cookie + CSRF + recent reauth | Implemented | 以通用 `rclone.conf` 文字匯出認證（`{filename, content, remotes}`）。body `{storageId?}` 只匯出一個，否則全部。含已混淆密鑰，可直接給其它 rclone 用；請妥善保管。 |
| 24ab | POST | `/api/admin/rclone/config/import` | Owner cookie + CSRF + recent reauth | Implemented | 匯入貼上的 `rclone.conf`（`{content, displayName?, root?, readOnly?, storageId?}`）。無 `storageId` 時按 `[section]` 一一建新；有則原地替換該提供者認證，驗證根目錄後提交。 |
| 26 | GET | `/api/admin/files?storageId=&path=&cursor=&limit=` | Owner Cookie | Implemented | 列出一個目錄的一頁：`{storageId, path, entries:[{path,name,kind,size?,modifiedAt?,mimeType?,version?}], cursor}`。目錄來自 `/` 分隔與空目錄標記。持續跟隨 `cursor` 直到 `null`。 |
| 25a | GET | `/api/admin/files/stat?storageId=&path=` | Owner cookie | Implemented | 回 `{entry}`；不存在時為 `null`，供傳輸前檢查。 |
| 27 | GET | `/api/admin/files/content?storageId=&path=&disposition=` | Owner Cookie | Implemented | 串流一個檔案；`HEAD` 回傳相同標頭但沒有主體。單一 `Range` 會以真正的 `206` 與 `Content-Range` 回應；無法滿足的範圍是 `416` 並帶 `Content-Range: bytes */size`；多範圍或未知標頭會被忽略，以 `200` 提供完整內容（絕不假造 `206`）。`If-Range` 只在該確切版本提供範圍。`disposition=inline` 只對預覽允許清單生效（PNG／JPEG／GIF／WebP／AVIF、音訊、影片、PDF、純文字），並帶 `Content-Security-Policy: sandbox`；SVG、HTML 及其他一律以下載附件提供。 |
| 26a | HEAD | `/api/admin/files/content?storageId=&path=` | Owner Cookie | Implemented | 與 GET 相同授權及標頭，不含主體。 |
| 28 | PUT | `/api/admin/files/content` | Owner Cookie + CSRF | Implemented | `{storageId, path, expectedVersion, content}` 在檔案仍是該確切 `expectedVersion` 時覆寫一個檔案（CAS 經 `onlyIf`）；回傳 `{version, size}`。`content`（UTF-8 文字）與 `contentBase64`（原始位元組，供瀏覽器自行以 GBK、Shift_JIS、UTF-16 等編碼的文字使用；base64 無效回 `400`）須擇一提供。寫入的位元組上限 1 MiB（超過回 `413 PAYLOAD_TOO_LARGE`）；版本過期回 `409 FILE_VERSION_CHANGED` 且不改變任何東西。不支援條件寫入的儲存回 `501 CAPABILITY_NOT_SUPPORTED`。 |
| 29 | POST | `/api/admin/files/mkdir` | Owner Cookie + CSRF | Implemented | `{storageId, path}` 建立一個目錄（零位元組標記）。已有同路徑檔案時回 `409 PATH_CONFLICT`；目錄已存在則接受。 |
| 30 | POST | `/api/admin/files/delete` | Owner Cookie + CSRF | Implemented | `{storageId, path, expectedVersion?, expectedKind?, recursive?}`。有給 `expectedVersion` 時，只在檔案仍是該版本時刪除。目錄必須為空，除非 `recursive` 為 true；遞迴刪除有上限（1,000 項），超過時在刪除任何東西前拒絕。根目錄不能刪除。 |
| 31 | POST | `/api/admin/files/copy` | Owner Cookie + CSRF | Implemented | 含 `{storageId, targetStorageId, source, target, expectedVersion?, operationId?, cursor?, abort?, overwrite?, sourceFingerprint?, targetFingerprint?}` 時在伺服器串流；`202` 回傳 `state:continue`、`operationId` 與已簽章 `cursor`，以相同路徑、ID 及游標重送；`200` 回 `done` 或 `cancelled`。有效游標搭配 `abort:true` 中止未完成 multipart。未提供 `targetStorageId` 時使用同一儲存。 |
| 32 | POST | `/api/admin/files/move` | Owner Cookie + CSRF | Implemented | 同複製；目標成功且來源版本檢查後才移除來源。同目錄重新命名屬於移動。 |
| 33 | POST | `/api/admin/files/batch` | Owner Cookie + CSRF | Implemented | `{storageId, operations:[{action:'delete'\|'mkdir'\|'copy'\|'move', ...}]}`（最多 50 項）。非原子：每項回一個結果 `{action, ok, code?}`。 |
| 33a | GET | `/api/admin/transfers` | Owner Cookie | Implemented | 複製／移動記錄：`{records, runner}`。`runner` 為 `server`（Node/Docker：由伺服器執行批次）或 `browser`（Workers：由瀏覽器驅動）。宣稱執行中但已無驅動者的記錄會先被整理：所有未完成的檔案標為 `failed`（`TRANSFER_INTERRUPTED`）。 |
| 33b | POST | `/api/admin/transfers` | Owner Cookie + CSRF | Implemented | 依 `{kind, sourceStorageId, destStorageId, destDir, name, overwrite, files}` 建立等待中的記錄（最多 10,000 個檔案，路徑會驗證），回 `201 {record}`。已完成記錄只保留最新 30 筆。 |
| 33c | PUT | `/api/admin/transfers/{id}` | Owner Cookie + CSRF | Implemented | 僅瀏覽器驅動模式：驅動中的瀏覽器連同 `driverId` 寫回整筆記錄。距上次寫入 45 秒內的第二個瀏覽器得到 `409 TRANSFER_BUSY`；存在伺服器執行器時回 `409 TRANSFER_SERVER_MANAGED`。 |
| 33d | DELETE | `/api/admin/transfers/{id}` | Owner Cookie + CSRF | Implemented | 移除一筆記錄；執行中回 `409 TRANSFER_ACTIVE`。 |
| 33e | POST | `/api/admin/transfers/clear-finished` | Owner Cookie + CSRF | Implemented | 移除所有無失敗、無未處理的已完成記錄。 |
| 33f | POST | `/api/admin/transfers/{id}/run` | Owner Cookie + CSRF | Implemented | 僅伺服器執行器：將一筆記錄的未完成檔案（或僅 `{indices}`）排入佇列，回 `202`。批次在背景逐一執行，Owner 登出後仍會繼續。沒有執行器時回 `422 CAPABILITY_NOT_SUPPORTED`。 |
| 33g | POST | `/api/admin/transfers/retry-all` | Owner Cookie + CSRF | Implemented | 僅伺服器執行器：依時間由舊到新，將所有含失敗或未處理檔案的記錄排入佇列。 |
| 33h | POST | `/api/admin/transfers/{id}/stop` | Owner Cookie + CSRF | Implemented | 僅伺服器執行器：於目前請求結束後停止執行中的記錄，或移除佇列中的記錄。 |
| 37 | POST | `/api/admin/files/share` | Owner Cookie + CSRF | Implemented | `{storageId, paths, validityDays?}` 建立引用分享：取件碼指向永久檔案或資料夾根目錄，不複製任何東西。所有引用皆跟隨目前內容，包含分享資料夾日後新增的項目。每次公開讀取都重新檢查綁定：原檔被移動或刪除，或儲存設定改變，引用就失效（`404`）。撤銷或到期只刪除引用，永不刪除檔案。回傳 `{retrievalCode, expiryDate, storageId, files:[{fileId, path}]}`。 |

### 上傳

| # | 方法 | 路徑 | 權限 | 狀態 | 說明 |
|---|---|---|---|---|---|
| 38 | POST | `/api/upload-sessions` | Owner Cookie + CSRF | Implemented | 回傳 `{sessionId, uploadToken, expiresIn}`。`expiresIn` 是 86400 秒（24 小時）。選用的 `target` 會讓 Session 成為 我的檔案 上傳：`{"target":{"kind":"files","storageId":"r2","directory":"Documents"}}`。 |
| 39 | POST | `/api/upload-sessions/{id}/files` | 上傳權杖 | Implemented | 加入一般檔案與文字項目。超過 20 MiB 的檔案必須使用 multipart。檔名可以是相對路徑（`plans/note.txt`，全長最多 255 個 UTF-8 位元組），拖入的資料夾能保留結構；取件頁會顯示為資料夾樹。 |
| 40 | POST | `/api/upload-sessions/{id}/multipart/create` | 上傳權杖 | Implemented | 宣告一個 multipart 檔案（最多 10,000 段，每段最多 20 MiB）。檔名與一般上傳遵守相同的相對路徑規則。 |
| 41 | PUT | `/api/upload-sessions/{id}/multipart/{fileId}/parts/{n}` | Multipart 權杖 | Implemented | 寫入一個編號分段。`n` 只能是數字。 |
| 42 | POST | `/api/upload-sessions/{id}/multipart/{fileId}/abort` | Multipart 權杖 | Implemented | 釋放未完成的 multipart 上傳。登出後仍可運作，只為了釋放資源。 |
| 43 | POST | `/api/upload-sessions/{id}/multipart/{fileId}/complete` | Multipart 權杖 | Implemented | 完成一個 multipart 檔案；總大小必須與宣告相符（`SIZE_MISMATCH`）。 |
| 44 | POST | `/api/upload-sessions/{id}/cancel` | 上傳權杖 | Implemented | 取消未完成的 Session 並釋放資源。登出後仍可運作。 |
| 45 | POST | `/api/upload-sessions/{id}/complete` | Upload token | Implemented | Share: `{fileIds,referencePaths?,validityDays}`（參照項目可來自不同 provider）回傳 `{retrievalCode,expiryDate}`。我的檔案: `{fileIds}` closes direct writes and returns `{published:true,storageId,directory,files:[{path,size}]}`。Completed files are not rolled back. |

上傳權杖帶 `osh`，即簽發它的 Owner Session id 之 SHA-256（絕不是 Cookie 本身）。檔案上傳、multipart 建立、multipart 完成與 Session 完成會再讀取 Owner Session 與 Owner 記錄，確認 Session 仍有效（未登出、未超過絕對期限、`authVersion` 未變），否則 `401 AUTH_INVALID`。個別分段寫入不檢查，以把 R2 讀取留在 Free 方案內；登出後寫入的分段無法發布，因為完成會失敗。閒置時間不算登出。已在進行中的單次寫入不保證會停止。

### 取件與下載

| # | 方法 | 路徑 | 權限 | 狀態 | 說明 |
|---|---|---|---|---|---|
| 46 | POST | `/api/retrieve` | 公開（主體帶取件碼） | Implemented | `{"code":"AB12CD34"}` 回傳檔案清單與短期取件憑證：`{files:[{fileId, filename, size, kind?, modifiedAt?, reference?}], chestToken, expiryDate}`。取件碼是 8 個字元：大寫字母與數字，排除 `I` 與 `O`。逐用戶端與一個全域取件限制都會生效。引用跟隨目前內容；路徑不存在時無法下載。瀏覽分享資料夾時傳入 `folder:{rootId,path}`（相對於分享根目錄，空字串表示根目錄）及選用 `cursor`。回傳目前子項（含顯示用 `modifiedAt`）、子項 `reference:{rootId,path}` 及可為 null 的分頁 `cursor`。 |
| 47 | POST | `/api/download/authorize` | `Authorization: Bearer <取件憑證>` | Implemented | 主體 `{"fileId"}`，動態子檔另帶 `reference:{rootId,path}`。發出 60 秒 Cookie，範圍限 `/api/download/<fileId>`，屬性為 `HttpOnly; Secure; SameSite=Strict`。 |
| 48 | GET | `/api/download/{fileId}` | 下載 Cookie | Implemented | 以安全 `Content-Disposition` 串流檔案為附件。不接受 `?token=`、`?filename=` 或 Bearer。上傳分享檔案及引用檔案依儲存端能力支援單一 `Range`（`206`；超出範圍為 `416`），`If-Range` 必須符合目前版本。 |
| 47a | HEAD | `/api/download/{fileId}` | 下載 Cookie | Implemented | 與 GET 相同的授權，回傳檔案標頭但不含主體。 |
| 47b | POST | `/api/download/bundle` | `Authorization: Bearer <取件憑證>` | Implemented | 將分享中目前可下載的每個檔案串流成一個 zip（含暫存上傳與即時引用，跳過已失效者），檔名採用 manifest 的顯示名稱。可選 JSON 內文 `{dir}` 選取上傳項目顯示名稱資料夾，或 `{folder:{rootId,path}}` 選取即時資料夾。請求時列舉目前子項，按需開啟檔案串流；項目為存放不壓縮。內容超過 1 GiB 回 `413`。 |
| 47c | POST | `/api/download/bundle/authorize` | Bearer retrieval token | Implemented | 指定分享或資料夾，回 60 秒授權 `{url}`。 |
| 47d | GET | `/api/download/bundle?token=` | Scoped bundle token | Implemented | 串流 ZIP；重查分享有效性，無需瀏覽器 Blob。 |

## 範例

### GET /api/auth/methods

```http
200 OK
Cache-Control: no-store

{"setup":"ready","methods":{"password":{"enabled":true},"totp":{"enabled":false},"passkey":{"enabled":false}}}
```

`setup` 是下列之一：

- `ready` — Owner 已存在，顯示一般登入。
- `initializing` — 另一個請求正在建立 Owner，稍後再試。
- `password-missing` — 沒有 Owner，且首次設定尚未啟動。
- `recovery-required` — 首次設定中斷；部署者依 [RECOVERY.zh-Hant.md](RECOVERY.zh-Hant.md) 處理。
- `failed` — 這次未完成、未領取任何東西，可重試。

Owner 一旦存在，初始密碼永遠不會覆寫或重新開啟它。回應絕不包含密碼雜湊、密封種子、公開金鑰或憑證 id。

### POST /api/auth/login/password

```http
200 OK
Set-Cookie: __Host-filego_owner=<opaque>; HttpOnly; Secure; SameSite=Strict; Path=/

{"authenticated":true}
```

失敗：`401 {"error":"Invalid credentials","code":"AUTH_INVALID_CREDENTIALS"}`。鎖定：`429 {"error":"Please try again later","code":"AUTH_TEMPORARILY_LOCKED"}`，附正的 `Retry-After`。

### POST /api/upload-sessions/{id}/complete

分享請求：`{"fileIds":["…"],"validityDays":7}`。`validityDays` 只接受 `1`、`3`、`7`、`14`、`30`、`90` 或 `-1`（永久）；其他值回 `400 INVALID_REQUEST`。永久分享的 `expiryDate` 是 `null`。

```http
200 OK
{"retrievalCode":"AB12CD34","expiryDate":"2026-12-10T00:00:00.000Z"}
```

失敗：`404 {"error":"Session not found or already completed","code":"SESSION_NOT_FOUND"}`。

### POST /api/retrieve

```http
POST /api/retrieve
Content-Type: application/json

{"code":"AB12CD34"}

200 OK
{"files":[{"fileId":"<uuid>","filename":"a.txt","size":12}],"chestToken":"<短期取件憑證>","expiryDate":null}
```

失敗：`400 {"error":"Invalid retrieval code format","code":"INVALID_CODE"}`。找不到或已過期：`404 {"error":"Retrieval code not found or expired","code":"CHEST_NOT_FOUND"}`。

### POST /api/download/authorize 與 GET /api/download/{fileId}

```http
POST /api/download/authorize
Authorization: Bearer <取件憑證>
Content-Type: application/json

{"fileId":"<uuid>"}

200 OK
Set-Cookie: filego_dl_<fileId>=<短期>; HttpOnly; Secure; SameSite=Strict; Path=/api/download/<fileId>; Max-Age=60
```

```http
GET /api/download/<fileId>
Cookie: filego_dl_<fileId>=<短期>

200 OK
Content-Disposition: attachment; filename="safe.txt"; filename*=UTF-8''...
Content-Type: application/octet-stream
```

取件憑證只授權自己分享內的檔案。下載 Cookie 只授權一個檔案 60 秒，並在請求時再次檢查；到期、撤銷與引用版本變更會立即生效。


## 批次複製與移動

瀏覽器逐項驅動 `/copy` 或 `/move`；`202 state:continue` 必須傳回 `operationId` 與 `cursor`。`stage:delete` 表示複製成功、等待刪除來源；可於 24 小時內只重試此階段。小型批次 API 的每項 copy/move 可帶 `targetStorageId`。大型檔案走單項 API。停止於請求間生效。

列表及 stat 以 id 即時解析。批次傳輸以 id 即時解析，改綁後下個請求沿用目前目錄。`overwrite:true` 以物件／檔案系統提交或支援的 WebDAV MOVE 取代檔案，不覆寫目錄。重試不重複完成項目，也不自動覆寫既有目的檔；刪除游標遺失或過期時需手動核對兩端。Rclone 啟用需要 v1.60.0 以上及所需 RC 方法，安裝器使用 v1.72.1。
