import { test, expect, APIRequestContext, Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { OWNER_PASSWORD, ensureE2EProvider, randomClientIp, useClientAddress, ownerHeaders, ensureFilesView, revealEntry } from './owner';

test.use({ locale: 'en-US' });

async function signIn(page: Page, request: APIRequestContext, clientIp: string) {
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
	await expect(page.getByRole('button', { name: 'New', exact: true })).toBeEnabled();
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
	await revealEntry(page, name);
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
	await revealEntry(page, dir);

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

test('folder upload reports partial results and retries unfinished directories only', async ({ page, request }, testInfo) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	await ensureE2EProvider(request, headers);
	await signIn(page, request, clientIp);

	const root = `retry-folders-${testInfo.project.name}-${Date.now().toString(36)}`;
	const directories = ['first', 'second', 'third'].map((name) => `${root}/${name}`);
	const attempts: string[] = [];
	await page.route('**/api/upload-sessions', async (route) => {
		const directory = route.request().postDataJSON()?.target?.directory;
		if (!directories.includes(directory)) return route.continue();
		attempts.push(directory);
		if (directory === directories[1] && attempts.filter((attempt) => attempt === directory).length === 1) {
			return route.fulfill({ status: 503, json: { code: 'STORAGE_UNAVAILABLE', error: 'Temporary failure' } });
		}
		return route.continue();
	});
	await page
		.getByTestId('myfiles-dropzone')
		.locator('input[webkitdirectory]')
		.evaluate((input: any, dirs) => {
			const browser = globalThis as any;
			const transfer = new browser.DataTransfer();
			for (const directory of dirs) {
				const file = new browser.File([directory], 'contents.txt', { type: 'text/plain' });
				Object.defineProperty(file, 'webkitRelativePath', { value: `${directory}/contents.txt` });
				transfer.items.add(file);
			}
			input.files = transfer.files;
			input.dispatchEvent(new browser.Event('change', { bubbles: true }));
		}, directories);

	const report = page.getByRole('region', { name: 'Folder upload details' });
	await expect(report.getByRole('status')).toHaveText('2 completed, 1 failed, 1 not started');
	await expect(report.getByText(`/${directories[2]} — Not started`)).toBeVisible();
	await report.getByRole('button', { name: 'Retry unfinished folders' }).click();
	await expect(report.getByRole('status')).toHaveText('4 completed, 0 failed, 0 not started');
	expect(attempts).toEqual([directories[0], directories[1], directories[1], directories[2]]);
});

test('upload activity separates transfer from saving and keeps local history after reload', async ({ page, request }, testInfo) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	await ensureE2EProvider(request, headers);
	await signIn(page, request, clientIp);
	await expect(page.getByText('Loading...')).toHaveCount(0);
	const historyButton = page.getByRole('button', { name: 'Upload history', exact: true });
	const uploadsDialog = page.getByRole('dialog', { name: 'Uploads' });
	await historyButton.click();
	await expect(uploadsDialog.getByText('No upload history.')).toBeVisible();
	await uploadsDialog.getByRole('button', { name: 'Close', exact: true }).click();

	let release!: () => void;
	const saving = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(/\/api\/upload-sessions\/[^/]+\/complete$/, async (route) => {
		await saving;
		await route.continue();
	});
	const name = `progress-${testInfo.project.name}-${Date.now().toString(36)}.txt`;
	try {
		await dropFiles(page, [{ name, content: 'upload progress' }]);
		const activeButton = page.getByRole('button', { name: 'Upload in progress' });
		const runningBadge = page.getByRole('status', { name: 'Upload in progress' });
		await expect(runningBadge).toBeVisible();
		await expect(runningBadge.locator('svg')).toHaveCSS('animation-name', 'spin');
		const [buttonBox, breadcrumbBox] = await Promise.all([
			activeButton.boundingBox(),
			page.getByRole('navigation', { name: 'breadcrumb' }).boundingBox(),
		]);
		expect(buttonBox?.x ?? 0).toBeGreaterThan((breadcrumbBox?.x ?? 0) + (breadcrumbBox?.width ?? 0) - 1);
		await activeButton.click();
		const dialog = page.getByRole('dialog', { name: 'Uploads' });
		const uploadStatus = dialog.getByRole('status').filter({ hasText: 'Finishing…' });
		await expect(uploadStatus).toBeVisible();
		await expect(uploadStatus.locator('svg')).toHaveCSS('animation-name', 'spin');
		await expect(dialog.getByRole('progressbar')).toHaveAttribute('value', '100');
		await expect(dialog.getByText('0 of 1 files saved')).toBeVisible();
		await expect(dialog.getByRole('button', { name: 'Cancel upload' })).toBeDisabled();
		await dialog.getByRole('button', { name: 'Close', exact: true }).click();
		await expect(dialog).toHaveCount(0);
	} finally {
		release();
	}
	await expect(page.getByText('Upload complete.')).toBeVisible();
	await page.reload();
	await historyButton.click();
	const saved = page.getByRole('region', { name: 'Upload history' });
	await expect(saved.getByText(name)).toBeVisible();
	await expect(saved.getByText(/^Completed ·/)).toBeVisible();
	await saved.getByRole('button', { name: 'Clear history' }).click();
	await expect(page.getByRole('dialog', { name: 'Uploads' }).getByRole('status')).toHaveText('No upload history.');
	await page.reload();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
	await historyButton.click();
	await expect(uploadsDialog.getByText('No upload history.')).toBeVisible();
	await uploadsDialog.getByRole('button', { name: 'Close', exact: true }).click();
	await revealEntry(page, name);
});

test('cancelling an upload before saving leaves a local record without publishing the file', async ({ page, request }, testInfo) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const storageId = await ensureE2EProvider(request, headers);
	await signIn(page, request, clientIp);
	await expect(page.getByText('Loading...')).toHaveCount(0);

	let release!: () => void;
	const starting = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route('**/api/upload-sessions', async (route) => {
		await starting;
		await route.continue();
	});
	const name = `cancel-${testInfo.project.name}-${Date.now().toString(36)}.txt`;
	const dialog = page.getByRole('dialog', { name: 'Uploads' });
	try {
		await dropFiles(page, [{ name, content: 'cancel upload' }]);
		await page.getByRole('button', { name: 'Upload in progress' }).click();
		await dialog.getByRole('button', { name: 'Cancel upload' }).click();
		await expect(dialog.getByText('Cancelling…', { exact: true })).toBeVisible();
	} finally {
		release();
	}
	await expect(dialog.getByText(/^Cancelled ·/)).toBeVisible();
	await expect(dialog.getByText(name)).toBeVisible();
	const stat = await request.get('/api/admin/files/stat', { headers, params: { storageId, path: name } });
	expect(stat.ok()).toBe(true);
	expect(await stat.json()).toEqual({ entry: null });
});
