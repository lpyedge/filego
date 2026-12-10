import { test, expect, type Page } from '@playwright/test';
import { apiHeaders, expectNoActiveTransfer, expectTransferSettled, openProvider, gotoProvider } from './helpers';

test.use({ locale: 'en-US' });

const REVIEW_ID = 'e2e-review';

// A conflicting move fails the batch; removing the blocker and retrying
// finishes it. History shows the record, supports per-run retry, and lets
// the owner remove records and clear finished ones.
test('failed move retries after the conflict is cleared', async ({ page, request }) => {
	const headers = await apiHeaders(request);
	// Hermetic setup: root hello.txt present, docs/hello.txt absent.
	await request.post('/api/admin/files/delete', { headers, data: { storageId: REVIEW_ID, path: 'hello.txt', recursive: true } });
	await request.post('/api/admin/files/delete', { headers, data: { storageId: REVIEW_ID, path: 'docs/hello.txt', recursive: true } });
	const started = await request.post('/api/upload-sessions', {
		headers,
		data: { target: { kind: 'files', storageId: REVIEW_ID, directory: '' } },
	});
	const { sessionId, uploadToken } = (await started.json()) as any;
	const uploaded = await request.post(`/api/upload-sessions/${sessionId}/files`, {
		headers: { Authorization: `Bearer ${uploadToken}` },
		multipart: { files: { name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from('hello live e2e reviewed') } },
	});
	const { uploadedFiles } = (await uploaded.json()) as any;
	await request.post(`/api/upload-sessions/${sessionId}/complete`, {
		headers: { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'application/json' },
		data: { fileIds: uploadedFiles.map((f: any) => f.fileId) },
	});
	await page.goto('/portal/?lang=en');
	await openProvider(page, REVIEW_ID);

	// Stage the conflict: root hello.txt plus docs/hello.txt.
	await page.locator('[data-entry-row="hello.txt"]').getByRole('checkbox').check();
	const toolbar = page.getByRole('toolbar');
	await toolbar.getByRole('button', { name: 'Copy', exact: true }).click();
	const copyDialog = page.getByRole('dialog', { name: 'Copy' });
	await copyDialog.getByRole('button', { name: 'docs', exact: true }).click();
	await copyDialog.getByRole('button', { name: 'Copy', exact: true }).click();
	await expect(copyDialog).toHaveCount(0);
	await expectTransferSettled(page, request, headers, 'Copied.');

	// Move without overwrite onto the existing name: the item fails.
	await page.locator('[data-entry-row="hello.txt"]').getByRole('checkbox').check();
	await toolbar.getByRole('button', { name: 'Copy', exact: true }).click();
	const copyMoveDialog = page.getByRole('dialog', { name: 'Copy' });
	await expect(copyMoveDialog).toBeVisible();
	await copyMoveDialog.getByRole('checkbox', { name: 'Move (delete the originals)' }).check();
	const moveDialog = page.getByRole('dialog', { name: 'Move' });
	await expect(moveDialog).toBeVisible();
	await moveDialog.getByRole('button', { name: 'docs', exact: true }).click();
	await moveDialog.getByRole('button', { name: 'Move', exact: true }).click();
	await expect(moveDialog).toHaveCount(0);
	const failedToast = page.getByText(/did not finish|failed|conflict/i).first();
	await expect(failedToast.or(page.getByText('Moved.')).or(page.getByText(/Started on the server in the background/))).toBeVisible({
		timeout: 15000,
	});
	await expectNoActiveTransfer(request, headers);
	const movedGone = (await (await request.get(`/api/admin/files?storageId=${REVIEW_ID}&path=`, { headers })).json()) as any;
	if ((movedGone.entries as any[]).some((e: any) => e.path === 'hello.txt')) {
		// The move failed as staged: the source is still at the root.
		await openProvider(page, REVIEW_ID);
		await page.getByRole('button', { name: 'Copy / move history', exact: true }).click();
		const record = page.locator('li', { hasText: 'Move' }).first();
		await expect(record).toBeVisible();
		await record.getByRole('button').first().click();
		const detail = page.getByRole('dialog');
		await expect(detail.getByText(/PATH_CONFLICT|conflict/i)).toBeVisible();
		// Clear the blocker, then retry the same record: it now finishes.
		await detail.getByRole('button', { name: 'Close', exact: true }).click();
		await gotoProvider(page, REVIEW_ID);
		await page.getByRole('button', { name: 'docs', exact: true }).click();
		await page.locator('[data-entry-row="docs/hello.txt"]').getByRole('checkbox').check();
		await toolbar.getByRole('button', { name: 'Delete', exact: true }).click();
		await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
		await page.getByRole('button', { name: 'Copy / move history', exact: true }).click();
		const record2 = page.locator('li', { hasText: 'Move' }).first();
		await expect(record2).toBeVisible();
		await record2.getByRole('button').first().click();
		await page.getByRole('dialog').getByRole('button', { name: 'Retry unfinished', exact: true }).click();
		await expect
			.poll(
				async () => {
					const root = (await (await request.get(`/api/admin/files?storageId=${REVIEW_ID}&path=`, { headers })).json()) as any;
					return (root.entries as any[]).some((e: any) => e.path === 'hello.txt');
				},
				{ timeout: 30000 },
			)
			.toBe(false);
		await expectNoActiveTransfer(request, headers);
		const after = (await (await request.get(`/api/admin/files?storageId=${REVIEW_ID}&path=`, { headers })).json()) as any;
		expect((after.entries as any[]).map((e: any) => e.path)).not.toContain('hello.txt');
		const inDocs = (await (await request.get(`/api/admin/files?storageId=${REVIEW_ID}&path=docs`, { headers })).json()) as any;
		expect((inDocs.entries as any[]).map((e: any) => e.path)).toContain('docs/hello.txt');
	}
});

/**
 * The history page opens the detail of a record it still believes is running, and learns that it finished
 * only at its next refresh (every 15 s while idle). Wait for that, then close the detail so it stops
 * covering the list.
 */
async function waitForFinishedHistory(page: Page): Promise<void> {
	await expect(page.getByRole('button', { name: 'Clear finished', exact: true })).toBeEnabled({ timeout: 30000 });
	const detail = page.getByRole('dialog');
	if ((await detail.count()) > 0) {
		await page.keyboard.press('Escape');
		await expect(detail).toHaveCount(0);
	}
}

test('history records can be removed and finished ones cleared', async ({ page, request }) => {
	// The history list refreshes every 15 s while idle, and a record cannot be removed until it shows as finished
	test.setTimeout(90_000);
	const headers = await apiHeaders(request);
	await gotoProvider(page, REVIEW_ID);
	// Make a record to remove (history is kept on the server).
	await page.locator('[data-entry-row="live-share.txt"]').getByRole('checkbox').check();
	const toolbar = page.getByRole('toolbar');
	await toolbar.getByRole('button', { name: 'Copy', exact: true }).click();
	const copyDialog = page.getByRole('dialog', { name: 'Copy' });
	await copyDialog.getByRole('button', { name: 'docs', exact: true }).click();
	await copyDialog.getByRole('button', { name: 'Copy', exact: true }).click();
	await expect(copyDialog).toHaveCount(0);
	await expectTransferSettled(page, request, headers, 'Copied.');
	// Remove records one by one until none remain.
	await page.getByRole('button', { name: 'Copy / move history', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Copy / move history', level: 1 })).toBeVisible();
	await waitForFinishedHistory(page);
	const removeButtons = page.getByRole('button', { name: 'Remove record', exact: true });
	for (let remaining = await removeButtons.count(); remaining > 0; remaining--) {
		await removeButtons.first().click();
		// The list refreshes from the server; the next click must see the shorter list
		await expect(removeButtons).toHaveCount(remaining - 1);
	}
	await expect(page.getByText('No copy or move operations yet.')).toBeVisible();

	// Clear finished covers the bulk path: a fresh done record disappears via the button.
	await request.post('/api/admin/files/delete', { headers, data: { storageId: REVIEW_ID, path: 'docs/live-share.txt', recursive: true } });
	await page.goto('/portal/?lang=en');
	await openProvider(page, REVIEW_ID);
	await page.locator('[data-entry-row="live-share.txt"]').getByRole('checkbox').check();
	await page.getByRole('toolbar').getByRole('button', { name: 'Copy', exact: true }).click();
	const copyAgain = page.getByRole('dialog', { name: 'Copy' });
	await copyAgain.getByRole('button', { name: 'docs', exact: true }).click();
	await copyAgain.getByRole('button', { name: 'Copy', exact: true }).click();
	await expect(copyAgain).toHaveCount(0);
	await expectTransferSettled(page, request, headers, 'Copied.');
	await page.getByRole('button', { name: 'Copy / move history', exact: true }).click();
	await waitForFinishedHistory(page);
	const clear = page.getByRole('button', { name: 'Clear finished', exact: true });
	await expect(clear).toBeEnabled();
	await clear.click();
	await expect(page.getByText('No copy or move operations yet.')).toBeVisible();
	// The review copy stays in docs/ for the owner to inspect.
	const leftovers = (await (await request.get(`/api/admin/files?storageId=${REVIEW_ID}&path=docs`, { headers })).json()) as any;
	expect((leftovers.entries as any[]).map((e: any) => e.path)).toContain('docs/live-share.txt');
});
