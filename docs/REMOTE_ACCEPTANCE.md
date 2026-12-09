# Infrastructure acceptance

[English](REMOTE_ACCEPTANCE.md) | [繁體中文](REMOTE_ACCEPTANCE.zh-Hant.md) | [日本語](REMOTE_ACCEPTANCE.ja.md)

Use isolated test accounts, buckets, roots, credentials and a test hostname. Run the [development checks](DEVELOPMENT.md) first. A dry run or protocol mock is not remote acceptance. Record actual outcomes, statuses and hashes outside the product documentation.

Test Workers R2/S3/WebDAV in all ordered pairs; test Node Local/S3/WebDAV and optionally RC in all ordered pairs, including different mounts of the same type. Verify native and streaming paths independently. Use authorized test resources and budget for large files.

| ID | Check |
|---|---|
| A1 | Install into isolated empty state; verify login, password change, independent TOTP/passkey, logout, CSRF and recent reauthentication. |
| A2 | Create and edit each provider; verify read-only enforcement, credentials omitted, path isolation and optional RC disabled. |
| A3 | Upload 0-byte, 21 MiB, 101 MiB and 1 GiB files; verify hashes, part size, cancellation, conflicts and incomplete multipart cleanup. |
| A4 | Copy and move multiple files, nested folders and empty folders between every supported pair; compare hashes and paths. |
| A5 | Inject a failed write, failed source deletion and network interruption; inspect progress, stop, refresh, retry failed/skipped steps and verify completed files are not repeated. |
| A6 | Verify explicit overwrite preserves the existing destination until commit; provider rebinding blocks retries; added source children are not accidentally removed. |
| A7 | Retrieve an uploaded share and a live reference; edit, add, delete and recreate descendants, browse nested/empty folders; revoke without deleting references. |
| A8 | Test GET/HEAD, valid, invalid and stale If-Range, single-file cookies, scoped ZIP download URLs, expiry/revocation and directory containment. |
| A9 | Verify supported native directory moves, S3 UploadPartCopy for a file above 5 GiB, WebDAV staged MOVE and whole PUT, RC required methods and actual Range. |
| A10 | Verify hourly/periodic cleanup, secret rotation, rate limits and isolated interrupted-setup recovery. |

No destructive tests in production; do not log passwords, cookies, retrieval codes, scoped URLs or credentials. Keep external writers stopped when checking overwrite or directory move behavior. Any data loss, unsafe overwrite, path escape, wrong status, missing retry or failing build blocks deployment.
