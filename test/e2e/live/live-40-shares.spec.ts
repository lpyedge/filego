import { test, expect } from '@playwright/test';
import { apiHeaders, openProvider } from './helpers';
import { openShareWindow } from '../owner';

test.use({ locale: 'en-US' });

const REVIEW_ID = 'e2e-review';

/** Pages through Share records until the given code is on screen. */
async function findShareRow(page: any, code: string) {
	// Let the first page settle before paging: clicking Load more mid-load
	// can re-fetch page one and wedge the cursor. String form: this file is
	// type-checked without the DOM lib.
	const settled = () =>
		page
			.waitForFunction(
				'document.querySelectorAll(\'[data-testid="share-row"]\').length > 0 || (document.body.textContent || "").includes("No active shares.")',
			)
			.catch(() => undefined);
	await settled();
	for (let i = 0; i < 30; i++) {
		const rows = page.getByTestId('share-row');
		const found = rows.filter({ hasText: code }).first();
		if (await found.count()) return found;
		const more = page.getByRole('button', { name: 'Load more', exact: true }).first();
		if ((await more.count()) === 0) break;
		const before = await rows.count();
		await more.click();
		await page.waitForFunction(`document.querySelectorAll('[data-testid="share-row"]').length > ${before}`).catch(() => undefined);
	}
	return page.getByTestId('share-row').filter({ hasText: code }).first();
}

/** Seeds one managed file through the upload-session API. Idempotent: clears leftovers first. */
async function seedFile(request: any, headers: Record<string, string>, path: string, content: string): Promise<void> {
	await request.post('/api/admin/files/delete', { headers, data: { storageId: REVIEW_ID, path, recursive: true } }).catch(() => undefined);
	const started = await request.post('/api/upload-sessions', {
		headers,
		data: { target: { kind: 'files', storageId: REVIEW_ID, directory: '' } },
	});
	expect(started.ok()).toBeTruthy();
	const { sessionId, uploadToken } = (await started.json()) as any;
	const uploaded = await request.post(`/api/upload-sessions/${sessionId}/files`, {
		headers: { Authorization: `Bearer ${uploadToken}` },
		multipart: {
			files: {
				name: path.split('/').pop() as string,
				mimeType: 'text/plain',
				buffer: Buffer.from(content),
			},
		},
	});
	expect(uploaded.ok()).toBeTruthy();
	const { uploadedFiles } = (await uploaded.json()) as any;
	const done = await request.post(`/api/upload-sessions/${sessionId}/complete`, {
		headers: { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'application/json' },
		data: { fileIds: uploadedFiles.map((f: any) => f.fileId) },
	});
	expect(done.ok()).toBeTruthy();
}

test('shares: create from My Files, retrieve, download, revoke', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await seedFile(request, headers, 'live-share.txt', 'live share bytes');
	await page.goto('/portal/?lang=en');
	await openProvider(page, REVIEW_ID);

	// Select the file and hand it to the share composer.
	await page.locator('[data-entry-row="live-share.txt"]').getByRole('checkbox').check();
	await page.getByRole('toolbar').getByRole('button', { name: 'Share', exact: true }).click();
	await openShareWindow(page);
	const composer = page.getByRole('complementary', { name: 'New share' }).or(page.getByRole('region', { name: 'New share' }));
	await expect(composer.getByText('Shared items (1)')).toBeVisible();
	await page.getByRole('button', { name: 'Upload & Generate Code', exact: true }).click();
	const link = page.locator('textarea[readonly]').first();
	await expect(link).toHaveValue(/\/retrieve\/#[A-HJ-NP-Z0-9]{8}$/);
	const code = (await link.inputValue()).slice(-8);
	console.log(`live share code left for review: ${code}`);

	// Public retrieve lists it and downloads the exact bytes.
	await page.goto(`/retrieve/?lang=en#${code}`);
	await expect(page.getByText('live-share.txt')).toBeVisible();
	const [download] = await Promise.all([
		page.waitForEvent('download'),
		page.getByRole('button', { name: 'Download', exact: true }).first().click(),
	]);
	expect(download.suggestedFilename()).toBe('live-share.txt');
	const saved = await download.path();
	const { readFileSync } = await import('node:fs');
	expect(readFileSync(saved as string, 'utf8')).toBe('live share bytes');

	// Revoke from Share records: retrieval afterwards flags the entry dead.
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Share records', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Share records' })).toBeVisible();
	const row = await findShareRow(page, code);
	await expect(row).toBeVisible();
	await row.getByRole('button', { name: 'More actions' }).click();
	await page.getByRole('menuitem', { name: 'Revoke', exact: true }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByRole('button', { name: 'Revoke', exact: true }).click();
	await expect(page.getByText(/Share revoked/)).toBeVisible();

	// Leave one live share behind for the owner's own review round.
	await page.goto('/portal/?lang=en');
	await openProvider(page, REVIEW_ID);
	await page.locator('[data-entry-row="live-share.txt"]').getByRole('checkbox').check();
	await page.getByRole('toolbar').getByRole('button', { name: 'Share', exact: true }).click();
	await openShareWindow(page);
	await page.getByRole('button', { name: 'Upload & Generate Code', exact: true }).click();
	const link2 = page.locator('textarea[readonly]').first();
	await expect(link2).toHaveValue(/\/retrieve\/#[A-HJ-NP-Z0-9]{8}$/);
	const liveCode = (await link2.inputValue()).slice(-8);
	console.log(`live share code left LIVE for review: ${liveCode}`);

	// A two-file share exercises the retrieve page's whole-zip download.
	// Re-seed both files so the run is repeatable regardless of order.
	await seedFile(request, headers, 'hello.txt', 'hello live e2e reviewed');
	await seedFile(request, headers, 'live-share.txt', 'live share bytes');
	await page.goto('/portal/?lang=en');
	await openProvider(page, REVIEW_ID);
	await page.locator('[data-entry-row="hello.txt"]').getByRole('checkbox').check();
	await page.locator('[data-entry-row="live-share.txt"]').getByRole('checkbox').check();
	await page.getByRole('toolbar').getByRole('button', { name: 'Share', exact: true }).click();
	await openShareWindow(page);
	await page.getByRole('button', { name: 'Upload & Generate Code', exact: true }).click();
	const link3 = page.locator('textarea[readonly]').first();
	await expect(link3).toHaveValue(/\/retrieve\/#[A-HJ-NP-Z0-9]{8}$/);
	const zipCode = (await link3.inputValue()).slice(-8);
	await page.goto(`/retrieve/?lang=en#${zipCode}`);
	await page.getByRole('button', { name: 'Download all', exact: true }).click();
	const [zip] = await Promise.all([page.waitForEvent('download')]);
	expect(zip.suggestedFilename()).toMatch(/\.zip$/);
	const zipPath = await zip.path();
	expect(zipPath).toBeTruthy();
	const { readFileSync: readZip } = await import('node:fs');
	const magic = readZip(zipPath as string).subarray(0, 4);
	expect(magic[0]).toBe(0x50);
	expect(magic[1]).toBe(0x4b);
	console.log(`second live share (zip-checked) left LIVE for review: ${zipCode}`);
});

test('share expiry can be extended and shortened from Share records, then revoked', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	// A 1-day share can be extended outward (a permanent one already outlasts any choice).
	const created = await request.post('/api/admin/files/share', {
		headers,
		data: { storageId: REVIEW_ID, paths: ['live-share.txt'], validityDays: 1 },
	});
	expect(created.ok()).toBeTruthy();
	const { retrievalCode } = (await created.json()) as any;
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Share records', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Share records' })).toBeVisible();
	const row = await findShareRow(page, retrievalCode);
	await expect(row).toBeVisible();
	const before = await row.textContent();
	const extendDialog = async (choice: string) => {
		await row.getByRole('button', { name: 'More actions' }).click();
		await page.getByRole('menuitem', { name: 'Set expiry' }).click();
		const dialog = page.getByRole('dialog', { name: 'Set expiry' });
		await dialog.getByLabel('Set expiry to').selectOption(choice);
		await dialog.getByRole('button', { name: 'Update', exact: true }).click();
		await expect(page.getByText('Expiry updated.')).toBeVisible();
	};
	await extendDialog('30');
	const after = await row.textContent();
	expect(after).not.toBe(before);
	// And back down again: shortening works the same way.
	await extendDialog('1');
	await expect.poll(() => row.textContent()).not.toBe(after);
	// A permanent share can be shortened too.
	await extendDialog('-1');
	// Cleanup: revoke the extended share (the suite leaves one other live share).
	await row.getByRole('button', { name: 'More actions' }).click();
	await page.getByRole('menuitem', { name: 'Revoke', exact: true }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click();
	await expect(page.getByText(/Share revoked/)).toBeVisible();
});

test('cross-provider share lists and downloads from both mounts', async ({ page, request }) => {
	await apiHeaders(request);
	// One file on the builtin r2 mount, one on the review mount. The composer
	// accepts drops from different providers into one share.
	const dropIntoComposer = async (storageId: string, path: string, name: string, kind: 'file' | 'directory' = 'file') => {
		// Wait for the row itself: the locations view renders before entries load.
		await expect(page.locator(`[data-entry-row="${path}"]`).first()).toBeVisible({ timeout: 15000 });
		await page.evaluate(
			`((storageId, item) => {
				const row = document.querySelector('[data-entry-row="' + CSS.escape(item.path) + '"]');
				if (!row) throw new Error('no row for ' + item.path);
				const dt = new DataTransfer();
				dt.setData('application/x-filego-entries', JSON.stringify({ storageId, paths: [item] }));
				const zone = document.querySelector('[data-testid="share-dropzone"]') ?? document.querySelector('[data-share-drop]');
				if (!zone) throw new Error('no share dropzone');
				zone.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
				zone.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
			})(${JSON.stringify(storageId)}, ${JSON.stringify({ path, name, kind })})`,
		);
	};
	await page.goto('/portal/?lang=en');
	await openProvider(page, REVIEW_ID);
	// On a narrow screen the share window starts collapsed into a bubble
	await openShareWindow(page);
	await dropIntoComposer(REVIEW_ID, 'live-share.txt', 'live-share.txt');
	await expect(page.getByText('Shared items (1)')).toBeVisible();
	// On a narrow screen the open window covers the page: collapse it into the bubble to browse on
	const collapse = page.getByRole('button', { name: 'Collapse share window', exact: true });
	if (await collapse.isVisible()) await collapse.click();
	// In-app hop to the other mount: a full reload would drop the staged item.
	await page.getByRole('region', { name: 'My Files' }).getByRole('button', { name: 'My Files', exact: true }).click();
	await page.getByRole('button', { name: 'Local', exact: true }).click();
	await expect(page.getByTestId('myfiles-dropzone')).toBeVisible();
	await page.getByRole('button', { name: 'Docs', exact: true }).click();
	await expect(page.locator('[data-entry-row="Docs/seed-a.txt"]')).toBeVisible();
	await dropIntoComposer('r2', 'Docs/seed-a.txt', 'seed-a.txt');
	await openShareWindow(page);
	const composer = page.getByRole('complementary', { name: 'New share' }).or(page.getByRole('region', { name: 'New share' }));
	await expect(composer.getByText('Shared items (2)')).toBeVisible();
	await page.getByRole('button', { name: 'Upload & Generate Code', exact: true }).click();
	const link = page.locator('textarea[readonly]').first();
	await expect(link).toHaveValue(/\/retrieve\/#[A-HJ-NP-Z0-9]{8}$/);
	const code = (await link.inputValue()).slice(-8);
	console.log(`live CROSS-PROVIDER share left LIVE for review: ${code}`);
	await page.goto(`/retrieve/?lang=en#${code}`);
	await expect(page.getByText('live-share.txt')).toBeVisible();
	await expect(page.getByText('seed-a.txt')).toBeVisible();
	const seen: Record<string, string> = {};
	for (let i = 0; i < 2; i++) {
		const [download] = await Promise.all([
			page.waitForEvent('download'),
			page.getByRole('button', { name: 'Download', exact: true }).nth(i).click(),
		]);
		const saved = await download.path();
		const { readFileSync } = await import('node:fs');
		seen[download.suggestedFilename()] = readFileSync(saved as string, 'utf8');
	}
	expect(seen['live-share.txt']).toBe('live share bytes');
	expect((seen['seed-a.txt'] ?? '').length).toBeGreaterThan(0);
});
