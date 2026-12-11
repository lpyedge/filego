# FileGo architecture

FileGo is a single-owner, self-hosted file manager and sharing application. React/Vite serves the same UI on Workers and Node. The Worker handlers operate on private object or filesystem state; no database or mandatory Rclone process is needed.

## Storage

`src/worker/drivers/resolve.ts` exposes one application Driver for every backend; `mutations.ts` and `write.ts` implement the common mutations. Independent adapters use the R2 Binding, S3 HTTP/SigV4, WebDAV HTTP or the Node filesystem (Windows, Linux, macOS); optional `rclone/driver.ts` uses the local RC process. The storage registry and sealed credentials live in the control plane. Resolution is live by id: shares, uploads and transfers always use the current binding.

Before an existing provider's location changes, FileGo searches active shares and requires the owner to keep or revoke the affected shares. Replacing an Rclone configuration also requires this decision because it can change the remote account. Revocation applies to the entire share, including other providers and uploaded items. A provider update and share publication are separate operations; concurrent changes are not transactional.

Shared wrappers enforce one contract on all backends: mkdir accepts an existing directory and refuses an existing file with 409; creates are create-only (409 on conflict); overwrites stage-then-replace and never pre-delete; deletes answer 404 when missing, 409 for a non-empty directory without recursive, 409 on version mismatch, and 400 for the root; credentials are stored verbatim (sealed server-side, rclone-obscured only for true password fields). Capability flags (range, multipart, conditional writes, version-bound reads, native copy/move) declare the remaining service differences; an unsupported operation fails explicitly instead of changing behaviour silently.

Workers use private `R2_STORAGE` for control data and, by default, file content; optional `R2_FILES` separates file content; any number of other R2 buckets bound under any name are found by type (`constructor.name === 'R2Bucket'`, `src/worker/storage/r2-bindings.ts`, never `R2_STORAGE` or `R2_FILES`) and can back providers through a `binding` field. Every R2 root is the bound directory for that id. Node separates `state/`, `shares/` and `myfiles/`; user files are ordinary filesystem files. Additional Local roots are confined to allowed directories.

## Upload and transfer

My Files uploads use direct target writes for small files and R2/S3/Local multipart for large files. WebDAV/RC multipart input is assembled in temporary private storage and sent as a whole stream. Uploaded share bytes have their own session/file keys.

`files/transfer.ts` prefers native operations for conflict-free same-provider transfers, including Local directory rename, WebDAV COPY/MOVE and S3 UploadPartCopy (a WebDAV server that answers 405/501 falls back to a streamed copy; every WebDAV feature is tried and degrades, none is declared by the owner). Other files stream between drivers; multipart transfers use scoped signed cursors. Explicit replacement commits new object/filesystem data or uses staged WebDAV MOVE; providers without replacement support reject an existing destination. No pre-delete of an existing file is necessary. There is no path lock; on Workers there is no server-side task either, because a Worker cannot outlive its response.

`src/web/shared/lib/batch-transfer.ts` plans directory steps and `src/shared/transfer-engine.ts` is the one copy/move engine (planning, the sequential queue including empty directories, retry, interruption). Operation history records paths, status, progress, errors and continuations in the control plane (`transfers/<id>.json`, `src/worker/transfers/`), so every browser sees the same records. Who runs the engine depends on the runtime: on Node/Docker `server/main.ts` injects a runner (`transfers/runner.ts`) that executes one batch at a time in the background through the same drivers, so a batch outlives the browser; on Workers the browser runs the engine and writes the record back under a short lease (two tabs never drive one record). A record whose driver has vanished (restart, closed tab) is settled with every unfinished file failed, so one retry covers it; nothing resumes by itself. Stop takes effect between requests. Retry excludes completed items and never automatically overwrites an existing file. For cross-provider move, a signed deletion continuation binds the verified destination and source version; empty directories are removed only after successful descendants. A lost continuation requires manual reconciliation. External concurrent writers are not locked.

## Sharing

An uploaded share holds independent content; a live share stores per-entry provider ids and selected file paths or directory roots (references may span providers). Directory browsing queries the current contents page by page, verifies containment and issues scoped download authorization. File content changes are visible; a missing path is unavailable. Expiry and revocation never delete referenced data. Uploaded file and reference downloads support HEAD and a single range where the storage supports it. ZIP entries open lazily; both My Files and public shares use short authorized URLs for streaming download. Upload sessions use OPEN, COMPLETED, PUBLISHED, REVOKED and ABANDONED states. Conditional writes protect quotas and code uniqueness. Cleanup handles expired/abandoned share-owned content; bucket lifecycle rules handle abandoned remote multipart uploads.

## Security

Owner sessions, Origin/CSRF checks, recent reauthentication, path isolation, read-only policies, scoped download grants and private credentials. Three rate limiters cover login, per-client retrieval and global retrieval. An independent data key is wrapped in `auth/keyring.json`; `JWT_SECRET` signs grants and wraps the key. Controlled rotation rewraps it without replacing passwords or sealed remote credentials.

[API](API.md) · [Operations](OPERATIONS.md) · [Acceptance](REMOTE_ACCEPTANCE.md)
