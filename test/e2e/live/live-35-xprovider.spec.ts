import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import {
	apiHeaders,
	deleteFixture,
	deleteProviderQuiet,
	ensureReviewProvider,
	expectTransferSettled,
	firstServerRoot,
	mkdirServerDir,
	openProvider,
	gotoProvider,
	REVIEW_ID,
	uploadText,
} from './helpers';

test.use({ locale: 'en-US' });

const X_ID = 'e2e-x';

// Cross-provider moves through the UI destination picker (home → provider list).
// r2 is only ever read; the scratch provider is deleted at the end.
test('cross-provider copy r2 -> local, then move local -> local', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await ensureReviewProvider(request, headers);
	await deleteProviderQuiet(request, headers, X_ID);
	// Hermetic target: no stale copy from a previous run.
	await deleteFixture(request, headers, REVIEW_ID, 'seed-a.txt');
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

test('real S3: upload and copy to local without changing the source', async ({ page, request }) => {
	const endpoint = process.env.FILEGO_LIVE_S3_ENDPOINT;
	test.skip(!endpoint, 'Optional SeaweedFS image is not available');
	const headers = await apiHeaders(request);
	await ensureReviewProvider(request, headers);
	const source = 'e2e-s3';
	const filename = `live-s3-${randomUUID()}.txt`;
	const content = 'real S3 to local';
	await deleteProviderQuiet(request, headers, source);
	await expect
		.poll(
			async () => {
				const response = await request.post('/api/admin/storages', {
					headers,
					data: {
						id: source,
						name: source,
						type: 's3',
						endpoint,
						bucket: 'filego-live',
						region: 'us-east-1',
						pathStyle: true,
						readOnly: false,
						credentials: { ACCESS_KEY_ID: 'filego-live', SECRET_ACCESS_KEY: 'filego-live-secret' },
					},
				});
				return response.status() === 201 ? 'created' : `${response.status()}: ${await response.text()}`;
			},
			{ timeout: 20_000 },
		)
		.toBe('created');
	await expect
		.poll(async () => (await request.get(`/api/admin/files?storageId=${source}&path=`, { headers })).status(), { timeout: 20_000 })
		.toBe(200);
	await uploadText(request, headers, source, '', filename, content);

	await gotoProvider(page, source);
	await page.locator(`[data-entry-row="${filename}"]`).getByRole('checkbox').check();
	await page.getByRole('toolbar').getByRole('button', { name: 'Copy', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: 'Copy' });
	await dialog.getByRole('button', { name: 'Home', exact: true }).click();
	await dialog.locator('li', { hasText: REVIEW_ID }).getByRole('button').click();
	await expect(dialog.getByText(`Destination folder: ${REVIEW_ID}`)).toBeVisible();
	await dialog.getByRole('button', { name: 'Copy', exact: true }).click();
	await expectTransferSettled(page, request, headers, 'Copied.');
	const history = (await (await request.get('/api/admin/transfers', { headers })).json()) as {
		records: { files: { sourcePath: string; status: string }[] }[];
	};
	const item = history.records.flatMap((record) => record.files).find(({ sourcePath }) => sourcePath === filename);
	expect(
		item,
		JSON.stringify(history.records.find((record) => record.files.some(({ sourcePath }) => sourcePath === filename))),
	).toMatchObject({
		status: 'done',
	});

	for (const storageId of [source, REVIEW_ID]) {
		const response = await request.get(`/api/admin/files/content?storageId=${storageId}&path=${filename}`, { headers });
		const body = await response.text();
		expect(response.status(), `${storageId}: ${body}`).toBe(200);
		expect(body).toBe(content);
	}
	await deleteProviderQuiet(request, headers, source);
});
