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

async function seedTree(request: APIRequestContext, clientIp: string, headers: Record<string, string>, storageId: string, tag: string) {
	const dir = `mv-${tag}`;
	for (const d of [dir, `${dir}/sub`, 'plain']) {
		const mkdir = await request.post('/api/admin/files/mkdir', { headers, data: { storageId, path: d } });
		expect([200, 409]).toContain(mkdir.status());
	}
	const putFile = async (directory: string, name: string, content: string) => {
		// Desktop and mobile projects share one server: clear a fixed seed name left by the other run first.
		const target = directory === '' ? name : `${directory}/${name}`;
		await request.post('/api/admin/files/delete', { headers, data: { storageId, path: target } });
		const session = await (
			await request.post('/api/upload-sessions', { headers, data: { target: { kind: 'files', storageId, directory } } })
		).json();
		const upload = await request.post(`/api/upload-sessions/${session.sessionId}/files`, {
			headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
			multipart: { files: { name, mimeType: 'text/plain', buffer: Buffer.from(content) } },
		});
		expect(upload.status()).toBe(200);
		const fileId = ((await upload.json()) as any).uploadedFiles[0].fileId;
		await request.post(`/api/upload-sessions/${session.sessionId}/complete`, {
			headers: { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp },
			data: { fileIds: [fileId] },
		});
	};
	await putFile(dir, 'a.txt', 'aaa');
	await putFile(`${dir}/sub`, 'b.txt', 'bbb');
	await putFile('', 'c.txt', 'ccc');
	return dir;
}

test('selection toolbar always offers share/copy/download/delete and shares into the composer', async ({ page, request }, testInfo) => {
	test.setTimeout(90_000);
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const tag = Date.now().toString(36);
	const storageId = await signIn(page, request, clientIp, headers);
	const dir = await seedTree(request, clientIp, headers, storageId, tag);
	// The default mount is labelled per runtime (Local on Node, R2 on Workers).
	const defaultName = (((await (await request.get('/api/admin/storages', { headers })).json()) as any).storages as any[]).find(
		(storage: any) => storage.id === storageId,
	)?.name as string;
	await page.reload();
	await ensureFilesView(page);
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();

	// Select-all sits above the list
	const list = page.getByRole('list', { name: 'My Files' });
	const selectAllBox = page.getByRole('checkbox', { name: 'Select all' });
	await expect(selectAllBox).toBeVisible();
	const selectAllY = (await selectAllBox.boundingBox())?.y ?? 0;
	const listY = (await list.boundingBox())?.y ?? 0;
	expect(selectAllY).toBeLessThan(listY);

	// Mixed selection (dir + file): the four multi-capable actions, and no single-only ones
	await revealEntry(page, dir);
	await revealEntry(page, 'c.txt');
	await page.locator(`[data-entry-row="${dir}"]`).getByRole('checkbox').check();
	await page.locator('[data-entry-row="c.txt"]').getByRole('checkbox').check();
	const toolbar = page.getByRole('toolbar');
	await expect(toolbar.getByRole('button', { name: 'Share', exact: true })).toBeVisible();
	await expect(toolbar.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
	await expect(toolbar.getByRole('button', { name: 'Download', exact: true })).toBeVisible();
	await expect(toolbar.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
	await expect(toolbar.getByRole('button', { name: 'Move', exact: true })).toHaveCount(0);
	await expect(toolbar.getByRole('button', { name: 'Preview', exact: true })).toHaveCount(0);

	// Share hands the selection to the composer instead of minting a code
	await toolbar.getByRole('button', { name: 'Share', exact: true }).click();
	await openShareWindow(page);
	// A side panel on desktop, a region of its own on a phone
	const composer = page.getByRole('complementary', { name: 'New share' }).or(page.getByRole('region', { name: 'New share' }));
	await expect(composer.getByText(`Shared items (2)`)).toBeVisible();
	await expect(composer.getByText(dir, { exact: true })).toBeVisible();
	await expect(composer.getByText('a.txt', { exact: true })).toHaveCount(0);
	await expect(composer.getByText('c.txt', { exact: true }).first()).toBeVisible();
	await expect(page.getByText('Retrieval code')).toHaveCount(0);

	// On a phone the open share window covers the list
	const collapse = page.getByRole('button', { name: 'Collapse share window' });
	if (await collapse.isVisible()) await collapse.click();

	// Single directory menu carries open/download/share/copy/rename/delete (move lives in the copy dialog)
	await page.locator(`[data-entry-row="${dir}"]`).getByRole('checkbox').uncheck();
	await page.locator('[data-entry-row="c.txt"]').getByRole('checkbox').uncheck();
	await page
		.locator(`[data-entry-row="${dir}"]`)
		.getByRole('button', { name: `${dir} · More actions` })
		.click();
	const menu = page.getByRole('menu');
	await expect(menu).toBeVisible();
	await menu.screenshot({ path: testInfo.outputPath('dirmenu.png') });
	for (const name of ['Open', 'Download', 'Share', 'Copy', 'Rename', 'Delete']) {
		await expect(menu.getByRole('menuitem', { name })).toBeVisible();
	}
	await expect(menu.getByRole('menuitem', { name: 'Move' })).toHaveCount(0);
	await page.keyboard.press('Escape');
	await expect(page.getByRole('menu')).toHaveCount(0);

	// Multi move into a fresh folder (dir expands into its files): the Copy entry opens
	// the combined dialog, and ticking its move box turns the run into a move
	await page.locator(`[data-entry-row="${dir}"]`).getByRole('checkbox').check();
	await page.locator('[data-entry-row="c.txt"]').getByRole('checkbox').check();
	await toolbar.getByRole('button', { name: 'Copy', exact: true }).click();
	const copyMoveSrcDialog = page.getByRole('dialog', { name: 'Copy 2 items' });
	await expect(copyMoveSrcDialog).toBeVisible();
	await copyMoveSrcDialog.getByRole('checkbox', { name: 'Move (delete the originals)' }).check();
	const moveDialog = page.getByRole('dialog', { name: 'Move 2 items' });
	await expect(moveDialog).toBeVisible();
	await moveDialog.getByPlaceholder('New folder name').fill(`moved-${tag}`);
	await moveDialog.getByRole('button', { name: 'Create', exact: true }).click();
	await expect(moveDialog.getByText(`moved-${tag}`, { exact: true }).first()).toBeVisible();
	await moveDialog.getByRole('button', { name: 'Move', exact: true }).click();
	await expect(page.getByText('Moved.')).toBeVisible();
	const moved = (await (
		await request.get(`/api/admin/files?storageId=${storageId}&path=${encodeURIComponent(`moved-${tag}`)}`, { headers })
	).json()) as any;
	const movedPaths = (moved.entries as any[]).map((e) => e.path).sort();
	expect(movedPaths).toContain(`moved-${tag}/c.txt`);
	expect(movedPaths).toContain(`moved-${tag}/${dir}`);
	const movedSub = (await (
		await request.get(`/api/admin/files?storageId=${storageId}&path=${encodeURIComponent(`moved-${tag}/${dir}`)}`, { headers })
	).json()) as any;
	const movedSubPaths = (movedSub.entries as any[]).map((e) => e.path).sort();
	expect(movedSubPaths).toContain(`moved-${tag}/${dir}/a.txt`);
	expect(movedSubPaths).toContain(`moved-${tag}/${dir}/sub`);
	const movedDeep = (await (
		await request.get(`/api/admin/files?storageId=${storageId}&path=${encodeURIComponent(`moved-${tag}/${dir}/sub`)}`, { headers })
	).json()) as any;
	expect((movedDeep.entries as any[]).map((e: any) => e.path)).toContain(`moved-${tag}/${dir}/sub/b.txt`);
	const gone = (await (await request.get(`/api/admin/files?storageId=${storageId}&path=`, { headers })).json()) as any;
	expect((gone.entries as any[]).map((e: any) => e.path)).not.toContain(dir);

	// Multi copy keeps the originals (dir with contents plus an empty dir)
	await page.reload();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
	await revealEntry(page, `moved-${tag}`);
	await revealEntry(page, 'plain');
	await page.locator(`[data-entry-row="moved-${tag}"]`).getByRole('checkbox').check();
	await page.locator('[data-entry-row="plain"]').getByRole('checkbox').check();
	await page.getByRole('toolbar').getByRole('button', { name: 'Copy', exact: true }).click();
	const copyDialog = page.getByRole('dialog', { name: 'Copy 2 items' });
	await expect(copyDialog).toBeVisible();
	await copyDialog.getByPlaceholder('New folder name').fill(`copied-${tag}`);
	await copyDialog.getByRole('button', { name: 'Create', exact: true }).click();
	await copyDialog.screenshot({ path: testInfo.outputPath('copydlg.png') });
	await copyDialog.getByRole('button', { name: 'Copy', exact: true }).click();
	await expect(page.getByText('Copied.')).toBeVisible();
	const copied = (await (
		await request.get(`/api/admin/files?storageId=${storageId}&path=${encodeURIComponent(`copied-${tag}`)}`, { headers })
	).json()) as any;
	const copiedPaths = (copied.entries as any[]).map((e) => e.path).sort();
	expect(copiedPaths).toContain(`copied-${tag}/moved-${tag}`);
	expect(copiedPaths).toContain(`copied-${tag}/plain`);
	const copiedSub = (await (
		await request.get(`/api/admin/files?storageId=${storageId}&path=${encodeURIComponent(`copied-${tag}/moved-${tag}`)}`, { headers })
	).json()) as any;
	const copiedSubPaths = (copiedSub.entries as any[]).map((e) => e.path).sort();
	expect(copiedSubPaths).toContain(`copied-${tag}/moved-${tag}/c.txt`);
	expect(copiedSubPaths).toContain(`copied-${tag}/moved-${tag}/${dir}`);
	const copiedDeep = (await (
		await request.get(`/api/admin/files?storageId=${storageId}&path=${encodeURIComponent(`copied-${tag}/moved-${tag}/${dir}/sub`)}`, {
			headers,
		})
	).json()) as any;
	expect((copiedDeep.entries as any[]).map((e: any) => e.path)).toContain(`copied-${tag}/moved-${tag}/${dir}/sub/b.txt`);
	const stayed = (await (
		await request.get(`/api/admin/files?storageId=${storageId}&path=${encodeURIComponent(`moved-${tag}`)}`, { headers })
	).json()) as any;
	expect((stayed.entries as any[]).map((e: any) => e.path)).toContain(`moved-${tag}/c.txt`);

	// Single-file copy defaults to an auto-renamed copy on conflict ...
	await revealEntry(page, `moved-${tag}`);
	await page
		.locator(`[data-entry-row="moved-${tag}"]`)
		.getByRole('button', { name: `Expand folder moved-${tag}` })
		.click();
	await page.locator(`[data-entry-row="moved-${tag}/c.txt"]`).getByRole('checkbox').check();
	await page.getByRole('toolbar').getByRole('button', { name: 'Copy', exact: true }).click();
	const singleDialog = page.getByRole('dialog', { name: 'Copy' });
	for (
		let guard = 0;
		guard < 50 && !(await singleDialog.getByRole('button', { name: `Expand folder moved-${tag}` }).isVisible());
		guard++
	) {
		const more = singleDialog.getByRole('button', { name: 'Load more', exact: true });
		if (!(await more.isVisible())) break;
		await Promise.all([page.waitForResponse((response) => response.url().includes('/api/admin/files?')), more.click()]);
		await expect.poll(async () => !(await more.isVisible()) || (await more.isEnabled())).toBe(true);
	}
	await singleDialog.getByRole('button', { name: `Expand folder moved-${tag}` }).click();
	await singleDialog.getByText(`moved-${tag}`, { exact: true }).first().waitFor();
	await singleDialog
		.locator('ul')
		.first()
		.getByRole('button', { name: `moved-${tag}`, exact: true })
		.click();
	await expect(singleDialog.getByText(`Destination folder: ${defaultName}/moved-${tag}`)).toBeVisible();
	await singleDialog.getByRole('button', { name: 'Copy', exact: true }).click();
	// The dialog only closes when the copy actually finished: no stale-toast false pass.
	await expect(singleDialog).toHaveCount(0);
	// The dialog closes on submit while the copy finishes in the background: wait for the effect.
	const renamedPath = `moved-${tag}/c_1.txt`;
	await expect
		.poll(
			async () => {
				const response = await request.get(`/api/admin/files?storageId=${storageId}&path=${encodeURIComponent(`moved-${tag}`)}`, {
					headers,
				});
				const body = (await response.json()) as any;
				if (!Array.isArray(body.entries)) return `BAD:${response.status()}:${JSON.stringify(body).slice(0, 200)}`;
				return body.entries.map((e: any) => e.path);
			},
			{ timeout: 15000 },
		)
		.toContain(renamedPath);
	await expect(page.getByText('Copied.')).toBeVisible();

	// ... while a checked overwrite box replaces instead
	// The tree refresh after the copy can collapse the folder: expand again if needed.
	await revealEntry(page, `moved-${tag}`);
	const reExpand = page.locator(`[data-entry-row="moved-${tag}"]`).getByRole('button', { name: `Expand folder moved-${tag}` });
	if (await reExpand.count()) await reExpand.click();
	await page.locator(`[data-entry-row="moved-${tag}/c.txt"]`).getByRole('checkbox').check();
	await page.getByRole('toolbar').getByRole('button', { name: 'Copy', exact: true }).click();
	const overDialog = page.getByRole('dialog', { name: 'Copy' });
	for (let guard = 0; guard < 50 && !(await overDialog.getByRole('button', { name: `Expand folder moved-${tag}` }).isVisible()); guard++) {
		const more = overDialog.getByRole('button', { name: 'Load more', exact: true });
		if (!(await more.isVisible())) break;
		await Promise.all([page.waitForResponse((response) => response.url().includes('/api/admin/files?')), more.click()]);
		await expect.poll(async () => !(await more.isVisible()) || (await more.isEnabled())).toBe(true);
	}
	await overDialog.getByRole('button', { name: `Expand folder moved-${tag}` }).click();
	await overDialog
		.locator('ul')
		.first()
		.getByRole('button', { name: `moved-${tag}`, exact: true })
		.click();
	await overDialog.getByRole('checkbox', { name: /overwrite/i }).check();
	await overDialog.getByRole('button', { name: 'Copy', exact: true }).click();
	await expect(overDialog).toHaveCount(0);
	await expect(page.getByText('Copied.')).toBeVisible();
	const overwritten = (await (
		await request.get(`/api/admin/files?storageId=${storageId}&path=${encodeURIComponent(`moved-${tag}`)}`, { headers })
	).json()) as any;
	const overPaths = (overwritten.entries as any[]).map((e: any) => e.path);
	expect(overPaths).toContain(`moved-${tag}/c.txt`);
	expect(overPaths).not.toContain(`moved-${tag}/c_2.txt`);
});
