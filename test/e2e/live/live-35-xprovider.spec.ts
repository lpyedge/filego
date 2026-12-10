import { test, expect } from '@playwright/test';
import {
	apiHeaders,
	deleteProviderQuiet,
	expectTransferSettled,
	firstServerRoot,
	mkdirServerDir,
	openProvider,
	gotoProvider,
} from './helpers';

test.use({ locale: 'en-US' });

const X_ID = 'e2e-x';
const REVIEW_ID = 'e2e-review';

// Cross-provider moves through the UI destination picker (home → provider list).
// r2 is only ever read; the scratch provider is deleted at the end.
test('cross-provider copy r2 -> local, then move local -> local', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await deleteProviderQuiet(request, headers, X_ID);
	// Hermetic target: no stale copy from a previous run.
	await request.post('/api/admin/files/delete', { headers, data: { storageId: REVIEW_ID, path: 'seed-a.txt', recursive: true } });
	const root = await firstServerRoot(request, headers);
	const dir = await mkdirServerDir(request, headers, root, 'e2e-x');

	// Scratch writable provider.
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	await page.getByRole('button', { name: 'Add provider', exact: true }).click();
	await page.getByPlaceholder('photos').fill(X_ID);
	await page.getByPlaceholder('/mnt/files').fill(dir);
	await page.getByRole('radio', { name: 'Writable', exact: true }).check();
	await page.getByRole('button', { name: 'Add', exact: true }).click();
	await expect(page.getByText(X_ID, { exact: true }).first()).toBeVisible();

	// Copy the builtin seed file from r2 into the scratch provider.
	await page.getByRole('button', { name: 'My Files', exact: true }).click();
	await openProvider(page, 'Local');
	await page.getByRole('button', { name: 'Docs', exact: true }).click();
	await page.locator('[data-entry-row="Docs/seed-a.txt"]').getByRole('checkbox').check();
	const toolbar = page.getByRole('toolbar');
	await toolbar.getByRole('button', { name: 'Copy', exact: true }).click();
	const copyDialog = page.getByRole('dialog', { name: 'Copy' });
	await expect(copyDialog).toBeVisible();
	await copyDialog.getByRole('button', { name: 'Home', exact: true }).click();
	await copyDialog.locator('li', { hasText: X_ID }).getByRole('button').click();
	await expect(copyDialog.getByText(`Destination folder: ${X_ID}`)).toBeVisible();
	await copyDialog.getByRole('button', { name: 'Copy', exact: true }).click();
	await expect(copyDialog).toHaveCount(0);
	await expectTransferSettled(page, request, headers, 'Copied.');
	const onX = (await (await request.get(`/api/admin/files?storageId=${X_ID}&path=`, { headers })).json()) as any;
	expect((onX.entries as any[]).map((e: any) => e.path)).toContain('seed-a.txt');

	// Move it from the scratch provider into the review provider (move box ticked in the Copy dialog).
	await gotoProvider(page, X_ID);
	await page.locator('[data-entry-row="seed-a.txt"]').getByRole('checkbox').check();
	await toolbar.getByRole('button', { name: 'Copy', exact: true }).click();
	const copyMoveDialog = page.getByRole('dialog', { name: 'Copy' });
	await expect(copyMoveDialog).toBeVisible();
	await copyMoveDialog.getByRole('checkbox', { name: 'Move (delete the originals)' }).check();
	const moveDialog = page.getByRole('dialog', { name: 'Move' });
	await expect(moveDialog).toBeVisible();
	await moveDialog.getByRole('button', { name: 'Home', exact: true }).click();
	await moveDialog.locator('li', { hasText: REVIEW_ID }).getByRole('button').click();
	await expect(moveDialog.getByText(`Destination folder: ${REVIEW_ID}`)).toBeVisible();
	await moveDialog.getByRole('button', { name: 'Move', exact: true }).click();
	await expect(moveDialog).toHaveCount(0);
	await expectTransferSettled(page, request, headers, 'Moved.');
	const onReview = (await (await request.get(`/api/admin/files?storageId=${REVIEW_ID}&path=`, { headers })).json()) as any;
	expect((onReview.entries as any[]).map((e: any) => e.path)).toContain('seed-a.txt');
	const goneFromX = (await (await request.get(`/api/admin/files?storageId=${X_ID}&path=`, { headers })).json()) as any;
	expect((goneFromX.entries as any[]).map((e: any) => e.path)).not.toContain('seed-a.txt');

	// Scratch provider goes away; builtin r2 was only read.
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	const row = page.locator('li', { hasText: X_ID }).first();
	await row.getByRole('button', { name: 'Delete', exact: true }).click();
	await expect(row.getByText(/Disconnect this provider/)).toBeVisible();
	await row.getByRole('button', { name: 'Confirm delete', exact: true }).click();
	await expect(page.getByText(X_ID, { exact: true })).toHaveCount(0);
});
