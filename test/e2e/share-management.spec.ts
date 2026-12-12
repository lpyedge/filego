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

test('management pages fit common widths in each language', async ({ page, request }, testInfo) => {
	await signIn(page, request);
	for (const language of ['en', 'ja', 'zh']) {
		for (const view of ['providers', 'history', 'security']) {
			await page.goto(`/portal/${view}?lang=${language}`);
			await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
			if (view === 'security') await expect(page.locator('#new-password-help')).toBeVisible();
			for (const width of [320, 375, 390, 768, 1024, 1440]) {
				await page.setViewportSize({ width, height: 900 });
				expect(await noHorizontalScroll(page), `${view} ${language} at ${width}px`).toBe(true);
				if (width === 320) await page.screenshot({ path: testInfo.outputPath(`${view}-${language}-${width}.png`), fullPage: true });
			}
		}
	}
});

test('history reports a failed clear without losing records', async ({ page, request }) => {
	await page.route('**/api/admin/transfers', (route) =>
		route.fulfill({
			json: {
				runner: 'browser',
				records: [
					{
						id: 'test-record',
						kind: 'copy',
						createdAt: Date.now(),
						sourceStorageId: 'r2',
						destStorageId: 'r2',
						destDir: '',
						name: null,
						overwrite: false,
						files: [],
					},
				],
			},
		}),
	);
	await page.route('**/api/admin/transfers/clear-finished', (route) => route.fulfill({ status: 500, json: { code: 'UNKNOWN' } }));
	await signIn(page, request);
	await page.goto('/portal/history?lang=en');
	await page.getByRole('button', { name: 'Clear finished' }).click();
	await expect(page.getByRole('alert')).toContainText('Please try again');
	await expect(page.getByRole('button', { name: 'Clear finished' })).toBeVisible();
});

test('history loading failure is not presented as an empty history', async ({ page, request }) => {
	let failing = true;
	await page.route('**/api/admin/transfers', (route) =>
		failing ? route.fulfill({ status: 500, json: { code: 'UNKNOWN' } }) : route.fulfill({ json: { records: [], runner: 'browser' } }),
	);
	await signIn(page, request);
	await page.goto('/portal/history?lang=en');
	await expect(page.getByText('Could not load transfer history.')).toBeVisible();
	await expect(page.getByText('No copy or move operations yet.')).toHaveCount(0);
	failing = false;
	await page.getByRole('button', { name: 'Try again' }).click();
	await expect(page.getByText('Could not load transfer history.')).toHaveCount(0);
	await expect(page.getByText('No copy or move operations yet.')).toBeVisible();
});

test('failed share edits retain the entered values for retry', async ({ page, request }) => {
	await signIn(page, request);
	await page.route('**/api/admin/shares?*', (route) =>
		route.fulfill({
			json: {
				shares: [
					{
						sessionId: 'test-share',
						retrievalCode: 'ABCDEFGH',
						title: 'Original',
						createdAt: 1800000000,
						expiresAt: null,
						fileCount: 1,
						dirCount: 0,
						totalSize: 1,
					},
				],
				cursor: null,
			},
		}),
	);
	await page.route('**/api/admin/shares/test-share', (route) => route.fulfill({ status: 500, json: { code: 'UNKNOWN' } }));
	await page.goto('/portal/shares?lang=en');
	const row = rows(page).first();
	await row.getByRole('button', { name: 'More actions' }).click();
	await page.getByRole('menuitem', { name: 'Rename' }).click();
	const rename = page.getByRole('dialog', { name: 'Rename' });
	await rename.getByRole('textbox').fill('New name');
	await rename.getByRole('button', { name: 'Rename' }).click();
	await expect(page.getByRole('alert')).toContainText('Please try again');
	await expect(rename.getByRole('textbox')).toHaveValue('New name');
	await rename.getByRole('button', { name: 'Cancel' }).click();
	await page.getByRole('alert').getByRole('button').click();
	await row.getByRole('button', { name: 'More actions' }).click();
	await page.getByRole('menuitem', { name: 'Set expiry' }).click();
	const expiry = page.getByRole('dialog', { name: 'Set expiry' });
	await expiry.getByLabel('Set expiry to').selectOption('3');
	await expiry.getByRole('button', { name: 'Update' }).click();
	await expect(page.getByRole('alert')).toContainText('Please try again');
	await expect(expiry.getByLabel('Set expiry to')).toHaveValue('3');
});

test('near expiry is described in text and an empty list links to My Files', async ({ page, request }) => {
	await signIn(page, request);
	let empty = false;
	await page.route('**/api/admin/shares?*', (route) =>
		route.fulfill({
			json: {
				shares: empty
					? []
					: [
							{
								sessionId: 'test-share',
								retrievalCode: 'ABCDEFGH',
								title: null,
								createdAt: 1800000000,
								expiresAt: Math.floor(Date.now() / 1000) + 86400,
								fileCount: 1,
								dirCount: 0,
								totalSize: 1,
							},
						],
				cursor: null,
			},
		}),
	);
	await page.goto('/portal/shares?lang=en');
	await expect(rows(page).first().getByText('Soon')).toBeVisible();
	empty = true;
	await page.getByRole('region', { name: 'Share records' }).getByRole('button', { name: 'Refresh' }).click();
	await expect(page.getByText('No active shares.')).toBeVisible();
	await page.getByRole('button', { name: 'Go to My Files' }).click();
	await expect(page.getByRole('heading', { name: 'My Files' })).toBeVisible();
});

test('share list failures preserve context and allow retry', async ({ page, request }) => {
	await signIn(page, request);
	let firstAttempts = 0;
	let nextAttempts = 0;
	await page.route('**/api/admin/shares?*', (route) => {
		const next = route.request().url().includes('cursor=');
		const attempt = next ? ++nextAttempts : ++firstAttempts;
		if (attempt === 1) return route.fulfill({ status: 500, json: { code: 'UNKNOWN' } });
		return route.fulfill({
			json: {
				shares: [
					{
						sessionId: next ? 'second' : 'first',
						retrievalCode: next ? 'ABCDEFGJ' : 'ABCDEFGH',
						title: null,
						createdAt: 1800000000,
						expiresAt: null,
						fileCount: 1,
						dirCount: 0,
						totalSize: 1,
					},
				],
				cursor: next ? null : 'next-page',
			},
		});
	});
	await page.goto('/portal/shares?lang=en');
	await expect(page.getByRole('alert')).toBeVisible();
	await page.getByRole('alert').getByRole('button').click();
	await expect(page.getByText('Could not load your shares. Please try again.')).toBeVisible();
	await page.getByRole('button', { name: 'Try again' }).click();
	await expect(rows(page)).toHaveCount(1);
	await page.getByRole('button', { name: 'Load more' }).click();
	await expect(page.getByRole('alert')).toBeVisible();
	await expect(rows(page)).toHaveCount(1);
	await page.getByRole('alert').getByRole('button').click();
	await page.getByRole('button', { name: 'Load more' }).click();
	await expect(rows(page)).toHaveCount(2);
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
