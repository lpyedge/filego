import { test, expect, APIRequestContext } from '@playwright/test';
import { ownerHeaders, randomClientIp, useClientAddress } from './owner';

let clientIp = randomClientIp();

test.beforeEach(async ({ page }) => {
	clientIp = randomClientIp();
	await useClientAddress(page, clientIp);
});

// Creates a completed chest through the API, the same way the upload page does
async function createChest(
	request: APIRequestContext,
	texts: { content: string; filename: string }[],
	file?: { name: string; body: string },
	validityDays = 7,
) {
	const session = await (await request.post('/api/upload-sessions', { headers: await ownerHeaders(request, clientIp), data: {} })).json();
	const headers = { Authorization: `Bearer ${session.uploadToken}`, 'CF-Connecting-IP': clientIp };
	const multipart: Record<string, unknown> = {};
	if (file) {
		multipart.files = { name: file.name, mimeType: 'text/plain', buffer: Buffer.from(file.body) };
	}
	// Playwright's multipart fields cannot repeat, so these tests send at most one text item
	if (texts.length > 0) {
		multipart.textItems = JSON.stringify(texts[0]);
	}
	const uploaded = await (
		await request.post(`/api/upload-sessions/${session.sessionId}/files`, { headers, multipart: multipart as any })
	).json();
	const fileIds = uploaded.uploadedFiles.map((f: { fileId: string }) => f.fileId);
	const completed = await (
		await request.post(`/api/upload-sessions/${session.sessionId}/complete`, { headers, data: { fileIds, validityDays } })
	).json();
	return {
		code: completed.retrievalCode as string,
		files: uploaded.uploadedFiles as { fileId: string; filename: string; isText: boolean }[],
	};
}

test('downloads a file through the cookie flow, with no token in the URL', async ({ page, request }) => {
	const chest = await createChest(request, [], { name: 'report-2026.txt', body: 'hello from the browser test' });

	const requests: string[] = [];
	page.on('request', (req) => requests.push(req.url()));
	await page.goto(`/retrieve/#${chest.code}`);
	await expect(page.getByText('report-2026.txt')).toBeVisible();

	const [download] = await Promise.all([
		page.waitForEvent('download'),
		// Exact name: the whole-package button is "Download all" and must not match
		page.getByRole('button', { name: 'Download', exact: true }).click(),
	]);

	expect(download.suggestedFilename()).toBe('report-2026.txt');
	expect(page.url()).not.toContain('token');
	expect(requests.some((url) => /[?&]token=/.test(url))).toBe(false);
	expect(requests.some((url) => url.endsWith('/api/download/authorize'))).toBe(true);
});

test('switching from one code to another shows only the second chest', async ({ page, request }) => {
	const first = await createChest(request, [{ content: 'FIRST CHEST TEXT', filename: 'first.txt' }]);
	const second = await createChest(request, [{ content: 'SECOND CHEST TEXT', filename: 'second.txt' }]);

	// Hold the first chest's response back so it arrives after the switch
	await page.route('**/api/retrieve', async (route) => {
		const body = route.request().postDataJSON() as { code: string };
		if (body.code === first.code) {
			await new Promise((resolve) => setTimeout(resolve, 1500));
		}
		await route.continue();
	});

	await page.goto(`/retrieve/#${first.code}`);
	// String form: this file is type-checked without the DOM lib
	await page.evaluate(
		`window.history.pushState({}, '', '/retrieve/#${second.code}'); window.dispatchEvent(new HashChangeEvent('hashchange'));`,
	);

	// Text items are listed by name, never rendered inline
	await expect(page.getByText('second', { exact: true })).toBeVisible();
	await page.waitForTimeout(2000);
	await expect(page.getByText('first', { exact: true })).toHaveCount(0);
	await expect(page.getByText('second', { exact: true })).toBeVisible();
});

test('a malformed fragment shows a page without crashing', async ({ page }) => {
	const errors: string[] = [];
	page.on('pageerror', (err) => errors.push(err.message));
	await page.goto('/retrieve/#%ZZ');
	await expect(page.getByRole('heading', { name: 'Retrieve Files' })).toBeVisible();
	expect(errors).toEqual([]);
});

test('the old ?code= form is no longer used', async ({ page, request }) => {
	const chest = await createChest(request, [{ content: 'ignored', filename: 'x.txt' }]);
	const requests: string[] = [];
	page.on('request', (req) => requests.push(req.url()));

	await page.goto(`/retrieve/?code=${chest.code}`);
	await expect(page.getByRole('heading', { name: 'Retrieve Files' })).toBeVisible();
	expect(requests.some((url) => url.includes('/api/retrieve/'))).toBe(false);
	expect(requests.some((url) => url.endsWith('/api/retrieve'))).toBe(false);
});

// FIX-09: a permanent chest has no expiry date, and must not be shown as 1970
const permanentText: Record<string, RegExp> = { '': /never|permanent/i, ja: /無期限/, 'zh-Hant': /永久有效/ };
for (const [lang, pattern] of Object.entries(permanentText)) {
	test(`a permanent file share says so${lang ? ` (${lang})` : ''}`, async ({ page, request }) => {
		const chest = await createChest(request, [], { name: 'forever.txt', body: 'kept' }, -1);
		// String form: this file is type-checked without the DOM lib
		if (lang) await page.addInitScript(`window.localStorage.setItem('filego.locale', '${lang}')`);
		await page.goto(`/retrieve/#${chest.code}`);
		await expect(page.getByText('forever.txt')).toBeVisible();

		await expect(page.getByText(pattern).first()).toBeVisible();
		const body = await page.locator('body').innerText();
		expect(body).not.toMatch(/1970|Invalid Date/);
	});
}

// C23: sizes are shown in binary units with binary names
test('a 1024-byte file is shown as 1 KiB', async ({ page, request }) => {
	const chest = await createChest(request, [], { name: 'kib.bin', body: 'x'.repeat(1024) });
	await page.goto(`/retrieve/?lang=en#${chest.code}`);
	await expect(page.getByText('kib.bin')).toBeVisible();
	await expect(page.getByText(/^1 KiB · /)).toBeVisible();
	await expect(page.getByText(/\bKB\b/)).toHaveCount(0);
});

test('short multiline text and retrieval code remain readable at common widths', async ({ page, request }, testInfo) => {
	const content = Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join('\n');
	const chest = await createChest(request, [{ content, filename: 'notes.txt' }]);
	for (const language of ['en', 'ja', 'zh']) {
		await page.goto(`/retrieve/?lang=${language}#${chest.code}`);
		const preview = page.locator('pre').filter({ hasText: content });
		await expect(preview).toBeVisible();
		await expect(page.locator('code').filter({ hasText: chest.code })).toBeVisible();
		for (const width of [320, 375, 390, 768, 1024, 1440]) {
			await page.setViewportSize({ width, height: 900 });
			const sizes = await preview.evaluate((element) => ({
				height: (element as any).clientHeight,
				scrollHeight: (element as any).scrollHeight,
			}));
			expect(sizes.height, `${language} text at ${width}px`).toBe(sizes.scrollHeight);
			expect(
				await page.evaluate(
					() => (globalThis as any).document.documentElement.scrollWidth <= (globalThis as any).document.documentElement.clientWidth,
				),
			).toBe(true);
			if ([320, 768, 1440].includes(width)) {
				await page.screenshot({ path: testInfo.outputPath(`retrieve-${language}-${width}.png`), fullPage: true });
			}
		}
	}
});
