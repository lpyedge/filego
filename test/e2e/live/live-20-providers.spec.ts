import { test, expect } from '@playwright/test';
import { apiHeaders, deleteProviderQuiet, firstServerRoot, mkdirServerDir } from './helpers';

test.use({ locale: 'en-US' });

const TMP_ID = 'e2e-local';
const REVIEW_ID = 'e2e-review';

test('builtin r2 stays listed and is never touched', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	// The builtin mount is an ordinary row; this suite never deletes or edits it.
	await expect(page.getByText('Local', { exact: true }).first()).toBeVisible();
	const storages = ((await (await request.get('/api/admin/storages', { headers })).json()) as any).storages as any[];
	expect(storages.some((s) => s.id === 'r2')).toBe(true);
});

test('local provider full CRUD through the form', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await deleteProviderQuiet(request, headers, TMP_ID);
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();

	const root = await firstServerRoot(request, headers);
	const dir = await mkdirServerDir(request, headers, root, 'e2e-local');

	await page.getByRole('button', { name: 'Add provider', exact: true }).click();
	await page.getByPlaceholder('photos').fill(TMP_ID);
	await page.getByPlaceholder('/mnt/files').fill(dir);
	await page.getByRole('radio', { name: 'Writable', exact: true }).check();
	const [created] = await Promise.all([
		page.waitForResponse((response) => response.url().endsWith('/api/admin/storages') && response.request().method() === 'POST'),
		page.getByRole('button', { name: 'Add', exact: true }).click(),
	]);
	expect(created.status(), await created.text()).toBe(201);
	await expect(page.getByText(TMP_ID, { exact: true }).first()).toBeVisible();

	// Probe works on the new mount.
	const row = page.locator('li', { hasText: TMP_ID }).first();
	await row.getByRole('button', { name: 'Test', exact: true }).click();
	await expect(row.getByText(/items ·/).first()).toBeVisible();

	// Rename through Edit.
	await row.getByRole('button', { name: 'Edit', exact: true }).click();
	const editDialog = page.getByRole('dialog', { name: 'Edit provider e2e-local' });
	await expect(editDialog).toBeVisible();
	// The Name field is the only input capped at 100 chars (the ? help button
	// shares the label text, so match the input, not the label).
	await editDialog.locator('input[maxlength="100"]').fill('e2e-local-renamed');
	await editDialog.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByText('e2e-local-renamed', { exact: true }).first()).toBeVisible();

	// Delete asks twice, then the row is gone.
	const renamed = page.locator('li', { hasText: 'e2e-local-renamed' }).first();
	await renamed.getByRole('button', { name: 'Delete', exact: true }).click();
	await expect(renamed.getByText(/Disconnect this provider/)).toBeVisible();
	await renamed.getByRole('button', { name: 'Confirm delete', exact: true }).click();
	await expect(page.getByText('e2e-local-renamed', { exact: true })).toHaveCount(0);
	const listed = ((await (await request.get('/api/admin/storages', { headers })).json()) as any).storages as any[];
	expect(listed.some((s) => s.id === TMP_ID)).toBe(false);
});

test('Connect rclone is enabled after install+enable with no reload', async ({ page }) => {
	test.skip(process.env.FILEGO_LIVE_RCLONE !== '1', 'Optional rclone image is not available');
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	// Regression: the button used to stay disabled until a full page reload
	// because readiness was only refreshed when the provider count changed.
	const connect = page.getByRole('button', { name: 'Connect rclone', exact: true });
	await expect(connect).toBeEnabled({ timeout: 15000 });
});

test('rclone wizard opens, lists backends and closes cleanly', async ({ page }) => {
	test.skip(process.env.FILEGO_LIVE_RCLONE !== '1', 'Optional rclone image is not available');
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	await page.getByRole('button', { name: 'Connect rclone', exact: true }).click();
	const wizard = page.locator('form, [role="dialog"]').filter({ hasText: 'Choose backend' }).first();
	await expect(page.getByText('Choose backend')).toBeVisible();
	const backend = wizard.locator('select').first();
	await expect(backend.locator('option', { hasText: /^s3$/ })).toHaveCount(1);
	await expect(backend.locator('option', { hasText: /^drive$/ })).toHaveCount(1);
	await page.keyboard.press('Escape');
	await expect(page.getByText('Choose backend')).toHaveCount(0);
});

test('leave one review provider with content for the owner', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await deleteProviderQuiet(request, headers, REVIEW_ID);
	const root = await firstServerRoot(request, headers);
	const dir = await mkdirServerDir(request, headers, root, 'e2e-review');
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	await page.getByRole('button', { name: 'Add provider', exact: true }).click();
	await page.getByPlaceholder('photos').fill(REVIEW_ID);
	await page.getByPlaceholder('/mnt/files').fill(dir);
	await page.getByRole('radio', { name: 'Writable', exact: true }).check();
	const [response] = await Promise.all([
		page.waitForResponse((result) => result.url().endsWith('/api/admin/storages') && result.request().method() === 'POST'),
		page.getByRole('button', { name: 'Add', exact: true }).click(),
	]);
	if (response.status() === 409) {
		await page.getByRole('button', { name: 'Revoke shares', exact: true }).click();
		await page.getByRole('button', { name: 'Apply provider change' }).click();
	} else {
		expect(response.status(), await response.text()).toBe(201);
	}
	await expect(page.getByText(REVIEW_ID, { exact: true }).first()).toBeVisible();
});
