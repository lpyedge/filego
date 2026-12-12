# GitHub Actions configuration

## CI (`ci.yml`)

Runs on pushes to `main`, `dev` and `claude/**`, pull requests to `main`/`dev`, and manual dispatch. Token permissions are read-only; no secrets are required.

The `check` job runs the gate listed in the project development commands in [README](../README.md#development), in that order: install, typecheck, lint, format check, legacy check, the five test suites, the Node build, the Worker build, a `wrangler deploy --dry-run`, and the test-report upload from `.temp/test-results/`.

The `security` job runs `npm run audit:high` (high/critical advisories fail), an informational full audit, and dependency review on pull requests. Tests use the `JWT_SECRET` defined in `vitest.config.mts`; the dry run never contacts Cloudflare.

## Release (`release.yml`)

Manual only: **Actions → Release → Run workflow** from the branch you pick — nothing publishes automatically (no CI-driven, tag-driven or push-driven release). Two jobs: `release` builds `dist/releases/filego-tapdeploy.zip` and publishes it as a GitHub release (the TapDeploy config reads `releases/latest/download/filego-tapdeploy.zip`); `image` runs after `release` (`needs: [release]`) and pushes one multi-arch build (`linux/amd64` + `linux/arm64`, via QEMU) to `ghcr.io/<owner>/filego`, mirrored to `docker.io/<username>/filego` when the `DOCKERHUB_USERNAME` + `DOCKERHUB_TOKEN` secrets exist (same tags both sides, so the registries cannot skew). Inputs: `publish_latest` (default `true`: move the GitHub `latest` pointer and the `:latest` tags). The tag always comes from the `version` in `package.json`: `v<version>` the first time, then `v<version>.b1`, `v<version>.b2`, … — bump `version` in `package.json` to start a new line. The image job reuses the exact tag the release job published (`needs.release.outputs.tag`), so the two can never skew. After the first publish, set the ghcr package to public (Packages → Package settings → Change visibility) so anyone can pull it; Docker Hub repos are public when created as Public.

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
