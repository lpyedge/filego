import { test, expect, APIRequestContext, Page } from '@playwright/test';
import {
	OWNER_PASSWORD,
	ensureE2EProvider,
	randomClientIp,
	useClientAddress,
	ownerHeaders,
	ensureFilesView,
	revealEntry,
	openShareWindow,
	addText,
} from './owner';

test.use({ locale: 'en-US' });

async function signIn(page: Page, request: APIRequestContext, clientIp: string, headers: Record<string, string>) {
	const storageId = await ensureE2EProvider(request, headers);
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
	return storageId;
}

async function putFile(
	request: APIRequestContext,
	clientIp: string,
	headers: Record<string, string>,
	storageId: string,
	directory: string,
	name: string,
	content: string,
) {
	const session = await (
		await request.post('/api/upload-sessions', { headers, data: { target: { kind: 'files', storageId, directory } } })
	).json();
	const upload = await request.post(`/api/upload-sessions/${session.sessionId}/files`, {
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
		multipart: { files: { name, mimeType: 'text/plain', buffer: Buffer.from(content) } },
	});
	expect(upload.status()).toBe(200);
	const fileId = ((await upload.json()) as any).uploadedFiles[0].fileId;
	const complete = await request.post(`/api/upload-sessions/${session.sessionId}/complete`, {
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
		data: { fileIds: [fileId] },
	});
	expect(complete.status()).toBe(200);
}

// Page on until the share row is listed; other suites share this server and its pages
async function findShareRow(page: Page, code: string) {
	const section = page.getByRole('region', { name: 'Share records' });
	const row = page.getByTestId('share-row').filter({ hasText: code });
	const loading = section.getByText('Loading...');
	for (let guard = 0; guard < 50; guard++) {
		await expect(loading).toHaveCount(0);
		if (await row.isVisible()) break;
		const more = section.getByRole('button', { name: 'Load more' });
		if (!(await more.isVisible())) break;
		await Promise.all([page.waitForResponse((response) => response.url().includes('/api/admin/shares?')), more.click()]);
	}
	await expect(row).toBeVisible();
	return row;
}

async function orderedNames(page: Page, tag: string) {
	const rows = page.locator('[data-entry-row]');
	const names: string[] = [];
	for (let i = 0; i < (await rows.count()); i++) {
		const name = await rows.nth(i).getAttribute('data-entry-row');
		// Rows inside a folder are keyed by full path; compare by file name.
		const base = name?.split('/').pop();
		if (base && base.includes(tag)) names.push(base);
	}
	return names;
}

test('sort orders the listing by size, ascending and descending', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const tag = `sort-${Date.now().toString(36)}`;
	const storageId = await signIn(page, request, clientIp, headers);
	// An isolated folder per run: no paging through other runs' leftovers.
	await putFile(request, clientIp, headers, storageId, tag, `m-${tag}.txt`, 'x'.repeat(50));
	await putFile(request, clientIp, headers, storageId, tag, `z-${tag}.txt`, 'xxxxx');
	await page.reload();
	await ensureFilesView(page);
	await revealEntry(page, tag);
	await page.locator(`[data-entry-row="${tag}"]`).evaluate((e: any) => e.scrollIntoView({ block: 'center' }));
	await page.locator(`[data-entry-row="${tag}"]`).click();
	// Wait for the fresh listing before reading row order.
	await expect(page.locator(`[data-entry-row$="m-${tag}.txt"]`).first()).toBeVisible();

	// Default is name ascending: m before z
	expect(await orderedNames(page, tag)).toEqual([`m-${tag}.txt`, `z-${tag}.txt`]);

	// Size ascending flips them; the summary line stays on screen throughout
	await page.getByRole('button', { name: 'Sort: Name', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Size', exact: true }).click();
	expect(await orderedNames(page, tag)).toEqual([`z-${tag}.txt`, `m-${tag}.txt`]);
	await expect(page.getByText(/items · \d+ files ·/)).toBeVisible();

	await page.getByRole('button', { name: 'Ascending', exact: true }).click();
	expect(await orderedNames(page, tag)).toEqual([`m-${tag}.txt`, `z-${tag}.txt`]);
});

test('header My Files returns to the locations root', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const tag = Date.now().toString(36);
	const storageId = await signIn(page, request, clientIp, headers);
	await request.post('/api/admin/files/mkdir', { headers, data: { storageId, path: `home-${tag}` } });
	await page.reload();
	await ensureFilesView(page);
	await revealEntry(page, `home-${tag}`);
	await page.locator(`[data-entry-row="home-${tag}"]`).evaluate((e: any) => e.scrollIntoView({ block: 'center' }));
	await page.locator(`[data-entry-row="home-${tag}"]`).click();
	await expect(page).toHaveURL(/\/portal\/files\/.+/);
	// The header button is a home button: back to the locations root, not stuck in the folder.
	await page.getByRole('navigation', { name: 'FileGo' }).getByRole('button', { name: 'My Files', exact: true }).click();
	await expect(page.getByText(/Select a provider to browse its files/)).toBeVisible();
	await expect(page).toHaveURL(/\/portal\/files\/?(\?.*)?$/);
});

test('rename via the row menu renames in place', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const tag = Date.now().toString(36);
	const storageId = await signIn(page, request, clientIp, headers);
	const rndir = `rn-${tag}`;
	await putFile(request, clientIp, headers, storageId, rndir, `rename-${tag}.txt`, 'rename me');
	await page.reload();
	await ensureFilesView(page);
	await revealEntry(page, rndir);
	await page.locator(`[data-entry-row="${rndir}"]`).evaluate((e: any) => e.scrollIntoView({ block: 'center' }));
	await page.locator(`[data-entry-row="${rndir}"]`).click();

	await page
		.locator(`[data-entry-row="${rndir}/rename-${tag}.txt"]`)
		.getByRole('button', { name: `rename-${tag}.txt · More actions` })
		.click();
	await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: 'Rename' });
	await dialog.getByRole('textbox').fill(`renamed-${tag}.txt`);
	await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
	await expect(page.getByText('Renamed.')).toBeVisible();
	await expect(page.locator(`[data-entry-row="${rndir}/renamed-${tag}.txt"]`)).toBeVisible();
	await expect(page.locator(`[data-entry-row="${rndir}/rename-${tag}.txt"]`)).toHaveCount(0);
});

test('share title travels from the composer to records, rename and the retrieve page', async ({ page, request, context }) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined);
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const tag = Date.now().toString(36);
	const title = `e2e album ${tag}`;
	await signIn(page, request, clientIp, headers);

	await openShareWindow(page);
	await page.getByLabel('Share note (optional)').fill(title);
	await addText(page);
	await page.locator('textarea').first().fill('title test body');
	await page.getByRole('button', { name: 'Upload & Generate Code' }).click();
	await expect(page.locator('textarea[readonly]').first()).toHaveValue(/\/retrieve\/#[A-HJ-NP-Z0-9]{8}$/);
	const code = ((await page.locator('textarea[readonly]').first().inputValue()).trim().split('#')[1] as string) ?? '';

	await page.getByRole('button', { name: 'Share records' }).click();
	const row = await findShareRow(page, code);
	await expect(row).toContainText(title);

	// Rename the label in place; the code and the expiry survive it
	const renamed = `renamed album ${tag}`;
	await row.getByRole('button', { name: 'More actions' }).click();
	await page.getByRole('menuitem', { name: 'Rename' }).click();
	const dialog = page.getByRole('dialog', { name: 'Rename' });
	await dialog.getByRole('textbox').fill(renamed);
	await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
	await expect(row).toContainText(renamed);

	// The recipient sees the new title on the retrieve page
	await page.goto(`/retrieve/?lang=en#${code}`);
	await expect(page.getByText(renamed, { exact: true })).toBeVisible();
});

test('retrieve text expands to full length and copies', async ({ page, request, context }) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined);
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const body = `expand me ${'lorem ipsum dolor sit amet '.repeat(30)}`;
	const chest = await (await request.post('/api/upload-sessions', { headers, data: {} })).json();
	const uploadHeaders = { Authorization: `Bearer ${chest.uploadToken}`, 'CF-Connecting-IP': clientIp };
	const uploaded = await (
		await request.post(`/api/upload-sessions/${chest.sessionId}/files`, {
			headers: uploadHeaders,
			multipart: { textItems: JSON.stringify({ content: body }) },
		})
	).json();
	const fileIds = uploaded.uploadedFiles.map((f: { fileId: string }) => f.fileId);
	const completed = await (
		await request.post(`/api/upload-sessions/${chest.sessionId}/complete`, { headers: uploadHeaders, data: { fileIds, validityDays: 7 } })
	).json();
	const code = completed.retrievalCode as string;

	await page.goto(`/retrieve/?lang=en#${code}`);
	// A single note auto-loads its preview; it only waits for a tap when it is past the auto-load budget
	const showText = page.getByRole('button', { name: 'Show text' });
	await expect(page.getByText(body.slice(0, 60), { exact: false }).or(showText)).toBeVisible();
	if (await showText.isVisible()) await showText.click();
	await expect(page.getByText(body.slice(0, 60), { exact: false })).toBeVisible();
	await page.getByRole('button', { name: 'Show full text' }).click();
	await expect(page.getByText(body.slice(-60), { exact: false })).toBeVisible();
	await page.getByRole('button', { name: 'Show less' }).click();
	await page.getByRole('button', { name: 'Copy text' }).click();
	await expect(page.getByRole('button', { name: 'Copied.' })).toBeVisible();
});

test('shares search filters by code and title', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const tag = Date.now().toString(36);
	await signIn(page, request, clientIp, headers);

	await openShareWindow(page);
	await page.getByLabel('Share note (optional)').fill(`searchable ${tag}`);
	await addText(page);
	await page.locator('textarea').first().fill('search body');
	await page.getByRole('button', { name: 'Upload & Generate Code' }).click();
	await expect(page.locator('textarea[readonly]').first()).toHaveValue(/\/retrieve\/#[A-HJ-NP-Z0-9]{8}$/);
	const code = ((await page.locator('textarea[readonly]').first().inputValue()).trim().split('#')[1] as string) ?? '';

	await page.getByRole('button', { name: 'Share records' }).click();
	await findShareRow(page, code);
	await page.getByPlaceholder('Search shares').fill(`searchable ${tag}`);
	await expect(page.getByTestId('share-row').filter({ hasText: code })).toBeVisible();
	await page.getByPlaceholder('Search shares').fill('no-such-share-anywhere');
	await expect(page.getByTestId('share-row')).toHaveCount(0);
});

// Pages the preview to the end: the Load more control vanishes once everything is on screen.
async function loadFully(page: Page) {
	for (let i = 0; i < 30; i++) {
		const more = page.getByRole('button', { name: 'Load more', exact: true });
		if ((await more.count()) === 0) return;
		await more.first().click();
		await expect(more.first()).toHaveCount(0, { timeout: 30000 });
	}
	throw new Error('preview did not finish loading');
}

test('large text previews in chunks and saves back to the server', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const tag = Date.now().toString(36);
	const storageId = await signIn(page, request, clientIp, headers);
	const dir = `big-${tag}`;
	await putFile(request, clientIp, headers, storageId, dir, `big-${tag}.txt`, `base ${'x'.repeat(400 * 1024)}`);
	await page.reload();
	await ensureFilesView(page);
	await revealEntry(page, dir);
	await page.locator(`[data-entry-row="${dir}"]`).evaluate((e: any) => e.scrollIntoView({ block: 'center' }));
	await page.locator(`[data-entry-row="${dir}"]`).click();
	await expect(page.locator(`[data-entry-row="${dir}/big-${tag}.txt"]`).first()).toBeVisible();

	await page
		.locator(`[data-entry-row="${dir}/big-${tag}.txt"]`)
		.getByRole('button', { name: `big-${tag}.txt · More actions` })
		.click();
	await page.getByRole('menuitem', { name: 'Preview', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: `big-${tag}.txt` });
	await expect(dialog).toBeVisible();
	// First paint is only the prefix; the rest arrives on request.
	await expect(dialog.getByText(/Loaded .* of/)).toBeVisible();
	await loadFully(page);
	await expect(dialog.getByRole('button', { name: 'Edit', exact: true })).toBeEnabled();

	// Editing is unlocked only on the complete document, so saving cannot drop a tail.
	await dialog.getByRole('button', { name: 'Edit', exact: true }).click();
	await dialog.getByRole('textbox', { name: `big-${tag}.txt` }).press('End');
	await page.keyboard.type('EDITED-TAIL', { delay: 0 });
	await dialog.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
	await expect(page.getByText('Saved.')).toBeVisible();
	const saved = await request.get(`/api/admin/files/content?storageId=${storageId}&path=${encodeURIComponent(`${dir}/big-${tag}.txt`)}`, {
		headers,
	});
	expect(await saved.text()).toContain('EDITED-TAIL');
});

test('over-limit text is download-only up front', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const tag = Date.now().toString(36);
	const storageId = await signIn(page, request, clientIp, headers);
	const dir = `huge-${tag}`;
	await putFile(request, clientIp, headers, storageId, dir, `huge-${tag}.txt`, `base ${'y'.repeat(6 * 1024 * 1024)}`);
	await page.reload();
	await ensureFilesView(page);
	await revealEntry(page, dir);
	await page.locator(`[data-entry-row="${dir}"]`).evaluate((e: any) => e.scrollIntoView({ block: 'center' }));
	await page.locator(`[data-entry-row="${dir}"]`).click();
	await expect(page.locator(`[data-entry-row="${dir}/huge-${tag}.txt"]`).first()).toBeVisible();

	await page
		.locator(`[data-entry-row="${dir}/huge-${tag}.txt"]`)
		.getByRole('button', { name: `huge-${tag}.txt · More actions` })
		.click();
	await page.getByRole('menuitem', { name: 'Preview', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: `huge-${tag}.txt` });
	await expect(dialog).toBeVisible();
	// Blocked up front: no editor, no Load more, just the notice and a download.
	await expect(dialog.getByText(/online limit|線上|オンライン/)).toBeVisible();
	await expect(dialog.getByRole('button', { name: 'Load more', exact: true })).toHaveCount(0);
	await expect(dialog.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
	const [download] = await Promise.all([
		page.waitForEvent('download'),
		dialog.getByRole('button', { name: 'Download', exact: true }).click(),
	]);
	expect(download.suggestedFilename()).toBe(`huge-${tag}.txt`);
});

test('selected files download as one ZIP', async ({ page, request }) => {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const tag = Date.now().toString(36);
	const storageId = await signIn(page, request, clientIp, headers);
	// An isolated folder per run: no paging through other runs' leftovers.
	const dir = `dl-${tag}`;
	await putFile(request, clientIp, headers, storageId, dir, `zip-a-${tag}.txt`, 'first');
	await putFile(request, clientIp, headers, storageId, dir, `zip-b-${tag}.txt`, 'second');
	await page.reload();
	await ensureFilesView(page);
	await revealEntry(page, dir);
	await page.locator(`[data-entry-row="${dir}"]`).evaluate((e: any) => e.scrollIntoView({ block: 'center' }));
	await page.locator(`[data-entry-row="${dir}"]`).click();
	const toolbar = page.getByRole('toolbar');
	// Inside a folder rows are keyed by their full path, not just the name.
	await page.locator(`[data-entry-row="${dir}/zip-a-${tag}.txt"]`).getByRole('checkbox').check();
	await page.locator(`[data-entry-row="${dir}/zip-b-${tag}.txt"]`).getByRole('checkbox').check();

	const [download] = await Promise.all([
		page.waitForEvent('download'),
		toolbar.getByRole('button', { name: 'Download', exact: true }).click(),
	]);
	expect(download.suggestedFilename()).toMatch(/\.zip$/);
});
