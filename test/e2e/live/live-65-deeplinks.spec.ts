import { test, expect } from '@playwright/test';
import { apiHeaders, ensureDirectory, ensureReviewProvider, REVIEW_ID } from './helpers';

test.use({ locale: 'en-US' });

test('hash-free paths open each view directly', async ({ page }) => {
	for (const [path, heading] of [
		['/portal/providers', 'Providers'],
		['/portal/shares', 'Share records'],
		['/portal/history', 'Copy / move history'],
		['/portal/security', 'Security settings'],
	] as const) {
		await page.goto(`/portal${path.slice('/portal'.length)}?lang=en`);
		await expect(page.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
	}
});

test('deep link opens a provider folder for management', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await ensureReviewProvider(request, headers);
	await ensureDirectory(request, headers, REVIEW_ID, 'docs');
	await page.goto('/portal/files/e2e-review/docs?lang=en');
	await expect(page.getByTestId('myfiles-dropzone')).toBeVisible();
	// Breadcrumb shows the provider with the open folder.
	await expect(page.getByRole('button', { name: 'e2e-review', exact: true }).first()).toBeVisible();
	await expect(page.getByRole('button', { name: 'docs', exact: true }).first()).toBeVisible();
	// Unknown or unsafe targets fall back to the plain files view.
	await page.goto('/portal/nope?lang=en');
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await page.goto('/portal/files/e2e-review/../../etc?lang=en');
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
});

test('in-app navigation mirrors to the address bar and back works', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await ensureReviewProvider(request, headers);
	await ensureDirectory(request, headers, REVIEW_ID, 'nest');
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	await expect.poll(async () => new URL(page.url()).pathname, { timeout: 10000 }).toBe('/portal/providers');
	// Deep into a folder: the path carries provider and directory.
	await page.goto('/portal/files?lang=en');
	await expect(page.getByRole('button', { name: 'e2e-review', exact: true }).first()).toBeVisible();
	await page.getByRole('button', { name: 'e2e-review', exact: true }).first().click();
	await expect(page.getByTestId('myfiles-dropzone')).toBeVisible();
	await expect.poll(async () => new URL(page.url()).pathname, { timeout: 10000 }).toBe('/portal/files/e2e-review');
	await page.getByRole('button', { name: 'nest', exact: true }).first().click();
	await expect.poll(async () => new URL(page.url()).pathname, { timeout: 10000 }).toBe('/portal/files/e2e-review/nest');
	// Back returns through the real history.
	await page.goBack();
	await expect.poll(async () => new URL(page.url()).pathname, { timeout: 10000 }).toBe('/portal/files/e2e-review');
});
