# FileGo — Deployment guide

[English](DEPLOYMENT.md) | [繁體中文](DEPLOYMENT.zh-Hant.md) | [日本語](DEPLOYMENT.ja.md) | [FileGo](README.md)

## 1. Quick deployment

Three ways, none of which asks you to generate or type a secret. The first Owner password is generated once and kept privately (`auth/initial-owner-password.txt` in the R2 bucket, or in the Docker data volume); sign in at `/portal/`, change it in Security settings, and the stored copy is removed.

**Cloudflare, no build (TapDeploy, recommended).** [![Deploy with TapDeploy](https://raw.githubusercontent.com/lpyedge/TapDeploy/master/src/web/public/button.svg)](https://tapdeploy.27070.com/?config=https%3A%2F%2Fraw.githubusercontent.com%2Flpyedge%2FFileGo%2Fmain%2Fscripts%2Ftapdeploy.config.json) [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lpyedge/FileGo)

TapDeploy installs the latest prebuilt release (one Worker, one private R2 bucket `filego`) from your browser. Under **Additional resources (optional)** you may also tick any number of your account's existing R2 buckets (yours, or another service's): they are only bound to FileGo, never created or changed, and appear in Providers to manage as files. You may type an Owner password (at least 8 characters, letters and digits) or leave it empty and read the generated one from the bucket. Upgrade: press the button again and choose **Upgrade existing**.

**Cloudflare, your own copy of the code (Deploy to Cloudflare).** The button copies this repository into your GitHub account and sets up Workers Builds. Check that **Build** is `npm run build` and **Deploy** is `npm run deploy:installer` (not a bare `wrangler deploy`, which leaves the site answering `SERVER_MISCONFIGURED`). The installer creates the bucket if needed, proves it private, generates `JWT_SECRET`, arms first setup and prints the steps. Upgrade by pushing code: the same build deploys it and touches no secret, Owner or data.

**Docker (any server).**

```bash
docker run -d --name filego --restart unless-stopped -p 443:8080 -v filego-data:/data/filego ghcr.io/lpyedge/filego
docker exec filego cat /data/filego/state/auth/initial-owner-password.txt
```

The first line starts FileGo with HTTPS on port 443 (a self-signed certificate is generated on first start: accept the browser warning once, or place your own pair at `<data>/tls/cert.pem` + `key.pem` first). The second prints the first Owner password. Add `-e OWNER_SETUP_PASSWORD='...'` to choose it yourself. With Compose: `docker compose -f docker-compose.example.yml up -d`. Details in section 5.

Use one deployer per Cloudflare installation: TapDeploy, Workers Builds, GitHub Actions (section 2) or your own `npm run deploy`, never two of them.

## 2. Manual deployment

Node.js 24 recommended. Run `npm ci`, `npx wrangler login`, then `npm run deploy`. The installer builds, creates a missing bucket, verifies private access, generates `JWT_SECRET`, and sets `SETUP_ARMED`. It prints the URL. The first `/api/auth/methods` request creates the Owner. Download `auth/initial-owner-password.txt` from the private control bucket; sign in at `/portal/`, change the password and register an additional sign-in method. TOTP is **not** a second factor on top of the password. Never expose the R2 bucket through r2.dev or a bucket custom domain. If initial setup is interrupted, use `node scripts/recover-bootstrap.mjs --bucket filego` only as described in [recovery](docs/RECOVERY.md).

### GitHub Actions

`.github/workflows/deploy-manual.yml` ("Deploy (manual)") installs or upgrades from the **Actions** tab of your copy of this repository. It runs only when you start it, runs the tests and a dry run first, then the same installer as `npm run deploy`. Add the repository secrets `CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit and Workers R2 Storage: Edit) and `CLOUDFLARE_ACCOUNT_ID`; an Environment named `production` with required reviewers is optional. The job log ends with the address and the steps to get the first password.

## 3. Settings

`PASSKEY_RP_ID`: final hostname before registration; `JWT_SECRET_PREVIOUS`: only during controlled key rotation; `INSTANCE_ID`: optional limiter scope. `R2_STORAGE` is the private control/data bucket by default; optional `R2_FILES` must also be private. Rate-limit bindings: `AUTH_LIMITER`, `RETRIEVE_LIMITER`, `RETRIEVE_GLOBAL_LIMITER`. For Workers Builds use build `npm run build` and deploy `npm run deploy:installer` from this exact source.

## 4. First use and verification

Test all sign-in methods in use, upload 21 MiB, 101 MiB and 1 GiB per actual provider and compare SHA-256, cancel a transfer, check duplicate names, live file/folder shares and cleanup. See [operations](docs/OPERATIONS.md) and [acceptance](docs/REMOTE_ACCEPTANCE.md).

## 5. Docker and Compose

The image `ghcr.io/lpyedge/filego` is published by every release; build it yourself with `docker build -t filego .` if you prefer. It runs the same Worker handlers on Node, HTTPS only. Nothing has to be prepared: the root secret is generated into `<data>/secrets/jwt-secret` and the first Owner password into `<data>/state/auth/initial-owner-password.txt` on first start. Read it with `docker exec filego cat /data/filego/state/auth/initial-owner-password.txt`, sign in at `https://<host>/portal/` and change it; the file is then removed. Pass `--password <pw>` or set `OWNER_SETUP_PASSWORD` (8+ characters, letters and digits) to choose the first password instead; the same parameter later resets a lost one (below). Back up the whole data volume: `secrets/` and `state/` belong together (the keyring cannot be opened without the secret).

```bash
docker compose -f docker-compose.example.yml up -d            # published image
docker compose -f docker-compose.example.yml up -d --build    # build from this source
```

Only two things are set from outside, as arguments first and environment variables second (the same for a Node install, `docker run` and Compose):

| Argument | Environment | Meaning |
| --- | --- | --- |
| `--port <n>` | `PORT` | The one HTTPS port (default 8443; the image uses 8080) |
| `--data-dir <dir>` | `FILEGO_DATA_DIR` | The system directory (default `./data`; the image uses `/data/filego`) |

Standalone Node: `npm run build && npm run build:server`, then `node dist-server/main.mjs --port 8443 --data-dir /var/lib/filego` (needs `openssl` on first start to make the self-signed certificate; or put your own `cert.pem` and `key.pem` in `<data>/tls` first). Only HTTPS is served.

The system directory initialises itself on first start; nothing else needs preparing. It holds `state/` (accounts, sessions, providers), `shares/`, `myfiles/`, `secrets/jwt-secret`, `tls/` and, only if you create it, `config.json`:

```json
{ "mountRoots": ["/mnt", "/srv/photos"], "passkeyRpId": "share.example.com", "trustForwardedHeaders": false, "rclone": false, "tlsHost": "share.example.com", "instanceId": "" }
```

All keys are optional: `mountRoots` are the host directories Local providers may live under (default `/mnt` on Linux and macOS); `passkeyRpId` is the one hostname passkeys are bound to; `trustForwardedHeaders` only behind your own TLS-terminating proxy; `rclone` permits the optional RC extension; `tlsHost` names the generated certificate. The one optional extra is the Owner password, `--password <pw>` (or the environment variable `OWNER_SETUP_PASSWORD`; 8+ characters, letters and digits). The same parameter does all of it: on first setup it is the first Owner password (never written to the data directory); on any later start it **resets** the Owner password and force-enables password sign-in, ending existing sessions. A password that is already current changes nothing, so a routine restart signs nobody out. If an installation is already serving that port, the command only applies the password and exits instead of starting a second server, so a lost password is recovered with just `node dist-server/main.mjs --data-dir <dir> --password '<pw>'`, or `docker exec filego node dist-server/main.mjs --password '<pw>'`. Remove a start-up password after a reset, or every restart puts it back. Prefer the environment variable for a standing setting: a command-line argument is visible in the process list.

**Local providers and the system directory.** To manage host files, mount or map the directory under `/mnt` (for Docker, `-v /srv/photos:/mnt/photos`), then add it in Providers. The system directory and everything below it can never be a Local provider, and neither can a directory that contains it: Providers refuses it and says why. This applies to every Node/Docker installation.

Back up the whole system directory (`secrets/` and `state/` belong together), plus any configured remote data.
