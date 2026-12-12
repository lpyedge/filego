import { test, expect, type Page } from '@playwright/test';
import {
	apiHeaders,
	deleteFixture,
	ensureDirectory,
	ensureReviewProvider,
	expectNoActiveTransfer,
	expectTransferSettled,
	openProvider,
	gotoProvider,
	uploadText,
} from './helpers';

test.use({ locale: 'en-US' });

const REVIEW_ID = 'e2e-review';

// A conflicting move fails the batch; removing the blocker and retrying
// finishes it. History shows the record, supports per-run retry, and lets
// the owner remove records and clear finished ones.
test('failed move retries after the conflict is cleared', async ({ page, request }) => {
	test.setTimeout(60_000);
	const headers = await apiHeaders(request);
	await ensureReviewProvider(request, headers);
	await ensureDirectory(request, headers, REVIEW_ID, 'docs');
	await deleteFixture(request, headers, REVIEW_ID, 'hello.txt');
	await deleteFixture(request, headers, REVIEW_ID, 'docs/hello.txt');
	await uploadText(request, headers, REVIEW_ID, '', 'hello.txt', 'hello live e2e reviewed');
	await ensureDirectory(request, headers, REVIEW_ID, 'docs/hello.txt');
	await page.goto('/portal/?lang=en');
	await openProvider(page, REVIEW_ID);

	const toolbar = page.getByRole('toolbar');
	// Ordinary conflicts auto-rename. Overwrite targets the exact path but must refuse to replace a directory.
	await page.locator('[data-entry-row="hello.txt"]').getByRole('checkbox').check();
	await toolbar.getByRole('button', { name: 'Copy', exact: true }).click();
	const copyMoveDialog = page.getByRole('dialog', { name: 'Copy' });
	await expect(copyMoveDialog).toBeVisible();
	await copyMoveDialog.getByRole('checkbox', { name: 'Move (delete the originals)' }).check();
	const moveDialog = page.getByRole('dialog', { name: 'Move' });
	await expect(moveDialog).toBeVisible();
	await moveDialog.getByRole('button', { name: 'docs', exact: true }).click();
	await moveDialog.getByRole('checkbox', { name: 'Overwrite on name conflicts' }).check();
	await moveDialog.getByRole('button', { name: 'Move', exact: true }).click();
	await expect(moveDialog).toHaveCount(0);
	const failedToast = page.getByText(/did not finish|failed|conflict/i).first();
	await expect(failedToast.or(page.getByText('Moved.')).or(page.getByText(/Started on the server in the background/))).toBeVisible({
		timeout: 15000,
	});
	await expectNoActiveTransfer(request, headers);
	const listPaths = async (path: string) => {
		const response = await request.get('/api/admin/files', { headers, params: { storageId: REVIEW_ID, path } });
		expect(response.ok()).toBe(true);
		const { entries } = (await response.json()) as { entries: { path: string }[] };
		return entries.map((entry) => entry.path);
	};
	// The move failed as staged: the source is still at the root.
	expect(await listPaths('')).toContain('hello.txt');
	await page.goto('/portal/history?lang=en');
	const record = page.locator('li', { hasText: 'Move' }).first();
	await record.getByRole('button').first().click();
	const detail = page.getByRole('dialog');
	await expect(detail.getByText('(PATH_CONFLICT)', { exact: true })).toBeVisible();
	// Clear the blocker, then retry the same record: it now finishes.
	await deleteFixture(request, headers, REVIEW_ID, 'docs/hello.txt');
	await detail.getByRole('button', { name: 'Retry unfinished', exact: true }).click();
	await expect.poll(() => listPaths(''), { timeout: 30_000 }).not.toContain('hello.txt');
	await expectNoActiveTransfer(request, headers);
	expect(await listPaths('docs')).toContain('docs/hello.txt');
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
	await ensureReviewProvider(request, headers);
	await ensureDirectory(request, headers, REVIEW_ID, 'docs');
	await deleteFixture(request, headers, REVIEW_ID, 'live-share.txt');
	await deleteFixture(request, headers, REVIEW_ID, 'docs/live-share.txt');
	await uploadText(request, headers, REVIEW_ID, '', 'live-share.txt', 'history fixture');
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
	await deleteFixture(request, headers, REVIEW_ID, 'docs/live-share.txt');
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
	// Clearing history must leave the copied file intact.
	const leftovers = (await (await request.get(`/api/admin/files?storageId=${REVIEW_ID}&path=docs`, { headers })).json()) as any;
	expect((leftovers.entries as any[]).map((e: any) => e.path)).toContain('docs/live-share.txt');
});
