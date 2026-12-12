import { expect, test } from '@playwright/test';
import { ensureE2EProvider, ensureFilesView, OWNER_PASSWORD, ownerHeaders, randomClientIp, useClientAddress } from './owner';

test('search covers every page at the current level and can retry a failed page', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	await ensureE2EProvider(request, headers);
	await useClientAddress(page, clientIp);
	let fail = true;
	const paths: string[] = [];
	await page.route(/\/api\/admin\/files\?/, async (route) => {
		const { searchParams } = new URL(route.request().url());
		const path = searchParams.get('path') ?? '';
		paths.push(path);
		if (path !== '') {
			return route.fulfill({ json: { entries: [{ kind: 'file', path: 'nested/needle.txt', name: 'needle.txt' }], cursor: null } });
		}
		if (!searchParams.has('cursor')) {
			return route.fulfill({
				json: { entries: [{ kind: 'directory', path: 'nested', name: 'nested' }], cursor: 'second-page' },
			});
		}
		if (fail) return route.fulfill({ status: 503, json: { code: 'STORAGE_UNAVAILABLE' } });
		return route.fulfill({ json: { entries: [{ kind: 'file', path: 'needle.txt', name: 'needle.txt' }], cursor: null } });
	});

	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
	await expect(page.locator('[data-entry-row="nested"]')).toBeVisible();
	const search = page.getByRole('searchbox', { name: 'Search this folder' });
	await search.fill('NEEDLE');
	await expect(page.getByText('Could not finish searching this folder.')).toBeVisible();
	await expect(page.getByText('No matching files or folders at this level.')).toHaveCount(0);
	fail = false;
	await page.getByRole('button', { name: 'Retry search' }).click();
	await expect(page.getByText('Matches at this level: 1')).toBeVisible();
	await expect(page.locator('[data-entry-row="needle.txt"]')).toBeVisible();
	expect(paths.every((path) => path === '')).toBe(true);

	const scanned = paths.length;
	await search.fill('unmatched');
	await expect(page.getByText('No matching files or folders at this level.')).toBeVisible();
	expect(paths).toHaveLength(scanned);
	await search.clear();
	await expect(page.locator('[data-entry-row="nested"]')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Load more', exact: true })).toBeVisible();
});
