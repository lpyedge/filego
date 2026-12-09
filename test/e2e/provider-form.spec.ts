import { test, expect, APIRequestContext, Page } from '@playwright/test';
import { OWNER_PASSWORD, randomClientIp, useClientAddress, ownerHeaders } from './owner';

test.use({ locale: 'en-US' });

async function signIn(page: Page, request: APIRequestContext, clientIp: string) {
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
}

test('provider form: plain permission radios, no credentials section, no local type on Workers', async ({ page, request }) => {
	const clientIp = randomClientIp();
	await ownerHeaders(request, clientIp);
	await signIn(page, request, clientIp);
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	await page.getByRole('button', { name: 'Add provider', exact: true }).click();

	// Permission is a plain read-only / writable radio, no managed-vs-external maze
	await page.getByText('Advanced', { exact: true }).click();
	await expect(page.getByRole('radio', { name: 'Read-only', exact: true })).toBeChecked();
	await expect(page.getByRole('radio', { name: 'Writable', exact: true })).toBeVisible();

	// This suite runs on Workers: no local filesystem, so the local type is not offered.
	// (The R2 mount reuses the "Local path" display label, so assert by value, not by name.)
	await expect(page.locator('option[value="local"]')).toHaveCount(0);

	// R2 mounts share this deployment's bucket: a note says so, and no credentials section exists
	const typeSelect = page.locator('select', { has: page.locator('option[value="r2"]') });
	await typeSelect.selectOption('r2');
	await expect(page.getByText(/own bucket/, { exact: false })).toBeVisible();
	await expect(page.getByText('Credentials', { exact: true })).toHaveCount(0);
	await expect(page.getByText(/sealed on this server/i)).toHaveCount(0);
	await page.screenshot({ path: '.temp/e2e-provider-r2.png' });
});
