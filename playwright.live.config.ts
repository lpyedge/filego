import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';

// Live-instance E2E suite: runs the full WebUI behaviour against a real
// deployment (default https://10.0.8:8790... see LIVE_URL) instead of the
// ephemeral dev server. The instance keeps its data: tests use fixed `e2e-*`
// names, clean up after themselves, and deliberately leave one review set.
//
// Auth budget: login attempts are rate-limited on purpose, so the suite logs
// in exactly once (setup project -> storage state) and every test reuses it.
// API setup calls share one cached session with retry-once. Never add a
// sign-out test here: it would kill the shared session for later tests.
//
// Run:  LIVE_PASSWORD=<owner-password> npx playwright test -c playwright.live.config.ts
//       LIVE_URL=https://10.0.0.8:8790 LIVE_PASSWORD=... npx playwright test -c playwright.live.config.ts
// Chromium ignores the deployment's self-signed certificate.
const liveURL = process.env.LIVE_URL ?? 'https://127.0.0.1:0';
const runDir = process.env.FILEGO_LIVE_DIR ?? '.temp/live-unconfigured';
const chromiumPath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
const launchOptions = chromiumPath ? { executablePath: chromiumPath } : {};

export default defineConfig({
	testDir: 'test/e2e/live',
	// All tests share one owner on one live instance. A security change ends the
	// owner's other sessions by design, so tests run one at a time instead of
	// ending each other's sessions.
	fullyParallel: false,
	workers: 1,
	forbidOnly: !!process.env.CI,
	reporter: [['list']],
	outputDir: path.join(runDir, 'results'),
	use: {
		baseURL: liveURL,
		ignoreHTTPSErrors: true,
		trace: 'retain-on-failure',
		storageState: path.join(runDir, 'auth.json'),
	},
	projects: [
		{ name: 'setup', testMatch: /live-00-setup\.spec\.ts/, use: { storageState: { cookies: [], origins: [] } } },
		{
			name: 'desktop',
			dependencies: ['setup'],
			testIgnore: /live-00-setup\.spec\.ts/,
			use: { ...devices['Desktop Chrome'], launchOptions },
		},
		{
			name: 'mobile-375',
			dependencies: ['setup'],
			testIgnore: /live-00-setup\.spec\.ts/,
			use: {
				...devices['Desktop Chrome'],
				viewport: { width: 375, height: 667 },
				isMobile: true,
				hasTouch: true,
				launchOptions,
			},
		},
	],
});
