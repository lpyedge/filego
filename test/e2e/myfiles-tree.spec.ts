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
): Promise<void> {
	const headers = await ownerHeaders(request, clientIp);
	const directory = path.includes('/') ? path.split('/').slice(0, -1).join('/') : '';
	if (directory !== '') {
		const mkdir = await request.post('/api/admin/files/mkdir', { headers, data: { storageId, path: directory } });
		expect([200, 409]).toContain(mkdir.status());
	}
	const session = await (
		await request.post('/api/upload-sessions', { headers, data: { target: { kind: 'files', storageId, directory } } })
	).json();
	const upload = await request.post(`/api/upload-sessions/${session.sessionId}/files`, {
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
		multipart: { files: { name: path.split('/').pop() ?? 'file', mimeType: 'text/plain', buffer: Buffer.from(content) } },
	});
	expect(upload.status()).toBe(200);
	const fileId = ((await upload.json()) as any).uploadedFiles[0].fileId;
	const done = await request.post(`/api/upload-sessions/${session.sessionId}/complete`, {
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
		data: { fileIds: [fileId] },
	});
	expect([200, 409]).toContain(done.status());
}

test('a My Files folder expands inline and collapses again', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const tag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
	const dir = `tree-${tag}`;
	const inner = `${dir}/inner-${tag}.txt`;
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	const storageId = await ensureE2EProvider(request, await ownerHeaders(request, clientIp));
	await seedManagedFile(request, clientIp, storageId, inner, 'inside content');
	await signIn(page, request);

	// The folder row is visible with a collapsed toggle; the child is not yet listed
	await revealEntry(page, dir);
	await expect(page.locator(`[data-entry-row="${inner}"]`)).toHaveCount(0);
	await expect(page.getByRole('button', { name: `Expand folder ${dir}` })).toBeVisible();

	// Expanding lists the child inline, under the same list
	await page.getByRole('button', { name: `Expand folder ${dir}` }).click();
	await expect(page.locator(`[data-entry-row="${inner}"]`)).toBeVisible();
	await expect(page.getByRole('button', { name: `Collapse folder ${dir}` })).toBeVisible();

	// The expanded child opens its own text preview
	await page.locator(`[data-entry-row="${inner}"]`).dblclick();
	await expect(page.getByRole('dialog', { name: `inner-${tag}.txt` })).toBeVisible();
	await expect(page.getByRole('dialog', { name: `inner-${tag}.txt` }).getByText('inside content')).toBeVisible();
	await page.keyboard.press('Escape');

	// Collapsing hides the child again
	await page.getByRole('button', { name: `Collapse folder ${dir}` }).click();
	await expect(page.locator(`[data-entry-row="${inner}"]`)).toHaveCount(0);
	await expect(page.getByRole('button', { name: `Expand folder ${dir}` })).toBeVisible();
});
