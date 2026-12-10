import { test, expect, APIRequestContext, Page } from '@playwright/test';
import { OWNER_PASSWORD, ensureE2EProvider, randomClientIp, useClientAddress, ownerHeaders, ensureFilesView } from './owner';

test.use({ locale: 'en-US' });

async function signIn(page: Page, request: APIRequestContext, clientIp: string, headers: Record<string, string>) {
	const storageId = await ensureE2EProvider(request, headers);
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	return storageId;
}

async function seedFile(
	request: APIRequestContext,
	clientIp: string,
	headers: Record<string, string>,
	storageId: string,
	path: string,
	content: string,
) {
	const session = await (
		await request.post('/api/upload-sessions', { headers, data: { target: { kind: 'files', storageId, directory: '' } } })
	).json();
	const upload = await request.post(`/api/upload-sessions/${session.sessionId}/files`, {
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
		multipart: { files: { name: path, mimeType: 'text/plain', buffer: Buffer.from(content) } },
	});
	expect(upload.status()).toBe(200);
	const fileId = ((await upload.json()) as any).uploadedFiles[0].fileId;
	const done = await request.post(`/api/upload-sessions/${session.sessionId}/complete`, {
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
		data: { fileIds: [fileId] },
	});
	expect(done.status()).toBe(200);
}

test('copy and move across providers from the storage picker', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const storageId = await signIn(page, request, clientIp, headers);
	const tag = Date.now().toString(36);
	const fileName = `xplat-${tag}.txt`;
	await seedFile(request, clientIp, headers, storageId, fileName, 'cross-provider bytes');
	await request.post('/api/admin/storages', {
		headers,
		data: { id: `xextra-${tag}`, name: `Extra ${tag}`, type: 'r2', root: `mounts/xextra-${tag}/`, readOnly: false },
	});
	await page.reload();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
	await expect(page.locator(`[data-entry-row="${fileName}"]`)).toBeVisible();

	// Pick the file, open the copy dialog, then jump to the providers root.
	await page.locator(`[data-entry-row="${fileName}"]`).getByRole('checkbox').check();
	await page.getByRole('toolbar').getByRole('button', { name: 'Copy', exact: true }).click();
	const dialog = page.getByRole('dialog');
	await expect(dialog).toBeVisible();
	await dialog.getByTestId('movecopy-root').click();
	await expect(dialog.getByTestId('movecopy-providers')).toBeVisible();
	await expect(dialog.getByRole('button', { name: new RegExp(`^Extra ${tag}`) })).toBeVisible();
	// The source mount stays listed too, under its own name (Local on Node, R2 on Workers).
	const providers = (await (await request.get('/api/admin/storages', { headers })).json()) as any;
	const defaultName = (providers.storages as any[]).find((storage: any) => storage.id === storageId)?.name ?? 'Local';
	await expect(dialog.getByTestId('movecopy-providers').getByText(defaultName, { exact: true })).toBeVisible();

	// Enter the extra mount and copy to its root.
	await dialog.getByRole('button', { name: new RegExp(`^Extra ${tag}`) }).click();
	await dialog.getByRole('button', { name: 'Copy', exact: true }).click();
	await expect(page.getByText('Copied.')).toBeVisible();
	const copied = (await (await request.get(`/api/admin/files?storageId=xextra-${tag}&path=`, { headers })).json()) as any;
	expect(copied.entries.map((entry: any) => entry.path)).toContain(fileName);
	const kept = (await (await request.get(`/api/admin/files?storageId=${storageId}&path=`, { headers })).json()) as any;
	expect(kept.entries.map((entry: any) => entry.path)).toContain(fileName);

	// Move across providers with a rename: the source file must leave its mount.
	const movedName = `moved-${tag}.txt`;
	await page.locator(`[data-entry-row="${fileName}"]`).getByRole('checkbox').check();
	await page.getByRole('toolbar').getByRole('button', { name: 'Copy', exact: true }).click();
	const moveDialog = page.getByRole('dialog');
	await moveDialog.getByLabel('Name', { exact: true }).fill(movedName);
	await moveDialog.getByRole('checkbox', { name: 'Move (delete the originals)' }).check();
	await moveDialog.getByTestId('movecopy-root').click();
	await moveDialog.getByRole('button', { name: new RegExp(`^Extra ${tag}`) }).click();
	await moveDialog.getByRole('button', { name: 'Move', exact: true }).click();
	await expect(page.getByText('Moved.')).toBeVisible();
	const afterMoveSource = (await (await request.get(`/api/admin/files?storageId=${storageId}&path=`, { headers })).json()) as any;
	expect(afterMoveSource.entries.map((entry: any) => entry.path)).not.toContain(fileName);
	const afterMoveDest = (await (await request.get(`/api/admin/files?storageId=xextra-${tag}&path=`, { headers })).json()) as any;
	expect(afterMoveDest.entries.map((entry: any) => entry.path)).toContain(movedName);

	// The history entry records the operation with per-file outcomes.
	// History is now a page; the detail opens as a modal on top.
	await page.getByRole('button', { name: 'Copy / move history' }).click();
	await expect(page.getByRole('heading', { name: 'Copy / move history' })).toBeVisible();
	await page
		.getByText(/Move ·/)
		.first()
		.click();
	const detail = page.getByRole('dialog');
	await expect(detail.getByText(movedName).first()).toBeVisible();
	await expect(detail.getByText(`${fileName} → ${movedName}`)).toBeVisible();
	await detail.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(detail).toHaveCount(0);

	// The extra mount stays behind by design: writable mounts cannot be deleted through
	// the API, so later suites must not assume a single-provider view (see ensureFilesView).
});
