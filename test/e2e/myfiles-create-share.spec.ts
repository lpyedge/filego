import { test, expect, type Page } from '@playwright/test';
import {
	OWNER_PASSWORD,
	ensureE2EProvider,
	randomClientIp,
	useClientAddress,
	ownerHeaders,
	ensureFilesView,
	createViaNewMenu,
} from './owner';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

test.use({ locale: 'en-US' });

async function signIn(page: Page, request: Parameters<typeof ownerHeaders>[0]) {
	const clientIp = randomClientIp();
	const headers = await ownerHeaders(request, clientIp);
	const storageId = await ensureE2EProvider(request, headers);
	await useClientAddress(page, clientIp);
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
	await ensureFilesView(page);
	return { storageId, headers };
}

// Work in a fresh folder so every row sits on the first page of the listing, however much earlier runs left behind
async function enterFreshFolder(
	page: Page,
	request: Parameters<typeof ownerHeaders>[0],
	session: { storageId: string; headers: Record<string, string> },
	label: string,
) {
	const dir = `ctx-${label}-${Date.now().toString(36)}`;
	const made = await request.post('/api/admin/files/mkdir', {
		headers: session.headers,
		data: { storageId: session.storageId, path: dir },
	});
	expect(made.status()).toBe(200);
	await page.goto(`/portal/files/${session.storageId}/${dir}?lang=en`);
	await expect(page.getByTestId('myfiles-dropzone')).toBeVisible();
	await expect(page.getByRole('navigation', { name: 'breadcrumb' }).getByRole('button', { name: dir })).toBeVisible();
}

test('New menu creates folders and text files, refuses used names, uploads a folder tree', async ({ page, request }, info) => {
	const session = await signIn(page, request);
	const tag = `${info.project.name}-${Date.now().toString(36)}`;
	await enterFreshFolder(page, request, session, tag);

	// Nothing of the old inline name field is left on the page
	await expect(page.getByPlaceholder('New folder name')).toHaveCount(0);

	await createViaNewMenu(page, 'New folder', `dir-${tag}`);
	await expect(page.locator(`[data-entry-row$="/dir-${tag}"]`)).toBeVisible();

	await createViaNewMenu(page, 'New text file', `note-${tag}.txt`);
	await expect(page.locator(`[data-entry-row$="/note-${tag}.txt"]`)).toBeVisible();

	// A used name stays in the dialog with the reason
	await page.getByRole('button', { name: 'New', exact: true }).click();
	await page.getByRole('menuitem', { name: 'New folder', exact: true }).click();
	const dialog = page.getByRole('dialog', { name: 'New folder' });
	await dialog.getByRole('textbox').fill(`dir-${tag}`);
	await dialog.getByRole('textbox').press('Enter');
	await expect(dialog.getByRole('alert')).toContainText('already in use');
	await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
	await expect(dialog).toHaveCount(0);

	// The empty-area context menu offers the same four entries
	if ((page.viewportSize()?.width ?? 0) >= 768) {
		await page.getByTestId('myfiles-dropzone').click({ button: 'right', position: { x: 5, y: 5 } });
		const menu = page.getByRole('menu');
		if (await menu.count()) {
			for (const item of ['Upload files', 'Upload folder', 'New folder', 'New text file']) {
				await expect(menu.getByRole('menuitem', { name: item, exact: true })).toBeVisible();
			}
			await page.keyboard.press('Escape');
		}
	}

	// Pressing and holding a row (mouse): the same ghost as on touch appears, centered on the pointer
	if ((page.viewportSize()?.width ?? 0) >= 768) {
		const noteRow = page.locator(`[data-entry-row$="/note-${tag}.txt"]`);
		const box = (await noteRow.boundingBox())!;
		const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
		const ghost = page.locator('[data-ghost-icon="file"]').locator('xpath=ancestor::div[contains(@class,"fixed")]');
		await page.mouse.move(at.x, at.y);
		await page.mouse.down();
		await expect(ghost).toHaveCSS('opacity', '1');
		const shown = (await ghost.boundingBox())!;
		expect(Math.abs(shown.x + shown.width / 2 - at.x)).toBeLessThan(3);
		expect(Math.abs(shown.y + shown.height / 2 - at.y)).toBeLessThan(3);
		await page.mouse.up();
		await expect(ghost).toHaveCSS('opacity', '0');
	}

	// Upload folder keeps the tree (relative paths from the picker)
	const root = join('.temp', 'fixture', `pick-${tag}`);
	mkdirSync(join(root, 'inner'), { recursive: true });
	writeFileSync(join(root, 'top.txt'), 'a');
	writeFileSync(join(root, 'inner', 'deep.txt'), 'b');
	if (info.project.name === 'mobile-375') {
		// Chromium mobile emulation cannot populate a directory picker; dispatch the equivalent file list.
		await page.locator('input[type=file][webkitdirectory]').evaluate((input: any, folder) => {
			const scope = globalThis as any;
			const transfer = new scope.DataTransfer();
			for (const [name, body, relative] of [
				['top.txt', 'a', `${folder}/top.txt`],
				['deep.txt', 'b', `${folder}/inner/deep.txt`],
			]) {
				const file = new scope.File([body], name, { type: 'text/plain' });
				Object.defineProperty(file, 'webkitRelativePath', { value: relative });
				transfer.items.add(file);
			}
			input.files = transfer.files;
			input.dispatchEvent(new scope.Event('change', { bubbles: true }));
		}, `pick-${tag}`);
	} else {
		await page.locator('input[type=file][webkitdirectory]').setInputFiles(root);
	}
	await expect(page.locator(`[data-entry-row$="/pick-${tag}"]`)).toBeVisible();
	rmSync(root, { recursive: true, force: true });
});

test('small screens share through a floating, draggable bubble; one entry joins once', async ({ page, request }, info) => {
	const { storageId, headers } = await signIn(page, request);
	await enterFreshFolder(page, request, { storageId, headers }, info.project.name);
	const compact = (page.viewportSize()?.width ?? 1280) < 768;
	if (!compact) {
		await expect(page.getByRole('complementary', { name: 'New share' })).toBeVisible();
		await expect(page.getByRole('button', { name: /Open share window/ })).toHaveCount(0);
		return;
	}
	await expect(page.getByRole('complementary', { name: 'New share' })).toHaveCount(0);
	const bubble = page.getByRole('button', { name: /Open share window/ });
	await expect(bubble).toBeVisible();

	// Dragging moves it and does not open the panel
	const before = (await bubble.boundingBox())!;
	await page.mouse.move(before.x + 28, before.y + 28);
	await page.mouse.down();
	await page.mouse.move(before.x + 28, before.y + 28 + 90, { steps: 8 });
	await page.mouse.up();
	const after = (await bubble.boundingBox())!;
	expect(after.y - before.y).toBeGreaterThan(60);
	await expect(page.getByRole('region', { name: 'New share' })).toHaveCount(0);

	// The ordinary toolbar Share button adds the selection (same button as on desktop); the badge counts it
	await createViaNewMenu(page, 'New text file', `chip-${Date.now().toString(36)}.txt`);
	const row = page.locator('[data-entry-row*="/chip-"]').first();
	await row.getByRole('checkbox').check();
	const share = page.getByRole('toolbar').getByRole('button', { name: 'Share', exact: true });
	await share.click();
	await expect(bubble).toContainText('1');
	// The same entry is never added twice
	await share.click();
	await expect(bubble).toContainText('1');
	await expect(page.getByText('Already in the share.')).toBeVisible();

	// Long-press a row and move to the bubble: the same drag as on desktop, by touch
	await createViaNewMenu(page, 'New text file', `touch-${Date.now().toString(36)}.txt`);
	const dragRow = page.locator('[data-entry-row*="/touch-"]').first();
	// The list has finished reloading after the create: rows are stable and the toolbar is usable again
	await expect(page.getByRole('button', { name: 'New', exact: true })).toBeEnabled();
	await expect(dragRow).toBeAttached();
	await expect(async () => {
		await dragRow.scrollIntoViewIfNeeded({ timeout: 2000 });
	}).toPass();
	const rowBox = (await dragRow.boundingBox())!;
	const bubbleBox = (await bubble.boundingBox())!;
	const cdp = await page.context().newCDPSession(page);
	const touchAt = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) =>
		cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
	const from = { x: rowBox.x + rowBox.width / 2, y: rowBox.y + rowBox.height / 2 };
	await touchAt('touchStart', from.x, from.y);
	await page.waitForTimeout(500);
	// The hold completed: a faint square with the entry's glyph is under the finger, and no menu opens
	const ghost = page.locator('[data-ghost-icon="file"]').locator('xpath=ancestor::div[contains(@class,"fixed")]');
	await expect(ghost).toHaveCSS('opacity', '1');
	const held = (await ghost.boundingBox())!;
	expect(Math.abs(held.x + held.width / 2 - from.x)).toBeLessThan(3);
	expect(Math.abs(held.y + held.height / 2 - from.y)).toBeLessThan(3);
	await expect(page.getByRole('menu')).toHaveCount(0);
	const to = { x: bubbleBox.x + bubbleBox.width / 2, y: bubbleBox.y + bubbleBox.height / 2 };
	for (let step = 1; step <= 6; step++) {
		await touchAt('touchMove', from.x + ((to.x - from.x) * step) / 6, from.y + ((to.y - from.y) * step) / 6);
	}
	await touchAt('touchEnd', to.x, to.y);
	await expect(bubble).toContainText('2');
	await expect(ghost).toHaveCSS('opacity', '0');
	// Holding a row and letting go in place cancels: there is no long-press menu on touch (More is a button)
	await touchAt('touchStart', from.x, from.y);
	await page.waitForTimeout(500);
	await touchAt('touchEnd', from.x, from.y);
	await expect(page.getByRole('menu')).toHaveCount(0);
	await expect(bubble).toContainText('2');

	// Tap opens the full composer, the header button shrinks it back
	await bubble.click();
	const panel = page.getByRole('region', { name: 'New share' });
	await expect(panel.getByText('Shared items (2)')).toBeVisible();
	// No drop box in the panel: entries go onto the bubble
	await expect(panel.getByTestId('share-dropzone')).toHaveCount(0);
	await panel.getByRole('button', { name: 'Collapse share window' }).click();
	await expect(panel).toHaveCount(0);
	await expect(page.getByRole('button', { name: /Open share window/ })).toBeVisible();
});
