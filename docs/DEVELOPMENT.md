# Development guide

[English](DEVELOPMENT.md) | [Architecture](ARCHITECTURE.md) | [API](API.md) | [Operations](OPERATIONS.md)

This page covers local development, the scripts, the test suites, CI and the dependency set. For installing a deployment, see [DEPLOYMENT.md](../DEPLOYMENT.md); for day-to-day operation, see [OPERATIONS.md](OPERATIONS.md).

## Prerequisites

- Node.js `^22.12.0 || ^24.0.0 || >=26.0.0` (`engines`); `.nvmrc` pins **24**, which is what CI uses.
- npm with the committed `package-lock.json`.
- Chromium for Playwright end-to-end tests and screenshots (`npx playwright install chromium`, or set `PLAYWRIGHT_CHROMIUM_PATH`).
- Optional: a Cloudflare account and `npx wrangler login` for real deployments.
- Optional: Docker for the self-hosted image.

## First run

```bash
npm ci
npm run setup:local     # writes .dev.vars with fresh random secrets
npm run preview         # builds, starts wrangler dev on http://localhost:8787, creates the local Owner
```

`npm run preview` runs first setup through `/api/auth/methods`, copies the generated Owner password from the local R2 state to `.temp/auth/initial-owner-password.txt` (mode 600) and prints it. Sign in once and change it in **Security settings**.

```bash
npm run preview -- --reset   # forget the local Owner; shares, files and codes stay
```

To work on the frontend with hot reload, run the Worker and Vite separately:

```bash
npm run dev:worker      # Worker API on :8787
npm run dev             # Vite dev server; /api is proxied to :8787
```

`.dev.vars` is written by `setup:local`; never commit it, and never reuse the example values from `.dev.vars.example`. `npm run setup:local -- --force` replaces an existing file.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server for the frontend; proxies `/api` to `localhost:8787`. |
| `npm run dev:worker` | `wrangler dev` for the Worker API and static assets. |
| `npm run preview` | Build, start `wrangler dev`, complete local first setup and print the generated Owner password. `-- --reset` starts with a new Owner. |
| `npm run setup:local` | Create `.dev.vars` with random secrets; refuses to overwrite unless `--force`. |
| `npm run build` | Vite production build into `dist/app/`. |
| `npm run build:server` | Bundle the Node runtime into `dist-server/main.mjs` with esbuild. |
| `npm run start:server` | Run the built Node server. |
| `npm run deploy` | Build, then install on Cloudflare through `scripts/deploy.mjs`. |
| `npm run deploy:installer` | Run the installer only (used as the Workers Builds deploy command). |
| `npm run deploy:code` | Build and push code with `wrangler deploy --keep-vars` (no installer checks). |
| `npm run package` | Deterministic source ZIP in `dist/releases/` (needs `zip` and `sha256sum`). |
| `npm run screenshots` | Capture the UI screenshots in `docs/screenshots/`. |
| `npm run password:local` | Print/reset the local development Owner password helper. |
| `npm run check:legacy` | Check that shipped code uses the application route and runtime conventions; ZIP authorization uses only scoped bundle tokens. |
| `npm run typecheck` | TypeScript checks for Worker, web, tests and server. |
| `npm run lint` / `lint:fix` | ESLint. |
| `npm run format` / `format:check` | Prettier. |
| `npm run test:unit` | Frontend and i18n-key unit tests. |
| `npm run test:worker` | Worker-runtime tests (Miniflare through `@cloudflare/vitest-plugin`). |
| `npm run test:contracts` | Route, docs, recovery and deployment contract tests. |
| `npm run test:scripts` | Node `--test` suite for deployment/recovery scripts and git fixtures. |
| `npm run test:server` | Node runtime and Local FS tests. |
| `npm run test:e2e` | Playwright browser tests (desktop and 375 px). |
| `npx playwright test -c playwright.live.config.ts` | Browser tests in `test/e2e/live` against an existing instance (`LIVE_URL`, `LIVE_PASSWORD`); keeps that instance's data, not part of CI. |
| `npm test` | Unit + Worker + contracts + scripts + server. Does **not** include Playwright. |
| `npm run audit:high` | `npm audit` failing on high/critical. |
| `scripts/test-ci.sh` | Runs the CI steps below locally, in order, and stops at the first failure. |
| `scripts/node-smoke.mjs` | Smoke test against a running Node server (`FILEGO_SMOKE_PASSWORD=… node scripts/node-smoke.mjs [baseUrl]`); see the header of the file. |

## Local storage and state

- `wrangler dev` persists local R2 state by default; `npm run preview` uses `.temp/` for its isolated local state and copies the generated password to `.temp/auth/`.
- Playwright uses its own `.temp/e2e-state` on port 8788, so it never shares an Owner with a developer's `wrangler dev` on 8787.
- The Node runtime uses `FILEGO_DATA_DIR` (default `./data`; Docker `/data/filego`). Control data lives in `state/`, uploaded share bytes in `shares/`, and user files in `myfiles/`. Run one instance; back up all three and the signing secret.
- Put disposable output, logs and test artifacts in `.temp/` (never `temp/`). Release artifacts go in `dist/releases/`.

## Test suites

### Unit and frontend (`test/web`, `test/i18n-keys.spec.ts`)

Pure helpers, date/expiry formatting, multipart client logic and the i18n key catalogue. `test/i18n-keys.spec.ts` checks that every language has the same keys.

### Worker runtime (`test/*.spec.ts`)

The Worker is exercised through `@cloudflare/vitest-plugin` with the real `wrangler.jsonc` bindings and an in-memory/isolated R2 bucket. Coverage includes:

- authentication: password, TOTP, passkeys, sessions, re-entry, lockout, parallel guesses, `authVersion` races;
- bootstrap and recovery: generated password, interrupted setup, placeholder secrets;
- uploads: regular, multipart bounds, quotas, completion, cancellation and token revocation;
- shares: retrieval, expiry, extension, revocation, reference shares, unreferenced files;
- managed files: paths, listings, copy/move, WebDAV driver, uploads, S3 integration (skipped unless `S3_TEST_*` is set), storage configuration;
- cleanup, CAS and fault injection;
- `test/contracts`: every documented route exists, every relative docs link/anchor/image resolves, recovery commands are identical in all languages, and deployment configuration matches the documented contract.

The Worker suite includes tests that intentionally span several minutes of simulated time. `testTimeout` is 60 seconds.

### Scripts (`test/node/*.test.mjs`)

Plain Node `--test` cases for the deploy installer decision logic, preflight refusal rules and recovery tools, including real git fixtures. These do not contact Cloudflare.

### Node runtime (`server/**/*.spec.ts`)

The Node entrypoint, Local FS store, client-IP handling, security headers, rate limiter, startup and live WebDAV/S3 adapters (skipped when no endpoint is configured).

### End-to-end (`test/e2e`)

Playwright starts the built app with a real `wrangler dev`, seeds a test Owner password and runs one worker at a time because a security change ends other sessions by design. Projects: desktop Chrome and a 375×667 mobile viewport.

Run a focused test with Vitest's file filter:

```bash
npx vitest run test/reference-share.spec.ts
npx vitest run test/contracts
npx playwright test test/e2e/upload-cancel-complete.spec.ts
```

## CI

`.github/workflows/ci.yml` runs on pushes to `main`, `dev` and `claude/**`, pull requests to `main`/`dev`, and manual dispatch. Permissions are read-only; no secrets are needed.

The `check` job runs in this order, and every step must pass before the next:

1. `npm ci`
2. `npm run typecheck`
3. `npm run lint`
4. `npm run format:check`
5. `npm run check:legacy`
6. `npm run test:unit`
7. `npm run test:worker`
8. `npm run test:contracts`
9. `npm run test:scripts`
10. `npm run test:server`
11. `npm run build:server`
12. `npm run build`
13. `npx wrangler deploy --dry-run --outdir .wrangler/dry-run`
14. generate and upload the test report from `.temp/test-results/`

Playwright end-to-end tests (`npm run test:e2e`) are deliberately not part of CI: they are slow and time out on shared runners. Run them locally before a release.

The `security` job runs `npm run audit:high`, an informational full audit, and dependency review on pull requests. High/critical advisories fail; moderate ones are reported.

Other workflows:

- `release.yml` — on a successful `main` CI push, a `v*` tag or manual dispatch, builds `dist/releases/filego-tapdeploy.zip` and publishes it as a GitHub release. The TapDeploy config points at `releases/latest/download/filego-tapdeploy.zip`.

## Documentation contracts

The docs are tested, not just written:

- `test/contracts/route-contract.spec.ts` parses the endpoint table in `docs/API.md`; every documented route must exist; unknown routes must return 404.
- `test/contracts/docs-links.spec.ts` checks relative links, heading anchors, screenshots, the deploy URL, language cross-links and required sign-in wording across `README*`, `DEPLOYMENT*` and `docs/*.md`.
- `test/contracts/recovery-docs.spec.ts` checks that all three recovery documents contain the same commands, object paths and settings.
- `test/contracts/deploy-config.spec.ts` checks `.dev.vars.example`, the deploy-button bindings and `wrangler.jsonc` against the deployment guide.

When you add a route, update `docs/API.md` (and `docs/API.zh-Hant.md`), add or adjust a test, and run `npm run test:contracts`. When you rename a heading, follow every link that points at it. Capture screenshots from the built app using [the screenshot guide](SCREENSHOTS.md).

## Dependencies

Use the versions locked in `package-lock.json`; `npm ci` reproduces the dependency tree. The runtime uses React, SimpleWebAuthn, aws4fetch, fast-xml-parser, qrcode-generator and CodeMirror 6 (`@codemirror/*`, the file viewer's code editor: core packages plus one language package per syntax, each loaded as its own chunk only when a file of that language is opened). TypeScript, Vite, Tailwind, Vitest, Playwright, esbuild and Wrangler are development and build tools. Keep dependencies minimal and run `npm run audit:high`.
