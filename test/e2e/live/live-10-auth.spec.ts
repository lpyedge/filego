import { test, expect } from '@playwright/test';

test.use({ locale: 'en-US' });

// NOTE: every test here starts signed in (setup project wrote the session).
// The wrong-password case clears cookies first so the sign-in form renders.

test('portal rejects a wrong password with a retryable error', async ({ page }) => {
	await page.context().clearCookies();
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill('definitely-not-the-password');
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByText('That did not match. Check it and try again.')).toBeVisible();
});

test('owner lands on My Files with provider and share entry points', async ({ page }) => {
	await page.goto('/portal/?lang=en');
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Providers', exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Share records', exact: true })).toBeVisible();
});

test('static entries render in English and Traditional Chinese', async ({ page }) => {
	await page.goto('/portal/?lang=en');
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await page.goto('/portal/?lang=zh');
	await expect(page.getByRole('heading', { name: '我的檔案', level: 1 })).toBeVisible();
	// The public retrieve page needs no session.
	await page.context().clearCookies();
	await page.goto('/retrieve/?lang=en');
	await expect(page.getByRole('heading', { name: 'Retrieve Files' })).toBeVisible();
});

test('security page shows methods without changing anything', async ({ page }) => {
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Security settings', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Security settings', level: 1 })).toBeVisible();
	// Read-only: this suite never toggles methods or rotates secrets on live.
	await expect(page.getByRole('button', { name: 'Change password', exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
});
