import { test, expect } from '@playwright/test';
import { apiHeaders } from './helpers';

test.use({ locale: 'en-US' });
test.skip(process.env.FILEGO_LIVE_RCLONE !== '1', 'Optional rclone image is not available');

// rclone on the live box: extension state, wizard open/close, and the invalid
// paths. No disable (the owner uses it), no real credentials are entered, and
// nothing is committed: an import that cannot verify creates nothing.

test('extension shows the installed build and stays enabled', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	await page.getByRole('button', { name: 'Rclone settings', exact: true }).click();
	await expect(page.getByRole('region', { name: 'Rclone extension' })).toBeVisible();
	await expect(page.getByText(/v1\.\d+\.\d+/)).toBeVisible();
	await expect(page.getByText(/running/i)).toBeVisible();
	const status = (await (await request.get('/api/admin/rclone', { headers })).json()) as any;
	expect(status.installed).toBe(true);
	expect(status.enabled).toBe(true);
});

test('connect opens the wizard, backends list, close discards', async ({ page }) => {
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	const connect = page.getByRole('button', { name: 'Connect rclone', exact: true });
	await expect(connect).toBeEnabled();
	await connect.click();
	const wizard = page.locator('form, [role="dialog"]').filter({ hasText: 'Choose backend' }).first();
	await expect(page.getByText('Choose backend')).toBeVisible();
	await expect(
		wizard
			.locator('select')
			.first()
			.locator('option', { hasText: /^drive$/ }),
	).toHaveCount(1);
	await page.keyboard.press('Escape');
	await expect(page.getByText('Choose backend')).toHaveCount(0);
});

test('bogus import fails loudly and creates nothing', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	await page.getByRole('button', { name: 'Connect rclone', exact: true }).click();
	await expect(page.getByText('Choose backend')).toBeVisible();
	// Rejected without any remote write: an excluded backend type in the dialog,
	// plus escaping roots and unknown types at the API.
	const before = ((await (await request.get('/api/admin/storages', { headers })).json()) as any).storages as any[];
	await page.getByText('Quick import from rclone.conf', { exact: true }).click();
	await page.getByPlaceholder(/\[myremote\]/).fill('[dead]\ntype = local\n');
	await page.getByRole('button', { name: 'Create from rclone.conf', exact: true }).click();
	await expect(page.getByRole('alert')).toBeVisible();
	const badRoot = await request.post('/api/admin/rclone/config/import', {
		headers,
		data: { content: '[d]\ntype = s3\n', root: '../evil' },
	});
	expect(badRoot.status()).toBe(400);
	const badType = await request.post('/api/admin/rclone/config/import', { headers, data: { content: '[d]\ntype = nosuchbackend\n' } });
	expect(badType.status()).toBe(400);
	await page.keyboard.press('Escape');
	const after = ((await (await request.get('/api/admin/storages', { headers })).json()) as any).storages as any[];
	expect(after.map((s: any) => s.id).sort()).toEqual(before.map((s: any) => s.id).sort());
});
