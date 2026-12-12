import { test, expect } from '@playwright/test';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
	apiHeaders,
	deleteFixture,
	ensureDirectory,
	ensureReviewProvider,
	expectTransferSettled,
	openProvider,
	REVIEW_ID,
	uploadText,
} from './helpers';
import { createViaNewMenu } from '../owner';

test.use({ locale: 'en-US' });

test('files: mkdir, upload, list, preview, edit, download', async ({ page, request }, testInfo) => {
	const headers = await apiHeaders(request);
	await ensureReviewProvider(request, headers);
	// Clean leftovers from previous runs so the run is repeatable.
	for (const p of ['hello.txt', 'live-up-hello.txt', 'docs', 'nest']) {
		await deleteFixture(request, headers, REVIEW_ID, p);
	}
	await page.goto('/portal/?lang=en');
	await openProvider(page, REVIEW_ID);

	// New folder via the New menu.
	await createViaNewMenu(page, 'New folder', 'docs');
	await expect(page.locator('[data-entry-row="docs"]')).toBeVisible();

	// Real file upload through the file chooser (entry takes the file name).
	const uploadDir = testInfo.outputPath('upload');
	mkdirSync(uploadDir, { recursive: true });
	writeFileSync(path.join(uploadDir, 'hello.txt'), 'hello live e2e');
	const [chooser] = await Promise.all([
		page.waitForEvent('filechooser'),
		(async () => {
			await page.getByRole('button', { name: 'New', exact: true }).click();
			await page.getByRole('menuitem', { name: 'Upload files', exact: true }).click();
		})(),
	]);
	await chooser.setFiles(path.join(uploadDir, 'hello.txt'));
	await expect(page.getByText('Upload complete.')).toBeVisible();
	await expect(page.locator('[data-entry-row="hello.txt"]')).toBeVisible();

	// Genuine OS-level folder drop (structure + empty subfolders preserved).
	const dropDir = testInfo.outputPath('drop', 'nest');
	mkdirSync(path.join(dropDir, 'empty'), { recursive: true });
	writeFileSync(path.join(dropDir, 'inner.txt'), 'inside-a-dropped-folder');
	const dropzone = page.getByTestId('myfiles-dropzone');
	const box = await dropzone.boundingBox();
	if (!box) throw new Error('no dropzone box');
	const session = await page.context().newCDPSession(page);
	const at = {
		x: box.x + 10,
		y: box.y + 10,
		data: { items: [], files: [dropDir], dragOperationsMask: 1 },
	};
	await session.send('Input.dispatchDragEvent', { ...at, type: 'dragEnter' });
	await page.waitForTimeout(300);
	await session.send('Input.dispatchDragEvent', { ...at, type: 'drop' });
	await expect(page.getByText('Upload complete.')).toBeVisible();
	await expect(page.locator('[data-entry-row="nest"]')).toBeVisible();

	// Preview, edit, save (via the row's More actions menu).
	await page.getByRole('button', { name: 'hello.txt · More actions', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Preview', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: 'hello.txt' });
	await expect(dialog).toBeVisible();
	await expect(dialog.getByText('hello live e2e')).toBeVisible();
	await dialog.getByRole('button', { name: 'Edit' }).click();
	// The editor is CodeMirror (contenteditable), not a textarea.
	await dialog.getByRole('textbox', { name: 'hello.txt' }).fill('edited live e2e');
	await dialog.getByRole('button', { name: 'Save' }).click();
	await expect(dialog.getByText('edited live e2e')).toBeVisible();

	// Download the edited bytes via the row's download link.
	await dialog.getByRole('button', { name: 'Close', exact: true }).click();
	await expect(dialog).toBeHidden();
	const [download] = await Promise.all([
		page.waitForEvent('download'),
		page.getByRole('link', { name: 'Download · hello.txt', exact: true }).click(),
	]);
	expect(download.suggestedFilename()).toBe('hello.txt');
	const saved = await download.path();
	expect(saved).toBeTruthy();
	expect(readFileSync(saved as string, 'utf8')).toBe('edited live e2e');
});

test('files: owner folder download bundles a zip', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await ensureReviewProvider(request, headers);
	await ensureDirectory(request, headers, REVIEW_ID, 'download-nest');
	await deleteFixture(request, headers, REVIEW_ID, 'download-nest/inner.txt');
	await uploadText(request, headers, REVIEW_ID, 'download-nest', 'inner.txt', 'inside a downloaded folder');
	await page.goto('/portal/?lang=en');
	await openProvider(page, REVIEW_ID);
	// The directory row's download button authorizes and streams a zip archive.
	const [zip] = await Promise.all([
		page.waitForEvent('download'),
		page.getByRole('button', { name: 'Download · download-nest', exact: true }).click(),
	]);
	expect(zip.suggestedFilename()).toMatch(/\.zip$/);
	const zipPath = await zip.path();
	expect(zipPath).toBeTruthy();
	const zipBytes = readFileSync(zipPath as string);
	expect(zipBytes[0]).toBe(0x50);
	expect(zipBytes[1]).toBe(0x4b);
	expect(zipBytes.length).toBeGreaterThan(100);
});

test('files: copy into docs, delete original, move back to root', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	await ensureReviewProvider(request, headers);
	await ensureDirectory(request, headers, REVIEW_ID, 'docs');
	await deleteFixture(request, headers, REVIEW_ID, 'copy-move.txt');
	await deleteFixture(request, headers, REVIEW_ID, 'docs/copy-move.txt');
	await uploadText(request, headers, REVIEW_ID, '', 'copy-move.txt', 'live copy and move fixture');
	await page.goto('/portal/?lang=en');
	await openProvider(page, REVIEW_ID);

	await page.locator('[data-entry-row="copy-move.txt"]').getByRole('checkbox').check();
	const toolbar = page.getByRole('toolbar');
	await expect(toolbar.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();

	// Copy into docs/ (destination picker navigates by folder buttons).
	await toolbar.getByRole('button', { name: 'Copy', exact: true }).click();
	const copyDialog = page.getByRole('dialog', { name: 'Copy' });
	await expect(copyDialog).toBeVisible();
	await copyDialog.getByRole('button', { name: 'docs', exact: true }).click();
	await expect(copyDialog.getByText('Destination folder: e2e-review/docs')).toBeVisible();
	await copyDialog.getByRole('button', { name: 'Copy', exact: true }).click();
	await expect(copyDialog).toHaveCount(0);
	await expectTransferSettled(page, request, headers, 'Copied.');
	const copied = (await (await request.get(`/api/admin/files?storageId=${REVIEW_ID}&path=docs`, { headers })).json()) as any;
	expect((copied.entries as any[]).map((e: any) => e.path)).toContain('docs/copy-move.txt');

	// Delete the root original through the toolbar confirm dialog.
	await page.locator('[data-entry-row="copy-move.txt"]').getByRole('checkbox').check();
	await toolbar.getByRole('button', { name: 'Delete', exact: true }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
	const rootAfterDelete = (await (await request.get(`/api/admin/files?storageId=${REVIEW_ID}&path=`, { headers })).json()) as any;
	expect((rootAfterDelete.entries as any[]).map((e: any) => e.path)).not.toContain('copy-move.txt');

	// Move the docs copy back to the root via Up one level (move box ticked in the Copy dialog).
	await page.getByRole('button', { name: 'docs', exact: true }).click();
	await page.locator('[data-entry-row="docs/copy-move.txt"]').getByRole('checkbox').check();
	await toolbar.getByRole('button', { name: 'Copy', exact: true }).click();
	const copyMoveDialog = page.getByRole('dialog', { name: 'Copy' });
	await expect(copyMoveDialog).toBeVisible();
	await copyMoveDialog.getByRole('checkbox', { name: 'Move (delete the originals)' }).check();
	const moveDialog = page.getByRole('dialog', { name: 'Move' });
	await expect(moveDialog).toBeVisible();
	await moveDialog.getByRole('button', { name: 'e2e-review', exact: true }).click();
	await expect(moveDialog.getByText('Destination folder: e2e-review')).toBeVisible();
	await moveDialog.getByRole('button', { name: 'Move', exact: true }).click();
	await expect(moveDialog).toHaveCount(0);
	await expectTransferSettled(page, request, headers, 'Moved.');
	const rootAfterMove = (await (await request.get(`/api/admin/files?storageId=${REVIEW_ID}&path=`, { headers })).json()) as any;
	expect((rootAfterMove.entries as any[]).map((e: any) => e.path)).toContain('copy-move.txt');
});
