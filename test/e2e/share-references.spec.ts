import { test, expect, APIRequestContext, Page } from '@playwright/test';
import { OWNER_PASSWORD, ensureE2EProvider, randomClientIp, useClientAddress, ownerHeaders, ensureFilesView, revealEntry } from './owner';

test.use({ locale: 'en-US' });

async function signIn(page: Page, request: APIRequestContext) {
	await useClientAddress(page, randomClientIp());
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
}

async function seedManagedFile(
	request: APIRequestContext,
	clientIp: string,
	storageId: string,
	path: string,
	content: string,
	directory = '',
): Promise<void> {
	const headers = await ownerHeaders(request, clientIp);
	if (directory !== '') {
		const mkdir = await request.post('/api/admin/files/mkdir', {
			headers,
			data: { storageId, path: directory },
		});
		// An earlier run may have left the folder behind; that is fine
		expect([200, 409]).toContain(mkdir.status());
	}
	// Desktop and mobile projects share one server, so a fixed seed name may already exist: clear it first.
	const target = directory === '' ? path : `${directory}/${path.split('/').pop()}`;
	await request.post('/api/admin/files/delete', { headers, data: { storageId, path: target } });
	const session = await (
		await request.post('/api/upload-sessions', { headers, data: { target: { kind: 'files', storageId, directory } } })
	).json();
	const upload = await request.post(`/api/upload-sessions/${session.sessionId}/files`, {
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
		multipart: { files: { name: path.split('/').pop() ?? 'file', mimeType: 'application/octet-stream', buffer: Buffer.from(content) } },
	});
	expect(upload.status()).toBe(200);
	const fileId = ((await upload.json()) as any).uploadedFiles[0].fileId;
	const done = await request.post(`/api/upload-sessions/${session.sessionId}/complete`, {
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
		data: { fileIds: [fileId] },
	});
	expect(done.status()).toBe(200);
}

async function dropIntoComposer(page: Page, storageId: string, item: { path: string; name: string; kind: 'file' | 'directory' }) {
	const row = page.locator(`[data-entry-row="${item.path}"]`);
	await expect(row).toBeVisible();
	// HTML5 drags cannot be synthesized with the mouse alone: dispatch the drag with a
	// real DataTransfer inside the page instead (evaluated as a string, so this file
	// needs no DOM library).
	const script = [
		`const storageId = ${JSON.stringify(storageId)};`,
		`const item = ${JSON.stringify(item)};`,
		`const row = document.querySelector('[data-entry-row="' + CSS.escape(item.path) + '"]');`,
		`if (!row) throw new Error('no row for ' + item.path);`,
		`const dt = new DataTransfer();`,
		`dt.setData('application/x-filego-entries', JSON.stringify({ storageId: storageId, paths: [item] }));`,
		`row.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true, cancelable: true }));`,
		`const zone = document.querySelector('[data-testid="share-dropzone"]');`,
		`if (!zone) throw new Error('no drop zone');`,
		`zone.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));`,
		`zone.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));`,
	].join('\n');
	await page.evaluate(script);
}

test('a dragged managed file becomes a reference share; deleting it marks the entry', async ({ page, request, isMobile }) => {
	test.skip(isMobile, 'dragging files into the share window is a pointer interaction');
	const clientIp = randomClientIp();
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	const storageId = await ensureE2EProvider(request, await ownerHeaders(request, clientIp));
	await seedManagedFile(request, clientIp, storageId, 'ref-me.bin', 'live original');
	await seedManagedFile(request, clientIp, storageId, 'ref-live.bin', 'stays live');
	await signIn(page, request);

	// The files live in My Files; drag them into the share composer
	await revealEntry(page, 'ref-me.bin');
	await dropIntoComposer(page, storageId, { path: 'ref-me.bin', name: 'ref-me.bin', kind: 'file' });
	await dropIntoComposer(page, storageId, { path: 'ref-live.bin', name: 'ref-live.bin', kind: 'file' });
	// The dropped files stage as references, grouped and removable as a unit
	await expect(page.getByText('ref-me.bin').first()).toBeVisible();
	await expect(page.getByText('ref-live.bin').first()).toBeVisible();

	// Reference shares carry no bytes of their own, so no upload happens: completing is instant
	await page.getByRole('button', { name: 'Upload & Generate Code' }).click();
	const link = page.locator('textarea[readonly]').first();
	await expect(link).toHaveValue(/\/retrieve\/#[A-HJ-NP-Z0-9]{8}$/);
	const code = (await link.inputValue()).slice(-8);

	// The retrieval lists them as live files with working downloads
	await page.goto(`/retrieve/?lang=en#${code}`);
	await expect(page.getByText('ref-me.bin')).toBeVisible();
	await expect(page.getByText('ref-live.bin')).toBeVisible();
	await expect(page.getByText('This shared item is no longer available.')).toHaveCount(0);

	// Deleting one original kills its reference: the entry stays, flagged, with a disabled
	// download that states why instead of failing on click, while the other file stays live
	const headers = await ownerHeaders(request, clientIp);
	const deleted = await request.post('/api/admin/files/delete', {
		headers,
		data: { storageId, path: 'ref-me.bin' },
	});
	expect(deleted.status()).toBe(200);
	await page.reload();
	await expect(page.getByText('This shared item is no longer available.')).toBeVisible();
	await expect(page.getByText('ref-live.bin')).toBeVisible();
	const deadDownload = page.getByRole('button', { name: 'This shared item is no longer available.' });
	await expect(deadDownload).toBeVisible();
	await expect(deadDownload).toHaveAttribute('aria-disabled', 'true');
	// The button stays clickable on purpose (aria-disabled, never disabled) so the reason shows on tap.
	await deadDownload.click({ force: true });
	await expect(page.getByRole('alert')).toHaveText('This shared item is no longer available.');
});

test('a dropped folder stages as one live root and deletes as a whole', async ({ page, request, isMobile }) => {
	test.skip(isMobile, 'dragging files into the share window is a pointer interaction');
	const clientIp = randomClientIp();
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	const storageId = await ensureE2EProvider(request, await ownerHeaders(request, clientIp));
	await seedManagedFile(request, clientIp, storageId, 'plans/note.txt', 'quarterly notes', 'plans');
	await signIn(page, request);

	// Dropping the folder stages one live root (not a snapshot of its children)
	await revealEntry(page, 'plans');
	await dropIntoComposer(page, storageId, { path: 'plans', name: 'plans', kind: 'directory' });
	const composer = page.getByRole('complementary', { name: 'New share' });
	await expect(composer.getByText('Shared items (1)')).toBeVisible();
	await expect(composer.getByText('plans', { exact: true })).toBeVisible();

	// Removing the staged root drops the whole reference at once
	await composer.getByRole('button', { name: 'Remove file plans' }).click();
	await expect(composer.getByText('Shared items (1)')).toHaveCount(0);
	await expect(composer.getByText('plans', { exact: true })).toHaveCount(0);

	// Dropping it again and completing it shares the live structure
	await dropIntoComposer(page, storageId, { path: 'plans', name: 'plans', kind: 'directory' });
	await expect(composer.getByText('Shared items (1)')).toBeVisible();
	await page.getByRole('button', { name: 'Upload & Generate Code' }).first().click();
	const link = page.locator('textarea[readonly]').first();
	await expect(link).toHaveValue(/\/retrieve\/#[A-HJ-NP-Z0-9]{8}$/);
	const code = (await link.inputValue()).slice(-8);

	// The retrieval page lists the folder's live children
	await page.goto(`/retrieve/?lang=en#${code}`);
	await expect(page.getByText('note.txt', { exact: true })).toHaveCount(0);
	await page.getByRole('button', { name: 'plans', exact: true }).click();
	await expect(page.getByText('note.txt', { exact: true })).toBeVisible();
});
