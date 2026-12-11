# FileGo operations

Use a private R2 bucket or an empty Node data directory. See [deployment](../DEPLOYMENT.md), [architecture](ARCHITECTURE.md) and [API](API.md).

## Custom domain

Configure HTTPS on the Worker or trusted Node reverse proxy. Do not publish the bucket itself. Keep Origin/CSRF checks; enable `trustForwardedHeaders` in `<data>/config.json` only behind a trusted proxy that replaces forwarded headers.

## Passkey domain

Set `PASSKEY_RP_ID` to your final hostname before registering passkeys. Keep a backup independent sign-in method. A passkey from a different domain cannot be used. See [recovery](RECOVERY.md).
Without a pinned id the relying party follows the request hostname, so register and sign in through the same address.
Some authenticator apps (for example Bitwarden) refuse a bare-IP relying party (`'rp.id' cannot be used with the current origin` in the console): on a LAN use the `filego.local` hostname instead (point it at the server in the hosts file; the bundled self-signed certificate already covers it) and keep using that hostname for passkey sign-ins. Platform authenticators generally accept either address, but a passkey created under one address never works under the other.

## Logs and the cleanup job

Workers: use the dashboard logs and `npx wrangler tail --format pretty`. Hourly cron removes expired or abandoned share-owned data, not live references or completed My Files. Node logs to standard output; the same cleanup runs periodically. Review quota and upstream errors, not secret values. Inspect the exact operation before deleting any data.

## What is stored and where

The control plane always lives in `R2_STORAGE` on Workers (`state/` under the Node system directory, `--data-dir` / `FILEGO_DATA_DIR`): `auth/`, `storages/`, `sessions/`, `codes/`, `transfers/`, expiry/pending/revoked indexes and maintenance records. Share and upload-session bytes live under top-level `<sessionId>/<fileId>` keys (Node: `shares/`). User file bytes live apart from it: in `R2_FILES` on Workers (`myfiles/` under the Node system directory), or in `R2_STORAGE` itself when no `R2_FILES` binding exists. Every R2 root is the bound directory for that id (any non-empty prefix except control-plane ranges). Point them elsewhere by binding another private bucket as `R2_FILES` (it must stay private too) in `wrangler.jsonc` (Workers). On Node the layout under the system directory is fixed, and the whole system directory (and anything containing it) is never a Local provider. Back up the control data, share bytes, user files and the signing secret together. The registry starts empty: create the first provider in Providers before uploading.

Moving an existing single-bucket deployment to split buckets is a one-time copy. Bind an empty private bucket as `R2_FILES`, then copy the file prefixes over before deploying, otherwise previously uploaded files stay behind in `R2_STORAGE` and disappear from listings:

```bash
export EP=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
aws s3 sync s3://filego/files/ s3://filego-files/files/ --endpoint-url "$EP"
aws s3 sync s3://filego/mounts/ s3://filego-files/mounts/ --endpoint-url "$EP"
```

Copy the top-level `<sessionId>/<fileId>` share objects too (or let old shares expire). Then deploy. The installer does not create the files bucket: create it once with `npx wrangler r2 bucket create filego-files` and confirm it is private (no public dev URL, no custom domains) exactly like the control bucket.

## Extra file storages (My Files)

Use Providers to add R2 (Workers: a prefix of the My Files bucket, or any extra R2 bucket bound to the Worker, found by type and never `R2_STORAGE` or `R2_FILES`; the root may be empty for the whole bucket), an S3 endpoint including a bucket of another account, WebDAV, or Local (Node only). Extra R2 buckets are only bound, never created or changed by FileGo; add them in TapDeploy (Additional resources) or as `r2_buckets` in `wrangler.jsonc` under any binding name. Extra providers default to read-only. Test access before saving. Credentials stay on the server. Deleting a provider removes configuration only. Existing references resolve the current provider by ID: changing or recreating its binding can expose content at the same path in the new location. Every provider, including any id `r2`, is deletable and editable. The local mount picker only offers directories under the allowed mount roots (`mountRoots` in `<data>/config.json`, default `/mnt`) and refuses the system directory with the reason.

The portal address bar mirrors the view as plain paths, so folders and pages are linkable: `/portal`, `/portal/files`, `/portal/providers`, `/portal/shares`, `/portal/history`, `/portal/security`, and `/portal/files/<storageId>[/<path...>]` to open a provider folder directly for management (each path segment is individually URI-encoded). In-app navigation updates the address bar without reloads and participates in browser history; unknown or unsafe targets fall back to `/portal/files`.

## Optional Rclone RC

On Node set `"rclone": true` in `<data>/config.json`, restart, and enable/install the optional extension in the UI. Its loopback port is allocated dynamically. RC is not required for native providers. The Rclone management dialog permits approved standalone remote backends installed in Rclone, including Drive, OneDrive, Dropbox, S3, WebDAV, SFTP and many others; local/wrapper backends and host-file/command fields are excluded; configure the remote and verify the root. The RC driver supports read/write, copy/move and deletion subject to the remote. Range is forwarded and accepted only when the remote returns a valid 206; actual remote behavior must be verified. Verify each remote using its actual capabilities. The runtime requires v1.60.0 or later and the required RC methods; the managed installer pins v1.72.1. If a draft fails, cancel it and start again. An interrupted process may leave an unregistered remote in the private rclone config; inspect via the Rclone CLI after stopping the extension, and remove only an identified unused remote. Never delete an active remote or disclose credentials.

## File operation retention

There are no path locks. History records are stored on the server (`transfers/<id>.json`, the 30 most recent finished ones are kept), so every browser shows the same list. A cursor continues multipart copying; cancellation aborts a known upload. If a request times out, refresh both listings. Verify the destination (size and preferably hash) before deleting a source that remains. Retry missing files; do not repeat a destructive overwrite blindly. Incomplete remote multipart uploads should be removed by the destination bucket's lifecycle rule. Local temporary multipart folders are reserved; stop writers before inspecting leftovers. Do not remove a whole data prefix for one failed upload.

## Large-upload recovery

- HTTP 413: check the browser Network panel; each multipart request is at most 20 MiB. Whole-request HTTP chunked encoding does not remove the edge limit.
- Remote rejection: check credentials, capacity, endpoint and proxy body limits. Ordinary WebDAV needs to accept the full outbound PUT (including proxy timeout and body limits). Rclone uses the local RC upload API.
- Worker limits: use dashboard logs; CPU, network and subrequest quotas still apply. Prefer Node or a trusted native client when very large remote transfers cannot complete.
- Abandoned multipart: use the bucket dashboard lifecycle rule, or inspect without changing data:

```bash
aws s3api list-multipart-uploads --endpoint-url https://<ACCOUNT_ID>.r2.cloudflarestorage.com --bucket <BUCKET>
```

Only after confirming the exact key/upload ID and stopping the relevant writer, use `aws s3api abort-multipart-upload` with that key and ID. Do not abort other active transfers. Cancellation leaves completed files intact.

## Signing secret rotation

The random data root is initialized at setup; the keyring must exist. Never delete or manually edit `auth/keyring.json`. Stop writers and back up state/data/secrets. On Workers set `JWT_SECRET_PREVIOUS` to the current correct secret using `npx wrangler secret put JWT_SECRET_PREVIOUS`, then set a new strong `JWT_SECRET` using `npx wrangler secret put JWT_SECRET`. On Node set both variables and restart. Sign in successfully, verify provider access, then delete the previous secret (`npx wrangler secret delete JWT_SECRET_PREVIOUS` on Workers; remove the variable and restart on Node). Old grants/sessions become invalid. `KEYRING_LOCKED` means restore the correct current/previous secret; do not reset the data key. This is rewrapping, not recovery from compromise or lost keys. For interrupted first setup only, follow [recovery](RECOVERY.md) and `scripts/recover-bootstrap.mjs`.

## Known limits

Upload session lifetime 24 hours; 20 MiB per part; 100 files/session; 10,000 parts/file. ZIP limit 1 GiB; directory traversal limit 1,000 entries. Range depends on provider capability. Both public and My Files ZIP stream to the download manager. Share-owned files and live references support HEAD and single-range reads where the provider supports them. Local and supported WebDAV directory moves can use native MOVE; other directory transfers use the item queue. Use a long unique password: password verification is salted keyed HMAC with the independent data key, and sign-in lockout protects against online guessing. Run [remote acceptance](REMOTE_ACCEPTANCE.md) before real use.

## Batch transfer and retry

Open Copy / move history to follow a batch. A record shows the current scanning/transfer step, source and final destination path, completed bytes at response boundaries and error code. Retry one item or all unfinished items; a copied move retains a signed deletion continuation for 24 hours. Stop waits for the current request.

Who runs the batch depends on the runtime. On Node/Docker the server runs it in the background: closing the browser does not interrupt it, and after a server restart whatever was running is marked failed and waits for a retry. On Workers the browser drives it: keep the tab open (closing it asks for confirmation); after about 45 seconds without activity another browser shows the unfinished files as failed and can retry them.

A provider binding change stops the batch and requires a new operation. When an outcome is unknown, inspect both paths before manual resolution. An existing destination is never deleted by an automatic retry. Explicit overwrite commits new data in the target store without a preliminary delete. WebDAV stages a sibling file with a `.filego-replace-` prefix and uses MOVE to replace the target. If a provider cannot replace an existing file, choose a new name or another target. Verify both paths if an upstream response is lost; inspect and remove only confirmed abandoned staging files after stopping writers. Ordinary directory moves remove empty sources only after the listed children succeed; external WebDAV writers must be quiescent during collection removal because WebDAV DELETE is recursive and not atomic with the emptiness check. Use storage lifecycle rules for abandoned multipart data.
