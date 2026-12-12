import { test, expect } from '@playwright/test';
import {
	OWNER_PASSWORD,
	ensureE2EProvider,
	randomClientIp,
	useClientAddress,
	ownerHeaders,
	ensureFilesView,
	createViaNewMenu,
	revealEntry,
} from './owner';

test.use({ locale: 'en-US' });

test('operation feedback floats as a dismissible toast', async ({ page, request }, testInfo) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const storageId = await ensureE2EProvider(request, headers);
	const tag = `zx${Date.now().toString(36)}`;
	// Seed a file: creating a folder over it must fail, and that failure floats as a toast
	const session = await (
		await request.post('/api/upload-sessions', { headers, data: { target: { kind: 'files', storageId, directory: '' } } })
	).json();
	const fileName = `dup-${tag}.txt`;
	const upload = await request.post(`/api/upload-sessions/${session.sessionId}/files`, {
		headers: { Authorization: `Bearer ${session.uploadToken}` },
		multipart: { files: { name: fileName, mimeType: 'text/plain', buffer: Buffer.from('seed') } },
	});
	expect(upload.status()).toBe(200);
	const fileId = ((await upload.json()) as any).uploadedFiles[0].fileId;
	const done = await request.post(`/api/upload-sessions/${session.sessionId}/complete`, {
		headers: { Authorization: `Bearer ${session.uploadToken}` },
		data: { fileIds: [fileId] },
	});
	expect(done.status()).toBe(200);
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
	await revealEntry(page, fileName);

	// A name already used here is refused inside the dialog, before any request is sent
	await page.getByRole('button', { name: 'New', exact: true }).click();
	await page.getByRole('menuitem', { name: 'New folder', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: 'New folder' });
	await dialog.getByRole('textbox').fill(fileName);
	await dialog.getByRole('button', { name: 'Create', exact: true }).click();
	await expect(dialog.getByRole('alert')).toContainText('already in use');
	await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

	// A fresh name succeeds: the result floats above the content as a dismissible toast
	await createViaNewMenu(page, 'New folder', `${tag}-dir`);
	const toast = page.getByRole('status').filter({ hasText: 'Folder created' });
	await expect(toast).toBeVisible();
	await page.screenshot({ path: testInfo.outputPath('toast.png'), fullPage: false });
	// Manual close via the X button
	await toast.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(toast).toHaveCount(0);
});
