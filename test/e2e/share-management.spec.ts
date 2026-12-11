import { test, expect, Page } from '@playwright/test';
import { addText, OWNER_PASSWORD, randomClientIp, useClientAddress } from './owner';

test.use({ locale: 'en-US' });

async function signIn(page: Page, request: import('@playwright/test').APIRequestContext) {
	await useClientAddress(page, randomClientIp());
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
}

async function makeShare(page: Page, text: string) {
	await addText(page);
	await page.locator('textarea').first().fill(text);
	await page.getByRole('button', { name: 'Upload & Generate Code' }).click();
	await expect(page.locator('textarea[readonly]').first()).toHaveValue(/\/retrieve\/#[A-HJ-NP-Z0-9]{8}$/);
}

const rows = (page: Page) => page.getByTestId('share-row');
const noHorizontalScroll = (page: Page) =>
	page.evaluate(() => {
		const root = (globalThis as any).document.documentElement;
		return root.scrollWidth <= root.clientWidth;
	});

test('share records are reachable from the upload page and from the result page', async ({ page, request }) => {
	await signIn(page, request);
	await expect(page.getByRole('button', { name: 'Share records' })).toBeVisible();
	await makeShare(page, 'entry check');
	await expect(page.getByRole('button', { name: 'Share records' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Security settings' })).toBeVisible();
	// The copy and share actions of the result stay in place
	await expect(page.getByRole('button', { name: /Copy/ }).first()).toBeVisible();
});

test('signed out, there is no share record entry', async ({ page }) => {
	await useClientAddress(page, randomClientIp());
	await page.goto('/portal/?lang=en');
	await expect(page.getByRole('button', { name: 'Share records' })).toHaveCount(0);
	const response = await page.request.get('/api/admin/shares');
	expect(response.status()).toBe(401);
});

test('create, list, extend, revoke: the recipient is refused afterwards', async ({ page, request, context }) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined);
	await signIn(page, request);
	await makeShare(page, 'manage me');
	const link = (await page.locator('textarea[readonly]').first().inputValue()).trim();
	const code = link.split('#')[1];

	await page.getByRole('button', { name: 'Share records' }).click();
	const section = page.getByRole('region', { name: 'Share records' });
	await expect(page.getByRole('heading', { name: 'Share records' })).toBeVisible();
	const row = rows(page).filter({ hasText: code });
	// "Loading..." is the first-page placeholder and the label of the "Load more" button while a page loads
	const loading = section.getByText('Loading...');
	// The shared development server may hold many shares from earlier tests, sorted by code, 20 a page: page on until
	// this one is listed. Each page must have finished loading before deciding there is no further page.
	for (let guard = 0; guard < 50; guard++) {
		await expect(loading).toHaveCount(0);
		if (await row.isVisible()) break;
		const more = section.getByRole('button', { name: 'Load more' });
		if (!(await more.isVisible())) break;
		await Promise.all([page.waitForResponse((response) => response.url().includes('/api/admin/shares?')), more.click()]);
	}
	await expect(row).toBeVisible();
	await expect(row).toContainText('Expires');

	// Extend to permanent through the extend dialog
	await row.getByRole('button', { name: 'More actions' }).click();
	await page.getByRole('menuitem', { name: 'Set expiry' }).click();
	const dialog = page.getByRole('dialog', { name: 'Set expiry' });
	await dialog.getByLabel('Set expiry to').selectOption('-1');
	await dialog.getByRole('button', { name: 'Update', exact: true }).click();
	await expect(section.getByText('Expiry updated.')).toBeVisible();
	await expect(row).toContainText('never');

	// Shortening is an ordinary owner edit too: a permanent share gets a finite expiry again
	await row.getByRole('button', { name: 'More actions' }).click();
	await page.getByRole('menuitem', { name: 'Set expiry' }).click();
	await expect(dialog.getByText('This will shorten the expiry.')).toBeVisible();
	await dialog.getByLabel('Set expiry to').selectOption('3');
	await dialog.getByRole('button', { name: 'Update', exact: true }).click();
	await expect(row).toContainText('Expires');
	await expect(row).not.toContainText('never');

	// The recipient can still retrieve before revoking. A client address of its own, like every other client here, so
	// the per-address retrieve limit counts only this recipient
	const recipient = { 'CF-Connecting-IP': randomClientIp() };
	const before = await request.post('/api/retrieve', { headers: recipient, data: { code } });
	expect(before.status()).toBe(200);

	await row.getByRole('button', { name: 'More actions' }).click();
	await page.getByRole('menuitem', { name: 'Revoke' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click();
	await expect(section.getByText(/Share revoked/)).toBeVisible();
	await expect(rows(page).filter({ hasText: code })).toHaveCount(0);

	const after = await request.post('/api/retrieve', { headers: recipient, data: { code } });
	expect(after.status()).toBe(404);
});

test('the page fits a phone without horizontal scroll', async ({ page, request }) => {
	await signIn(page, request);
	const opener = page.getByRole('button', { name: 'Share records' });
	await opener.click();
	await expect(page.getByRole('heading', { name: 'Share records' })).toBeVisible();
	expect(await noHorizontalScroll(page)).toBe(true);
});

test('share search explains its loaded scope in each language', async ({ page, request }, testInfo) => {
	await signIn(page, request);
	await page.route('**/api/admin/shares?*', async (route) => {
		await route.fulfill({
			json: {
				shares: [
					{
						sessionId: 'test-share',
						retrievalCode: 'ABCDEFGH',
						title: 'A long share title for checking the layout in several languages',
						createdAt: 1800000000,
						expiresAt: 1900000000,
						fileCount: 2,
						dirCount: 1,
						totalSize: 1024,
					},
				],
				cursor: 'next-page',
			},
		});
	});
	for (const [language, scope, search, noMatches, loadMore] of [
		['en', 'Search and sort cover loaded shares only.', 'Search shares', 'No matches in loaded shares.', 'Load more'],
		[
			'ja',
			'検索と並べ替えは読み込み済みの共有のみが対象です。',
			'共有を検索',
			'読み込み済みの共有に一致するものはありません。',
			'さらに読み込む',
		],
		['zh', '搜尋和排序僅涵蓋已載入的分享。', '搜尋分享', '已載入的分享中沒有符合的結果。', '載入更多'],
	] as const) {
		await page.goto(`/portal/shares?lang=${language}`);
		await expect(rows(page)).toHaveCount(1);
		await expect(page.getByText(scope)).toBeVisible();
		for (const width of [320, 375, 390, 768, 1024, 1440]) {
			await page.setViewportSize({ width, height: 900 });
			if ([320, 768, 1440].includes(width)) {
				await page.screenshot({ path: testInfo.outputPath(`shares-${language}-${width}.png`), fullPage: true });
			}
			expect(await noHorizontalScroll(page), `${language} at ${width}px`).toBe(true);
		}
		await page.getByPlaceholder(search).fill('not-present');
		await expect(page.getByText(noMatches)).toBeVisible();
		await expect(page.getByRole('button', { name: loadMore })).toBeVisible();
		expect(await noHorizontalScroll(page)).toBe(true);
	}
});

test('mobile share bubble opens and closes in each language', async ({ page, request }, testInfo) => {
	await page.setViewportSize({ width: 320, height: 800 });
	await signIn(page, request);
	for (const [language, open, close, label] of [
		['en', 'Open share window (0 added)', 'Collapse share window', 'Share'],
		['ja', '共有ウィンドウを開く（0 件追加済み）', '共有ウィンドウを閉じる', '共有'],
		['zh', '展開分享視窗（已加入 0 項）', '收起分享視窗', '分享'],
	] as const) {
		await page.goto(`/portal/files?lang=${language}`);
		const bubble = page.getByRole('button', { name: open });
		await expect(bubble).toBeVisible();
		await expect(bubble).toContainText(label);
		expect(await noHorizontalScroll(page)).toBe(true);
		await page.screenshot({ path: testInfo.outputPath(`bubble-${language}-320.png`), fullPage: true });
		await bubble.click();
		await expect(page.getByRole('button', { name: close })).toBeVisible();
		await page.getByRole('button', { name: close }).click();
		await expect(bubble).toBeVisible();
	}
});

test('an empty list says so', async ({ page, request }) => {
	await signIn(page, request);
	await page.getByRole('button', { name: 'Share records' }).click();
	const section = page.getByRole('region', { name: 'Share records' });
	// Other tests may have left shares: revoke whatever is listed so the empty state is real
	const empty = section.getByText('No active shares.');
	for (let guard = 0; guard < 200 && !(await empty.isVisible()); guard++) {
		const first = rows(page).first();
		if (await first.isVisible()) {
			const code = (await first.locator('code').innerText()).trim();
			await first.getByRole('button', { name: 'More actions' }).click();
			await page.getByRole('menuitem', { name: 'Revoke' }).click();
			await page.getByRole('dialog').getByRole('button', { name: 'Revoke', exact: true }).click();
			await expect(rows(page).filter({ hasText: code })).toHaveCount(0);
		} else {
			await page.waitForTimeout(100);
		}
	}
	await expect(section.getByText('No active shares.')).toBeVisible();
});
