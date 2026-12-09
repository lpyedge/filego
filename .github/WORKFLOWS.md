# GitHub Actions configuration

## CI (`ci.yml`)

Runs on pushes to `main`, `dev` and `claude/**`, pull requests to `main`/`dev`, and manual dispatch. Token permissions are read-only; no secrets are required.

The `check` job runs the gate listed in the [development guide](../docs/DEVELOPMENT.md#ci), in that order: install, typecheck, lint, format check, legacy check, the five test suites, the Node build, the Worker build, a `wrangler deploy --dry-run`, and the test-report upload from `.temp/test-results/`.

The `security` job runs `npm run audit:high` (high/critical advisories fail), an informational full audit, and dependency review on pull requests. Tests use the `JWT_SECRET` defined in `vitest.config.mts`; the dry run never contacts Cloudflare.

## Release (`release.yml`)

Triggered by a successful CI run on `main`, a `v*` tag, or manual dispatch. Two jobs, both from the exact commit CI tested: `release` builds `dist/releases/filego-tapdeploy.zip` and publishes it as a GitHub release (the TapDeploy config reads `releases/latest/download/filego-tapdeploy.zip`); `image` pushes `ghcr.io/<owner>/filego` (`:latest` and the release tag) for `docker run` and `docker-compose.example.yml`. After the first publish, set the package to public in GitHub (Packages) so anyone can pull it.

## Deploy (manual) (`deploy-manual.yml`)

Manual dispatch only: runs the tests and a dry run, then the same installer as `npm run deploy` (install or upgrade on Cloudflare). Needs the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; an optional `production` Environment adds required reviewers. Use it **or** Workers Builds / `npm run deploy` for one installation, not both.

## Running the same checks locally

```bash
npm ci
npm run typecheck
npm run lint
npm run format:check
npm run check:legacy
npm test
npm run build
npx wrangler deploy --dry-run
```

Playwright (`npm run test:e2e`) is not run in CI: it is slow and times out on shared runners. Run it locally when needed.
