# API reference

[English](API.md) | [繁體中文](API.zh-Hant.md)

FileGo's browser application and the Worker share one origin. Every API route is under `/api/*`; every other path is served as a static asset. There are **no CORS headers**: a browser page on another origin cannot call these routes with the Owner cookie.

## Common rules

- **Error format** for every 4xx/5xx response:

  ```json
  { "error": "safe message", "code": "FIXED_CODE" }
  ```

  `error` is for people reading logs. The interface translates by `code` alone. It never contains a stack trace, an R2 key, a secret, a password, a retrieval code or a cookie.
- **Caching**: authenticated responses and sensitive public responses (sign-in, retrieval, download authorization) use `Cache-Control: no-store`. Every API response carries `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- **Never in a URL**: a password, one-time code, session cookie, upload token, retrieval code or file download credential. ZIP authorization is a separate, narrowly scoped 60-second URL; do not log it. `/retrieve/#CODE` keeps the code in the URL fragment, which a browser does not send to the server.
- **HTTPS only, except local development.** Every non-local `http://` URL answers `301` to the same `https://` URL with `Strict-Transport-Security` (`max-age=31536000; includeSubDomains`); `http://localhost` (dev servers, tests) is left alone. The Node/Docker runtime serves HTTPS only with a self-signed pair by default (see [DEPLOYMENT.md](../DEPLOYMENT.md#5-docker-and-compose)); Cloudflare serves HTTPS in front of the Worker.
- **Owner cookie and CSRF**: a signed-in request uses the `__Host-filego_owner` cookie. Routes that change state through that cookie also require a matching `Origin` and the `X-FileGo-CSRF` header, whose value comes from `GET /api/auth/session`.
- **Recent re-entry**: sensitive security changes require a password, authenticator code or passkey re-entry within the previous 5 minutes. Otherwise the answer is `403 REAUTH_REQUIRED`.
- **Request limits**: JSON bodies are at most 256 KiB, except multipart completion, which may hold 10,000 ETags (4 MiB), and the managed-file save (`PUT /api/admin/files/content`), whose content is bounded at 5 MiB of file bytes (a base64 body may be about a third larger on the wire). A copy/move continuation may also use a 4 MiB JSON body. A numbered upload part may not exceed 20 MiB or the declared file size, whichever is smaller. Upload parts are checked against the bytes received, including requests without `Content-Length`.
- **Status codes**: `400` malformed request or invalid state input · `401` not signed in or invalid credential · `403` permission, CSRF, Origin, re-entry or read-only storage · `404` not found, or an expired/revoked object (one answer for both, so existence cannot be enumerated) · `409` state or CAS conflict · `416` unsatisfiable range · `422` directory transfer needs the item queue · `413` over a limit · `429` rate limited or locked · `500` internal error · `501` the storage does not support the capability · `503` the storage is configured but unavailable.

## Error codes

| code | HTTP | Meaning |
|---|---|---|
| `INVALID_REQUEST` | 400 | The request format or a field is not valid |
| `INVALID_CODE` | 400 | The retrieval code format is not valid |
| `INVALID_SESSION` | 400 | The upload session ID and token do not match |
| `INVALID_PATH` | 400 | A managed-file path or name is not valid (traversal, dot segments, control characters, over the limit) |
| `INVALID_CURSOR` | 400 | A listing cursor is not valid for this storage |
| `EMPTY_CHEST` | 400 | A share was completed with no file or text item |
| `FILENAME_TOO_LONG` | 400 | A file name is over 255 UTF-8 bytes (a relative share path counts its whole length) |
| `FILE_NOT_IN_SESSION` | 400 | The submitted file does not belong to this session |
| `SIZE_MISMATCH` | 400 | The uploaded size does not match the declaration |
| `PASSKEY_VERIFY_FAILED` | 400 | The passkey assertion did not verify |
| `TOTP_CODE_INVALID` | 400 | The authenticator code is not valid for this time step |
| `PASSWORD_MISMATCH` | 400 | The current password is not correct |
| `PASSWORD_TOO_SHORT` / `PASSWORD_TOO_LONG` | 400 | The new password is outside 8–1024 characters |
| `PASSWORD_NEEDS_LETTER_AND_DIGIT` | 400 | The new password does not contain both a letter and a digit |
| `PASSWORD_TOO_WEAK` | 400 | The new password is an obvious or repeated value |
| `PASSWORD_UNCHANGED` | 400 | The new password equals the current one |
| `CHALLENGE_INVALID` | 400 | The one-time challenge expired, was already used, or does not match |
| `AUTH_REQUIRED` | 401 | Authentication is missing |
| `AUTH_INVALID` | 401 | Authentication failed (token, cookie or owner session invalid/expired) |
| `AUTH_INVALID_CREDENTIALS` | 401 | Password, authenticator code or passkey verification failed |
| `AUTH_METHOD_DISABLED` | 403 | That sign-in method is switched off |
| `CSRF_REJECTED` | 403 | Origin or the CSRF header does not match |
| `PASSKEY_DOMAIN_MISMATCH` | 403 | This hostname is not the configured `PASSKEY_RP_ID` |
| `REAUTH_REQUIRED` | 403 | A recent re-entry is needed (5 minutes) |
| `REAUTH_METHOD_REQUIRED` | 403 | The re-entry must use the method this change needs |
| `REAUTH_OTHER_METHOD_REQUIRED` | 403 | Switching a method off needs a re-entry through a method that stays on |
| `TOKEN_MISMATCH` | 403 | The token and the session or file do not belong together |
| `STORAGE_READ_ONLY` | 403 | A write was attempted against a read-only storage |
| `LAST_AUTH_METHOD` | 409 | The last usable sign-in method cannot be switched off |
| `AUTH_METHOD_NOT_CONFIGURED` | 409 | Switching on a method that was never set up |
| `PASSKEY_ALREADY_REGISTERED` | 409 | That passkey is already registered |
| `CONFLICT` | 409 | A conditional write lost a CAS race; read again and retry |
| `MULTIPART_CLOSED` | 409 | The multipart upload is no longer open |
| `DIRECTORY_NOT_EMPTY` | 409 | A directory delete without `recursive` found content |
| `SHARE_EXPIRED` | 409 | The share already expired and cannot be extended |
| `FILE_VERSION_CHANGED` | 409 | The object changed after the version the caller read |
| `PATH_CONFLICT` | 409 | A file or directory already exists at the destination with different content |
| `STORAGE_CHANGED` | 409 | A transfer cursor was resumed on a driver that cannot continue it |
| `SHARE_NOT_FOUND` | 404 | No live share with that session id |
| `FILE_NOT_FOUND` | 404 | The file does not exist or is not in this share |
| `CHEST_NOT_FOUND` | 404 | The retrieval code does not exist or has expired |
| `SESSION_NOT_FOUND` | 404 | The upload session does not exist or is already completed |
| `UPLOAD_NOT_FOUND` | 404 | The multipart upload does not exist |
| `STORAGE_NOT_FOUND` | 404 | The named storage is not configured |
| `PASSKEY_NOT_FOUND` | 404 | No such passkey credential |
| `NOT_FOUND` | 404 | No route matches |
| `PAYLOAD_TOO_LARGE` | 413 | Over a request body or file size limit |
| `STORAGE_UPLOAD_REJECTED` | 413 | The destination refused an upload; check its size limit, quota and proxy settings |
| `FILE_TOO_LARGE` | 413 | A regular upload is over the small-file limit |
| `TOO_MANY_FILES` | 413 | Over 100 files in one upload session |
| `SESSION_QUOTA_EXCEEDED` | 413 | Over the 200 GiB upload-session total |
| `TEXT_TOO_LARGE` | 413 | A text item is over 5 MiB |
| `DIRECTORY_TOO_LARGE` | 413 | A recursive delete or batch exceeds the per-request entry limit |
| `AUTH_TEMPORARILY_LOCKED` | 429 | The method is paused after repeated failures, with `Retry-After` |
| `RATE_LIMITED` | 429 | The client or the shared retrieval budget is over its rate limit, with `Retry-After` |
| `CAPABILITY_NOT_SUPPORTED` | 501 | The storage does not provide the capability the operation needs |
| `STORAGE_UNAVAILABLE` | 503 | The storage is configured but cannot be used (missing credentials, wrong runtime, driver failure) |
| `AUTH_NOT_CONFIGURED` | 500 | The signing root needed for this method is missing or unusable |
| `SERVER_MISCONFIGURED` | 500 | `JWT_SECRET` is missing, too short or still an example value |
| `RATE_LIMIT_NOT_CONFIGURED` | 500 | A required rate-limit binding is missing |
| `CODE_GENERATION_FAILED` | 500 | No retrieval code could be allocated after repeated collisions |
| `KEYRING_LOCKED` | 500 | The data key cannot be opened with the configured secrets |
| `INTERNAL_ERROR` | 500 | Any other error (fixed message, details only in logs) |

## Endpoints


### Public and sign-in

| # | Method | Path | Permission | Status | Notes |
|---|---|---|---|---|---|
| 1 | GET | `/api/auth/methods` | Public | Implemented | Returns the setup state and an enabled flag for password, authenticator and passkey. On a fresh installation with first setup armed (`SETUP_ARMED`), the first call creates the Owner. Setup uses a supplied valid owner password or generates one in the private control object `auth/initial-owner-password.txt`. |
| 3 | GET | `/api/auth/session` | Owner cookie | Implemented | Returns `{authenticated, csrfToken?}`. The CSRF token is required by every state-changing cookie route. |
| 4 | POST | `/api/auth/logout` | Owner cookie + CSRF | Implemented | Revokes the current session. |
| 5 | POST | `/api/auth/login/password` | Public | Implemented | On success, issues the Owner cookie. |
| 6 | POST | `/api/auth/login/totp` | Public | Implemented | An authenticator code signs in on its own (not a second step after a password). |
| 7 | POST | `/api/auth/passkey/login/options` | Public | Implemented | One-time WebAuthn challenge. |
| 8 | POST | `/api/auth/passkey/login/verify` | Public | Implemented | On success, issues the Owner cookie. |
| 9 | POST | `/api/auth/reauth/password` | Owner cookie + CSRF | Implemented | Re-enters the password inside a signed-in session. |
| 10 | POST | `/api/auth/reauth/totp` | Owner cookie + CSRF | Implemented | Re-enters an authenticator code. |
| 11 | POST | `/api/auth/reauth/passkey/options` | Owner cookie + CSRF | Implemented | Re-entry challenge. A method that is switched off answers `403 AUTH_METHOD_DISABLED`. |
| 12 | POST | `/api/auth/reauth/passkey/verify` | Owner cookie + CSRF | Implemented | Completes the re-entry. |

### Owner security settings

| # | Method | Path | Permission | Status | Notes |
|---|---|---|---|---|---|
| 13 | GET | `/api/admin/security` | Owner cookie | Implemented | Returns a summary only, never hashes, seeds or public keys. |
| 14 | PATCH | `/api/admin/security/methods` | Owner cookie + CSRF + recent re-entry | Implemented | `{method, enabled}`, one method at a time. Switching off needs a re-entry through a method that stays on, otherwise `403 REAUTH_OTHER_METHOD_REQUIRED`. The last usable method cannot be switched off (`409 LAST_AUTH_METHOD`). |
| 15 | POST | `/api/admin/security/password` | Owner cookie + CSRF + recent re-entry | Implemented | Changes the password and rotates the session. At least 8 characters, both a letter and a digit, not an obvious or repeated value (`PASSWORD_TOO_SHORT`, `PASSWORD_NEEDS_LETTER_AND_DIGIT`, `PASSWORD_TOO_WEAK`). |
| 16 | POST | `/api/admin/security/totp/prepare` | Owner cookie + CSRF + recent re-entry | Implemented | Creates a new seed and a one-time confirmation challenge. |
| 17 | POST | `/api/admin/security/totp/confirm` | Owner cookie + CSRF + recent re-entry | Implemented | Verifies a code and switches the authenticator on. |
| 18 | POST | `/api/admin/passkeys/register/options` | Owner cookie + CSRF + recent re-entry | Implemented | Registration challenge. |
| 19 | POST | `/api/admin/passkeys/register/verify` | Owner cookie + CSRF + recent re-entry | Implemented | Adds a credential. |
| 20 | DELETE | `/api/admin/passkeys/{id}` | Owner cookie + CSRF + recent re-entry | Implemented | Removes one passkey. Removing the last passkey switches the method off, so the re-entry must have used another method (`403 REAUTH_OTHER_METHOD_REQUIRED`). |
| 21 | PATCH | `/api/admin/passkeys/{id}` | Owner cookie + CSRF | Implemented | Renames one passkey (`{label}`, trimmed, max 64 characters, blank becomes `Passkey`). The label is display-only: the session is not rotated. Unknown id answers `404 PASSKEY_NOT_FOUND`. |

### Owner share records

The share-records UI searches and sorts only records already loaded; a remaining cursor means more records may exist. Revoking a share removes its shared text, but does not delete referenced My Files content. Downloads already in progress may continue.

| # | Method | Path | Permission | Status | Notes |
|---|---|---|---|---|---|
| 22 | GET | `/api/admin/shares?limit=&cursor=` | Owner cookie | Implemented | Current active shares; `limit` 1–50 (default 20). Returns `{shares:[{sessionId, retrievalCode, createdAt, expiresAt, fileCount, dirCount, totalSize}], cursor}`. `fileCount` counts top-level files (directories excluded), `dirCount` counts live folder references. `cursor` is `null` only on the last page; a page may hold fewer than `limit` items, so keep following it. Unfinished, expired, revoked or damaged records are not listed. `Cache-Control: no-store`. |
| 23 | PATCH | `/api/admin/shares/{sessionId}` | Owner cookie + CSRF | Implemented | Sets a new expiry on an unexpired share from now — `{validityDays: 1\|3\|7\|14\|30\|90\|-1}` — in either direction, or makes it permanent (`-1`). Already expired answers `409 SHARE_EXPIRED`; revoked, removed or unfinished `404 SHARE_NOT_FOUND`. Returns `{expiresAt}`. |
| 24 | DELETE | `/api/admin/shares/{sessionId}` | Owner cookie + CSRF | Implemented | Revokes a share: session `COMPLETED → REVOKED` (CAS, final state), then the code, index and files are removed. A download already in progress is not guaranteed to stop. No such live share answers `404 SHARE_NOT_FOUND`. |

### Owner managed files (My Files)

All managed-file endpoints are Owner-only. Reads need the Owner cookie; writes also need CSRF and a matching Origin. Paths are storage-relative logical paths: no leading slash, no `.`/`..`, no backslash or control characters; the root is the empty path. Nothing outside the storage's own root is reachable, and internal key ranges are never valid file paths.

| # | Method | Path | Permission | Status | Notes |
|---|---|---|---|---|---|
| 25 | GET | `/api/admin/storages` | Owner cookie | Implemented | Configured providers with `id`, name, type (`local`, `r2`, `s3`, `webdav`, `rclone-rc`), mode, read-only flag, the Rclone remote label and real capabilities (range, multipart, native copy/move, limits, `versionBoundRead`). Never returns credentials or endpoints. Every entry is an ordinary managed provider with no default flag and no reserved id: `id` is the key, `root`/path is the bound directory for that id. R2 accepts any non-empty prefix except control-plane ranges; same-directory bindings are allowed. An unusable entry is listed with `available: false`; its operations answer `503 STORAGE_UNAVAILABLE` and it never blocks the other providers. |
| 24a | POST | `/api/admin/storages/{id}/test` | Owner cookie + CSRF | Implemented | Probes one configured provider without moving any bytes (one listing under its root). Answers `{id, available, entries, latencyMs}`; a misconfigured entry answers `503 STORAGE_UNAVAILABLE`. |
| 24b | POST | `/api/admin/storages` | Owner cookie + CSRF | Implemented | Adds one Owner-managed provider (local, extra R2, S3, WebDAV or optional Rclone RC). Answers `201 {storage}`; `400 INVALID_REQUEST` when the definition is invalid or the id is taken, `409 CONFLICT` on a lost concurrent write. The definition is stored in the control plane; credential values are sealed server-side and never returned. An S3 mount needs its key pair inline before it can be saved. |
| 24c | DELETE | `/api/admin/storages/{id}` | Owner cookie + CSRF | Implemented | Removes a provider configuration, not its files. Resolution is live by id: existing shares, uploads and operations keep using the current binding. |
| 24h | GET | `/api/admin/storages/{id}` | Owner cookie | Implemented | Full non-secret definition plus live status, for the edit form. Endpoints are included; secret values never are, only which credential fields are set. Unknown ids answer `404 STORAGE_NOT_FOUND`. |
| 24i | PATCH | `/api/admin/storages/{id}` | Owner cookie + CSRF | Implemented | Updates provider settings; ID/type immutable. A location change affecting live shares returns `409 SHARES_CONFIRMATION_REQUIRED`, with an array of `{sessionId, title}` encoded in `error`. Retry with `shareDecision` (`keep` or `revoke`) and sorted `shareIds`. A changed affected-share list requires confirmation again. Revocation removes entire shares, including uploaded content. |
| 24p | POST | `/api/admin/storages/default` | Owner cookie + CSRF | [removed] | The default flag is gone: every admin file/share call names its own `storageId`, and the row answers `404 NOT_FOUND`. |
| 24q | POST | `/api/admin/files/bundle/authorize` | Owner cookie + CSRF | Implemented | `{storageId,dir}` or `{storageId,files:[{path,name}],filename}` returns `{url}` valid for 60 seconds. |
| 24qa | GET | `/api/admin/files/bundle?token=` | Owner cookie | Implemented | Streams the authorized ZIP. |
| 24ta | GET | `/api/admin/storages/r2-tree?binding=&path=` | Owner cookie | Implemented | Lists the folders (key prefixes) one level below `path` in an extra R2 bucket, for the provider form's folder picker; same `{path, parent, entries, truncated}` shape as `local-tree`. Only an extra bucket can be browsed, never `R2_STORAGE` or `R2_FILES`. |
| 24tb | GET | `/api/admin/storages/r2-buckets` | Owner cookie | Implemented | Lists the binding names of the extra R2 buckets bound to the Worker, found by type (never `R2_STORAGE` or `R2_FILES`), for the provider form's bucket picker. Empty on Node. A provider uses one with `binding` in its definition (`type: "r2"`, `root` may be empty for the whole bucket). |
| 24r | GET | `/api/admin/storages/local-tree?path=` | Owner cookie | Implemented | Lists subdirectories of one absolute server path (filesystem roots when omitted) for the provider form's clickable directory tree. Only the Node runtime provides it; elsewhere it answers `501`, and the control-plane state directory is never listable. |
| 24s | POST | `/api/admin/storages/local-tree` | Owner cookie + CSRF | Implemented | Creates one subdirectory (`{parent, name}`) for the picker so an empty folder can be bound directly. Same jail and runtime limits as listing. |
| 24j | GET | `/api/admin/rclone` | Owner cookie | Implemented | Node extension status; no release network check. Workers refuse. |
| 24k | POST | `/api/admin/rclone/install` | Owner cookie + CSRF | Implemented | Install pinned v1.72.1; verify checksum and binary. |
| 24l | POST | `/api/admin/rclone/update` | Owner cookie + CSRF | Implemented | Install the pinned version if newer than the installed version. |
| 24m | POST | `/api/admin/rclone/check-update` | Owner cookie + CSRF | Implemented | Explicit release check; recent reauth. |
| 24n | POST | `/api/admin/rclone/enable` | Owner cookie + CSRF | Implemented | Enable installed Rclone (v1.60.0 or later, with required RC methods); deployment opt-in required. |
| 24o | POST | `/api/admin/rclone/disable` | Owner cookie + CSRF | Implemented | Stop extension without deleting remote files. |
| 24t | GET | `/api/admin/rclone/providers` | Owner cookie | Implemented | Approved installed remote backend names. |
| 24u | POST | `/api/admin/rclone/sessions` | Owner cookie + CSRF | Implemented | Create configuration draft. |
| 24v | GET | `/api/admin/rclone/sessions/{uuid}` | Owner cookie | Implemented | Get current in-memory step. |
| 24w | POST | `/api/admin/rclone/sessions/{uuid}/answer` | Owner cookie + CSRF | Implemented | Submit expected step, revision, requestId, value or useDefault. |
| 24x | POST | `/api/admin/rclone/sessions/{uuid}/verify` | Owner cookie + CSRF | Implemented | Verify root. |
| 24y | POST | `/api/admin/rclone/sessions/{uuid}/commit` | Owner cookie + CSRF | Implemented | Activate a writable RC mount. |
| 24z | POST | `/api/admin/rclone/sessions/{uuid}/cancel` | Owner cookie + CSRF | Implemented | Cancel known draft, unknown outcome requires reconciliation. |
| 24aa | POST | `/api/admin/rclone/config/export` | Owner cookie + CSRF | Implemented | Export rclone auth as universal `rclone.conf` text (`{filename, content, remotes}`). Body `{storageId?}` exports one provider, otherwise all. Secrets are obscured but directly reusable by any rclone client; keep the file private. |
| 24ab | POST | `/api/admin/rclone/config/import` | Owner cookie + CSRF | Implemented | Import pasted `rclone.conf` text (`{content, displayName?, root?, readOnly?, storageId?}`). Without `storageId` creates one provider per `[section]`; with `storageId` replaces that provider's auth in place. Verifies the root before committing. |
| 26 | GET | `/api/admin/files?storageId=&path=&cursor=&limit=` | Owner cookie | Implemented | Lists one directory. One bounded page: `{storageId, path, entries:[{path,name,kind,size?,modifiedAt?,mimeType?,version?}], cursor}`. Directories come from the `/` delimiter and empty-directory markers. Follow `cursor` until it is `null`. |
| 25a | GET | `/api/admin/files/stat?storageId=&path=` | Owner cookie | Implemented | Exact path lookup, returns `{entry}` or `null` for transfer preflight. |
| 27 | GET | `/api/admin/files/content?storageId=&path=&disposition=` | Owner cookie | Implemented | Streams one file; `HEAD` returns the same headers with no body. One `Range` is honoured with a real `206` and `Content-Range`; an unsatisfiable range is `416` with `Content-Range: bytes */size`; a multi-range or unknown header is ignored and the full body is served with `200` (never a fake `206`). `If-Range` serves the range only for that exact version. `disposition=inline` is honoured only for the preview allowlist (PNG/JPEG/GIF/WebP/AVIF, audio, video, PDF, plain text) and carries `Content-Security-Policy: sandbox`; SVG, HTML and everything else download as an attachment. |
| 26a | HEAD | `/api/admin/files/content?storageId=&path=` | Owner cookie | Implemented | Same authorization and headers as GET, without the body. |
| 28 | PUT | `/api/admin/files/content` | Owner cookie + CSRF | Implemented | `{storageId, path, expectedVersion, content}` overwrites one file while it is still exactly `expectedVersion` (CAS via `onlyIf`); answers `{version, size}`. Send exactly one of `content` (UTF-8 text) or `contentBase64` (raw bytes, for text the browser encoded itself as GBK, Shift_JIS, UTF-16…; invalid base64 is `400`). The written bytes are bounded at 5 MiB (`413 PAYLOAD_TOO_LARGE` past it); a stale version answers `409 FILE_VERSION_CHANGED` and changes nothing. Storages without conditional writes refuse with `501 CAPABILITY_NOT_SUPPORTED`. |
| 29 | POST | `/api/admin/files/mkdir` | Owner cookie + CSRF | Implemented | `{storageId, path}` creates one directory (a zero-byte marker). `409 PATH_CONFLICT` when a file already has that path; an existing directory is accepted. |
| 30 | POST | `/api/admin/files/delete` | Owner cookie + CSRF | Implemented | `{storageId, path, expectedVersion?, expectedKind?, recursive?}`. A file is deleted only while it is still `expectedVersion` when one is given. A directory must be empty unless `recursive` is true; a recursive delete is bounded (1,000 entries) and refuses before deleting anything when over the limit. The root cannot be deleted. |
| 31 | POST | `/api/admin/files/copy` | Owner cookie + CSRF | Implemented | With `{storageId, targetStorageId, source, target, expectedVersion?, operationId?, cursor?, abort?, overwrite?}`, streams on the server. `202` returns `state:continue`, `operationId` and signed `cursor`; repeat with the same paths/IDs and cursor. `200` returns `done` or `cancelled`. `abort:true` with a valid cursor aborts unfinished multipart. If `targetStorageId` is omitted, use the same storage. Explicit `overwrite:true` replaces a file through commit or supported staged MOVE; directories are not overwritten. |
| 32 | POST | `/api/admin/files/move` | Owner cookie + CSRF | Implemented | Same as copy; source removal follows destination success and source-version checks. Renaming within a directory is a move. |
| 33 | POST | `/api/admin/files/batch` | Owner cookie + CSRF | Implemented | `{storageId, operations:[{action:'delete'\|'mkdir'\|'copy'\|'move', ...}]}` (at most 50). Not atomic: returns one result per item, `{action, ok, code?}`. |
| 33a | GET | `/api/admin/transfers` | Owner cookie | Implemented | Copy / move history: `{records, runner}`. `runner` is `server` (Node/Docker: the server executes batches) or `browser` (Workers: the browser drives them). A record that claims to be running with no driver left is settled first: every unfinished file becomes `failed` (`TRANSFER_INTERRUPTED`). |
| 33b | POST | `/api/admin/transfers` | Owner cookie + CSRF | Implemented | Creates a waiting record from `{kind, sourceStorageId, destStorageId, destDir, name, overwrite, files}` (at most 10,000 files; paths validated). Answers `201 {record}`. Finished records beyond the newest 30 are pruned. |
| 33c | PUT | `/api/admin/transfers/{id}` | Owner cookie + CSRF | Implemented | Browser-driven mode only: the driving browser writes the whole record back with a `driverId`. A second browser within 45 seconds of the last write gets `409 TRANSFER_BUSY`; `409 TRANSFER_SERVER_MANAGED` when a server runner exists. |
| 33d | DELETE | `/api/admin/transfers/{id}` | Owner cookie + CSRF | Implemented | Removes one record; `409 TRANSFER_ACTIVE` while it is running. |
| 33e | POST | `/api/admin/transfers/clear-finished` | Owner cookie + CSRF | Implemented | Removes every record that finished without a failure or a skip. |
| 33f | POST | `/api/admin/transfers/{id}/run` | Owner cookie + CSRF | Implemented | Server runner only: queues the unfinished files of a record (or only `{indices}`) and answers `202`. The batch runs in the background, one at a time, and continues if the owner signs out. `422 CAPABILITY_NOT_SUPPORTED` without a runner. |
| 33g | POST | `/api/admin/transfers/retry-all` | Owner cookie + CSRF | Implemented | Server runner only: queues every record that has failed or skipped files, oldest first. |
| 33h | POST | `/api/admin/transfers/{id}/stop` | Owner cookie + CSRF | Implemented | Server runner only: stops the running record after its current request, or removes a queued one. |
| 37 | POST | `/api/admin/files/share` | Owner cookie + CSRF | Implemented | `{storageId, paths, validityDays?}` creates a reference share: a retrieval code whose entries point at managed files or directory roots; nothing is copied. References follow the current content, including future additions inside a shared directory. A moved or deleted path is unavailable; each read resolves the provider's current binding by ID, which can expose content at the same path after a configuration change. Revoking or expiring the share deletes only the reference, never the source file. Answers `{retrievalCode, expiryDate, storageId, files:[{fileId, path}]}`. |

### Upload

| # | Method | Path | Permission | Status | Notes |
|---|---|---|---|---|---|
| 38 | POST | `/api/upload-sessions` | Owner cookie + CSRF | Implemented | Returns `{sessionId, uploadToken, expiresIn}`. `expiresIn` is 86400 seconds (24 hours). An optional `target` makes the session a My Files upload: `{"target":{"kind":"files","storageId":"r2","directory":"Documents"}}`. |
| 39 | POST | `/api/upload-sessions/{id}/files` | Upload token | Implemented | Adds regular files and text items. Files over 20 MiB must use multipart. A file name may be a relative path (`plans/note.txt`, total at most 255 UTF-8 bytes) so a dropped folder keeps its structure; the retrieval page renders it as a folder tree. |
| 40 | POST | `/api/upload-sessions/{id}/multipart/create` | Upload token | Implemented | Declares one multipart file (up to 10,000 parts, each at most 20 MiB). The file name follows the same relative-path rule as regular uploads. |
| 41 | PUT | `/api/upload-sessions/{id}/multipart/{fileId}/parts/{n}` | Multipart token | Implemented | Writes one numbered part. `n` is digits only. |
| 42 | POST | `/api/upload-sessions/{id}/multipart/{fileId}/abort` | Multipart token | Implemented | Releases an unfinished multipart upload. Still works after sign-out, only to release resources. |
| 43 | POST | `/api/upload-sessions/{id}/multipart/{fileId}/complete` | Multipart token | Implemented | Completes one multipart file; the total size must match the declaration (`SIZE_MISMATCH`). |
| 44 | POST | `/api/upload-sessions/{id}/cancel` | Upload token | Implemented | Cancels an unfinished session and releases its resources. Still works after sign-out. |
| 45 | POST | `/api/upload-sessions/{id}/complete` | Upload token | Implemented | Share: `{fileIds,referencePaths?,validityDays}` (reference entries may name different providers) returns `{retrievalCode,expiryDate}`. My Files: `{fileIds}` closes direct writes and returns `{published:true,storageId,directory,files:[{path,size}]}`. Completed files are not rolled back. |

Upload tokens carry `osh`, the SHA-256 of the Owner-session id that issued them (never the cookie). File upload, multipart create, multipart complete and session complete re-read the Owner session and owner record to confirm the session is still valid (not signed out, not past the absolute lifetime, `authVersion` unchanged), otherwise `401 AUTH_INVALID`. Individual part writes are not checked, to keep R2 reads within the Free plan; a part written after sign-out cannot be published because completion fails. Idle time does not count as signed out. A single write already in progress is not guaranteed to stop.

### Retrieval and download

| # | Method | Path | Permission | Status | Notes |
|---|---|---|---|---|---|
| 46 | POST | `/api/retrieve` | Public (the body holds the retrieval code) | Implemented | `{"code":"AB12CD34"}` returns the file list and a short-lived retrieval credential: `{files:[{fileId, filename, size, kind?, modifiedAt?, reference?}], chestToken, expiryDate}`. A code is 8 characters: upper-case letters and digits, excluding `I` and `O`. Per-client and one global retrieval limit apply. References follow current bytes; missing paths are unavailable. To browse a shared directory, pass `folder:{rootId,path}` (path relative to the shared root, empty for root) and optional `cursor`. The response has current children, `kind`, child `reference:{rootId,path}` and a nullable `cursor` for the next page. |
| 47 | POST | `/api/download/authorize` | `Authorization: Bearer <retrieval credential>` | Implemented | Body `{"fileId"}` with `reference:{rootId,path}` for a dynamic child. Issues a 60-second cookie scoped to `/api/download/<fileId>`, with `HttpOnly; Secure; SameSite=Strict`. |
| 48 | GET | `/api/download/{fileId}` | Download cookie | Implemented | Streams the file as an attachment with a safe `Content-Disposition`. Does not accept `?token=`, `?filename=` or Bearer. Share-owned and referenced files support one `Range` where the provider supports it (`206`, or `416` if unsatisfiable); `If-Range` requires the current version. |
| 47a | HEAD | `/api/download/{fileId}` | Download cookie | Implemented | Same authorization as GET; returns file headers without the body. |
| 47b | POST | `/api/download/bundle` | `Authorization: Bearer <retrieval credential>` | Implemented | Streams one zip holding every currently downloadable file of the share (staged uploads plus live references, unavailable references skipped), named by the manifest's display names. An optional JSON body `{dir}` selects a folder of uploaded display names, or `{folder:{rootId,path}}` selects a live directory. Live directory contents are enumerated when requested; file bodies are opened lazily and streamed. Entries are stored, not deflated. Over 1 GiB of total content answers `413`. |
| 47c | POST | `/api/download/bundle/authorize` | Bearer retrieval token | Implemented | Authorize share or folder scope; returns `{url}` valid for 60 seconds. |
| 47d | GET | `/api/download/bundle?token=` | Scoped bundle token | Implemented | Stream ZIP after rechecking share validity; no browser Blob. |

## Examples

### GET /api/auth/methods

```http
200 OK
Cache-Control: no-store

{"setup":"ready","methods":{"password":{"enabled":true},"totp":{"enabled":false},"passkey":{"enabled":false}}}
```

`setup` is one of:

- `ready` — the Owner exists; the ordinary sign-in is shown.
- `initializing` — another request is creating the Owner right now; try again shortly.
- `password-missing` — no Owner, and first setup is not armed yet.
- `recovery-required` — first setup was interrupted; the deployer follows [RECOVERY.md](RECOVERY.md).
- `failed` — not completed this time, nothing was claimed, and it can be retried.

Once the Owner exists, the initial password never overwrites or reopens it. The response never contains a password hash, sealed seed, public keys or credential ids.

### POST /api/auth/login/password

```http
200 OK
Set-Cookie: __Host-filego_owner=<opaque>; HttpOnly; Secure; SameSite=Strict; Path=/

{"authenticated":true}
```

Failure: `401 {"error":"Invalid credentials","code":"AUTH_INVALID_CREDENTIALS"}`. Locked: `429 {"error":"Please try again later","code":"AUTH_TEMPORARILY_LOCKED"}` with a positive `Retry-After`.

### POST /api/upload-sessions/{id}/complete

Request for a share: `{"fileIds":["…"],"validityDays":7}`. `validityDays` accepts only `1`, `3`, `7`, `14`, `30`, `90` or `-1` (permanent); any other value answers `400 INVALID_REQUEST`. A permanent share has `expiryDate: null`.

```http
200 OK
{"retrievalCode":"AB12CD34","expiryDate":"2026-12-10T00:00:00.000Z"}
```

Failure: `404 {"error":"Session not found or already completed","code":"SESSION_NOT_FOUND"}`.

### POST /api/retrieve

```http
POST /api/retrieve
Content-Type: application/json

{"code":"AB12CD34"}

200 OK
{"files":[{"fileId":"<uuid>","filename":"a.txt","size":12}],"chestToken":"<short-lived retrieval credential>","expiryDate":null}
```

Failure: `400 {"error":"Invalid retrieval code format","code":"INVALID_CODE"}`. Not found or expired: `404 {"error":"Retrieval code not found or expired","code":"CHEST_NOT_FOUND"}`.

### POST /api/download/authorize and GET /api/download/{fileId}

```http
POST /api/download/authorize
Authorization: Bearer <retrieval credential>
Content-Type: application/json

{"fileId":"<uuid>"}

200 OK
Set-Cookie: filego_dl_<fileId>=<short-lived>; HttpOnly; Secure; SameSite=Strict; Path=/api/download/<fileId>; Max-Age=60
```

```http
GET /api/download/<fileId>
Cookie: filego_dl_<fileId>=<short-lived>

200 OK
Content-Disposition: attachment; filename="safe.txt"; filename*=UTF-8''...
Content-Type: application/octet-stream
```

A retrieval credential authorizes only the files of its own share. A download cookie authorizes one file for 60 seconds and is checked again on the request; expiry, revocation and missing references are checked again on download. Reference content changes do not revoke a share.


## Batch copy and move

The browser drives `/copy` or `/move` per item. Repeat `202 state:continue` with `operationId` and `cursor`; `stage:delete` means copy finished and source removal can be retried for 24 hours. The small batch API also accepts a per-item `targetStorageId`. Large files use the single-item endpoint. Stop takes effect between requests. Resolution is live by id: rebinding a provider applies to the next request. Retries skip completed entries and never overwrite an existing destination without a new explicit operation. If a deletion cursor is missing or expired, inspect both sides manually.
