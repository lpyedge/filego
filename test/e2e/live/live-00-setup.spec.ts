import { test as setup, expect } from '@playwright/test';
import { apiHeaders, ensureLiveFixtures, livePassword } from './helpers';
import path from 'node:path';

// Runs once per suite: the single UI sign-in whose session every test reuses.
// The file it writes is git-ignored scratch (never commit a live cookie).
setup('live owner sign-in', async ({ page, request }) => {
	if (!process.env.LIVE_URL || !process.env.FILEGO_LIVE_DIR) throw new Error('Run live tests through the isolated Docker runner');
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(livePassword());
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await page.context().storageState({ path: path.join(process.env.FILEGO_LIVE_DIR, 'auth.json') });
});

setup('live fixtures exist', async ({ request }) => {
	await ensureLiveFixtures(request, await apiHeaders(request));
});
