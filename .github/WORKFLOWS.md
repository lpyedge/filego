# GitHub Actions configuration

## CI (`ci.yml`)

Runs on pushes to `main`, `dev` and `claude/**`, pull requests to `main`/`dev`, and manual dispatch. Token permissions are read-only; no secrets are required.

The `check` job runs the gate listed in the [development guide](../docs/DEVELOPMENT.md#ci), in that order: install, typecheck, lint, format check, legacy check, the five test suites, the Node build, the Worker build, a `wrangler deploy --dry-run`, and the test-report upload from `.temp/test-results/`.

The `security` job runs `npm run audit:high` (high/critical advisories fail), an informational full audit, and dependency review on pull requests. Tests use the `JWT_SECRET` defined in `vitest.config.mts`; the dry run never contacts Cloudflare.

## Release (`release.yml`)

Triggered by a successful CI run on `main`, a `v*` tag, or manual dispatch. Two jobs from the exact commit CI tested: `release` builds `dist/releases/filego-tapdeploy.zip` and publishes it as a GitHub release (the TapDeploy config reads `releases/latest/download/filego-tapdeploy.zip`); `image` runs after `release` (`needs: [release]`) and pushes `ghcr.io/<owner>/filego` (version tag always, `:latest` only when the release moves `latest`). After the first publish, set the package to public in GitHub (Packages) so anyone can pull it. Re-running an auto-build (`v<version>-build.N`) replaces its asset via `--clobber`; re-pushing an existing manual `v*` tag fails instead of silently replacing it. Manual dispatch only moves `latest` (GitHub release + Docker `:latest`) when `publish_latest=true` (default `false`).

Only two workflows exist: `ci.yml` (test) and `release.yml` (publish). Nothing deploys to Cloudflare from GitHub Actions: use TapDeploy, Workers Builds or `npm run deploy`.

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
