# FileGo

[English](README.md) | [繁體中文](README.zh-Hant.md) | [日本語](README.ja.md)

[![Deploy with TapDeploy](https://raw.githubusercontent.com/lpyedge/TapDeploy/master/src/web/public/button.svg)](https://tapdeploy.27070.com/?config=https%3A%2F%2Fraw.githubusercontent.com%2Flpyedge%2FFileGo%2Fmain%2Fscripts%2Ftapdeploy.config.json)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lpyedge/FileGo)

## Product

FileGo is a lightweight, self-hosted file manager and code-based sharing tool for one owner. My Files keeps permanent files; New share combines text notes with live references to My Files. Recipients enter an eight-character code or open a retrieval link without an account. Share expiry options are 1, 3, 7, 14, 30, 90 days or permanent. The owner can extend and revoke access. There is no multi-user collaboration, synchronization daemon or public upload service.

## Screenshots

<p><img src="docs/screenshots/portal-en.png" alt="My Files and the New share window" width="49%"></p>
<p><img src="docs/screenshots/security-settings-en.png" alt="Security settings" width="49%"> <img src="docs/screenshots/retrieve-en.png" alt="Retrieval page" width="49%"></p>
<p><img src="docs/screenshots/portal-en-mobile.png" alt="My Files on a phone" width="220"> <img src="docs/screenshots/retrieve-en-mobile.png" alt="Retrieval page on a phone" width="220"></p>

## Install

FileGo runs on Cloudflare Workers or any server with Node.js 24 / Docker. Pick a path in [deployment](DEPLOYMENT.md) (TapDeploy one-click, Deploy to Cloudflare, Docker, Compose) — the installer creates the signing secret and the first Owner password for you. Deploy from source with `npm run deploy`. Password, authenticator (TOTP) and passkey are independent sign-in methods: TOTP is **not** a second step after the password.

## Storage

| Provider | Native implementation | Workers | Node/Docker |
| --- | --- | --- | --- |
| R2 bucket/prefix (any number of bound buckets) | R2 Binding | Yes | Via S3 endpoint |
| S3-compatible | HTTP / SigV4 | Yes | Yes |
| WebDAV | HTTP WebDAV | Yes | Yes |
| Local | Native filesystem | No | Yes |
| Rclone RC | Optional Node RC process | No | Optional |

All file operations use one application Driver. Rclone is disabled by default; R2, S3, WebDAV and Local never depend on it. The optional RC extension (`rclone` in `config.json`) provides read/write, native copy/move and delete where the remote permits them. The Web UI lists installed, approved standalone remote backends (including Drive, OneDrive, Dropbox, S3, WebDAV, SFTP, Azure, B2 and others). Host filesystem/wrapper backends and command/file configuration fields are restricted. Native providers may be added and tested in Providers. Non-built-in native providers can be edited or removed; deleting a configuration does not delete data. Extra providers are read-only by default. Credentials remain on the server.

Workers default to one private R2 bucket with My Files under `files/` and extra R2 mounts under `mounts/`. Node stores user files as ordinary files in `myfiles/`, share uploads/staging in `shares/`, and control data in `state/`. Never mount the control directory as a provider.

## File operations and uploads

Search in My Files checks all pages of the current folder without entering subfolders. The upload icon opens progress details. Cancelling before the current batch is saved keeps files from earlier batches. The latest 20 upload results are stored in this browser only.

Click the provider or directory to enter; use checkboxes to select. Browse, preview, download, create folders, edit supported text files, delete, copy, move and share. The UI respects provider capabilities. Files up to 20 MiB use ordinary upload; regular requests are capped at 64 MiB. Larger files use 20 MiB parts, three concurrent uploads. R2/S3/Local write directly to the target multipart; WebDAV/RC assemble temporary parts in R2 or local disk and stream the whole file to the destination. The Workers 100 MB incoming request ceiling still applies to a single HTTP request. Remote limits and Worker quotas remain.

Select multiple files/folders, choose another Provider and destination, and copy or move. Data travels server-to-server, using native operations where available (same-filesystem directory rename, WebDAV MOVE where the server offers it, S3 UploadPartCopy above 5 GiB); large ranged transfers use signed continuations. Other directories expand into a bounded sequential queue, including empty folders. No path locks. Destinations are not silently overwritten. Explicit replacement writes the new content through an atomic object/filesystem commit or a staged WebDAV MOVE; unsupported providers refuse replacement. Remote server semantics apply. The **Copy / move history** button shows running, pending, completed, failed and skipped steps, source/target paths and completed bytes. Stop takes effect between requests; retry one or all unfinished steps, without repeating completed files. Cross-provider moves separate copy and source removal; a signed 24-hour continuation permits deletion-only retry after checking both representations. Empty source directories are removed only after successful descendants. Each batch is bound to its source and destination configuration. A binding change stops the batch. History is saved on the server (the 30 most recent finished records), so every browser shows the same records. On the Node/Docker runtime the server runs the batch in the background: closing the browser does not interrupt it, and after a server restart whatever was running is marked failed and waits for a retry (nothing resumes by itself). On Workers the browser drives the batch and writes every change back: keep the tab open (closing it asks for confirmation and interrupts the batch); after about 45 seconds without activity another browser shows the unfinished files as failed and can retry them. Both My Files and public share ZIP use short authorized URLs and stream through the browser download manager.

The destination picker can load additional folders at the root and within expanded folders. If transfer history cannot be loaded, it shows an error and a retry instead of an empty history.

## Sharing

| Mode | Behavior | Expire/revoke |
| --- | --- | --- |
| Text | Share-owned text notes | Remove the shared text |
| Live file/folder reference | Current content at the selected path | Remove access only |

Edits and same-path replacement remain visible. A moved or deleted path is unavailable; recreating it with the same kind restores the reference while valid. Folder references save the root only: current children, additions, modifications, deletions and nested directories appear on browsing/refresh. Directory ZIP enumerates current entries; no background synchronization. Empty folders are browsable. A share can contain references from multiple providers mixed with text notes. **Share folders only if their future contents may also be shared.** Access is scoped to the shared root. References resolve the current provider by ID, so changing its binding may expose content at the same path in the new location. Revoking a reference never deletes source data.

## Security and operation

HTTPS, Owner-only write APIs, CSRF/origin checks, recent reauthentication for sensitive configuration, path isolation, three rate limiters (login, per-client and global retrieval). Signing-secret rotation rewraps an independent data key; old sessions expire, password/TOTP/provider credentials remain usable. Back up the private state, user files and secret together. No offline password reset. See [deployment and recovery](DEPLOYMENT.md).

Sessions last 24 hours; share ZIP is limited to 1 GiB and directory traversal to 1,000 entries. Uploaded share files and file references support HEAD and single-range downloads, subject to provider capability; Rclone forwards Range and accepts only a verified partial response. Batch scanning is capped at 10,000 steps per selected root; history is kept on the server. Single-stream copies cannot report continuous byte progress; progress advances at response/part boundaries. A plain WebDAV server must accept the full outbound PUT. Very large files are not guaranteed on Workers Free. Use history to retry failed/skipped steps. If a request outcome is unknown and the destination exists without a valid deletion continuation, inspect both paths before resolving the conflict; the retry does not overwrite or delete it. Expired continuation tokens require manual reconciliation. Use bucket lifecycle rules for abandoned multipart uploads. Verify the deployment with isolated data before production.

## Development

The same-origin HTTP API lives under `/api/`. Owner operations use the owner cookie; mutations also require the matching `Origin` and `X-FileGo-CSRF` from `/api/auth/session`. Retrieval uses `POST /api/retrieve`, followed by `/api/download/authorize` and a scoped download cookie. Sensitive responses are `no-store`; errors return `{error, code}`. Current routes and authorization checks are covered by `test/contracts/routes.ts` and the contract tests.

```bash
npm ci
npm run setup:local
npm run preview
npm run typecheck
npm test
npm run build
npm run build:server
```

[Deployment](DEPLOYMENT.md) · [License](LICENSE)
