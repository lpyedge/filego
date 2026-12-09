import { test, expect, APIRequestContext, Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { OWNER_PASSWORD, ensureE2EProvider, randomClientIp, useClientAddress, ownerHeaders, ensureFilesView } from './owner';

test.use({ locale: 'en-US' });

async function signIn(page: Page, request: APIRequestContext, clientIp: string) {
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
}

async function dropFiles(page: Page, files: Array<{ name: string; content: string }>) {
	await page.evaluate((items) => {
		const zone = (globalThis as any).document.querySelector('[data-testid="myfiles-dropzone"]');
		if (!zone) throw new Error('no My Files dropzone');
		const dt = new (globalThis as any).DataTransfer();
		for (const item of items) dt.items.add(new (globalThis as any).File([item.content], item.name, { type: 'text/plain' }));
		zone.dispatchEvent(new (globalThis as any).DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
		zone.dispatchEvent(new (globalThis as any).DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
	}, files);
}

test('dragging local files onto My Files shows a dashed dropzone and uploads on drop', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	await ensureE2EProvider(request, headers);
	await signIn(page, request, clientIp);
	const storages = await (await request.get('/api/admin/storages', { headers })).json();
	expect(storages.runtime).toBe('worker');
	const dropzone = page.getByTestId('myfiles-dropzone');
	await expect(dropzone).toBeVisible();
	// The dropzone ignores drags while the list is still loading: wait for it to settle.
	await expect(page.getByText('Loading...')).toHaveCount(0);
	await expect(page.getByText('Drop local files or folders here to upload')).toHaveCount(0);

	// Preview the dashed overlay without dropping: dispatch dragenter only.
	await page.evaluate(() => {
		const zone = (globalThis as any).document.querySelector('[data-testid="myfiles-dropzone"]');
		if (!zone) throw new Error('no My Files dropzone');
		const dt = new (globalThis as any).DataTransfer();
		dt.items.add(new (globalThis as any).File(['peek'], 'peek.txt', { type: 'text/plain' }));
		zone.dispatchEvent(new (globalThis as any).DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
	});
	await expect(page.getByText('Drop local files or folders here to upload')).toBeVisible();
	await page.evaluate(() => {
		const zone = (globalThis as any).document.querySelector('[data-testid="myfiles-dropzone"]');
		if (!zone) throw new Error('no My Files dropzone');
		zone.dispatchEvent(new (globalThis as any).DragEvent('dragleave', { bubbles: true, cancelable: true }));
	});
	await expect(page.getByText('Drop local files or folders here to upload')).toHaveCount(0);

	// A real drop uploads through the ordinary session engine and lists the file.
	const name = `dropped-${Date.now().toString(36)}.txt`;
	await dropFiles(page, [{ name, content: 'dropped-by-playwright' }]);
	await expect(page.getByText('Upload complete.')).toBeVisible();
	await expect(page.locator(`[data-entry-row="${name}"]`)).toBeVisible();
});

test('dropping a local folder recreates its structure, including empty subfolders', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	await ensureE2EProvider(request, headers);
	await signIn(page, request, clientIp);
	const dropzone = page.getByTestId('myfiles-dropzone');
	await expect(dropzone).toBeVisible();
	await expect(page.getByText('Loading...')).toHaveCount(0);

	// CDP synthesizes a trusted OS drop, so webkitGetAsEntry yields genuine directory
	// entries. (Synthetic DataTransfer shadowing does not survive event dispatch, and the
	// dashed overlay itself is already covered by the synthetic test above.) Dispatches need
	// small gaps; back-to-back ones are swallowed by the browser.
	const dir = `dropdir-${Date.now().toString(36)}`;
	const dropPath = `/tmp/opencode/cdpdrop/${dir}`;
	mkdirSync(`${dropPath}/emptysub`, { recursive: true });
	writeFileSync(`${dropPath}/inner.txt`, 'inside-a-dropped-folder');
	const box = await dropzone.boundingBox();
	if (!box) throw new Error('no dropzone box');
	const at = {
		x: box.x + 10,
		y: box.y + 10,
		data: { items: [], files: [dropPath], dragOperationsMask: 1 },
	};
	const session = await page.context().newCDPSession(page);
	await session.send('Input.dispatchDragEvent', { ...at, type: 'dragEnter' });
	await expect(page.getByText('Drop local files or folders here to upload')).toBeVisible();
	await page.waitForTimeout(300);
	await session.send('Input.dispatchDragEvent', { ...at, type: 'drop' });
	await expect(page.getByText('Upload complete.')).toBeVisible();
	await expect(page.locator(`[data-entry-row="${dir}"]`)).toBeVisible();

	// The tree exists server-side: inner file kept, empty subfolder materialized.
	const storageId = ((await (await request.get('/api/admin/storages', { headers })).json()) as any).storages[0].id as string;
	const listed = (await (
		await request.get(`/api/admin/files?storageId=${storageId}&path=${encodeURIComponent(dir)}`, { headers })
	).json()) as any;
	expect(listed.entries.map((entry: any) => entry.path).sort()).toEqual([`${dir}/emptysub`, `${dir}/inner.txt`]);
	const content = await (
		await request.get(`/api/admin/files/content?storageId=${storageId}&path=${encodeURIComponent(`${dir}/inner.txt`)}`, { headers })
	).text();
	expect(content).toBe('inside-a-dropped-folder');
	rmSync(`/tmp/opencode/cdpdrop/${dir}`, { recursive: true, force: true });
});
