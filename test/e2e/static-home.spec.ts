import { test, expect } from '@playwright/test';

// The three home pages are plain HTML: they must read and navigate with JavaScript turned off
test.describe('static home pages without JavaScript', () => {
	test.use({ javaScriptEnabled: false });

	const homes = [
		{ path: '/', lang: 'en', heading: 'My Files' },
		{ path: '/zh/', lang: 'zh-Hant', heading: '我的檔案' },
		{ path: '/ja/', lang: 'ja', heading: 'マイファイル' },
	];

	for (const home of homes) {
		test(`${home.path} is readable and contains no application script`, async ({ page }) => {
			const requested: string[] = [];
			page.on('request', (request) => requested.push(new URL(request.url()).pathname));

			await page.goto(home.path);
			expect(await page.getAttribute('html', 'lang')).toBe(home.lang);
			await expect(page.getByRole('heading', { level: 1, name: 'FileGo' })).toBeVisible();
			await expect(page.getByRole('heading', { level: 2, name: home.heading })).toBeVisible();
			expect(await page.locator('script').count()).toBe(0);
			expect(requested.filter((path) => path.endsWith('.js'))).toEqual([]);
		});
	}

	test('the language menu moves between the three home pages without JavaScript', async ({ page }) => {
		await page.goto('/');
		await page.locator('summary').click();
		await page.getByRole('link', { name: '日本語' }).click();
		await expect(page).toHaveURL(/\/ja\/$/);
		await expect(page.getByRole('heading', { level: 2, name: 'マイファイル' })).toBeVisible();

		await page.locator('summary').click();
		await page.getByRole('link', { name: 'English' }).click();
		await expect.poll(() => new URL(page.url()).pathname).toBe('/');
		await expect(page.getByRole('heading', { level: 2, name: 'My Files' })).toBeVisible();
	});

	test('the page links to the upload and retrieve applications', async ({ page }) => {
		await page.goto('/');
		const upload = await page.request.get('/portal/');
		const retrieve = await page.request.get('/retrieve/');
		expect(upload.status()).toBe(200);
		expect(retrieve.status()).toBe(200);
		await expect(page.getByRole('link', { name: /Open My Files/ })).toHaveAttribute('href', '/portal/?lang=en');
		await expect(page.getByRole('link', { name: /Enter Code/ })).toHaveAttribute('href', '/retrieve/?lang=en');
	});

	test('an unknown path gets the 404 page, not the home page', async ({ page }) => {
		const response = await page.goto('/no-such-page/');
		expect(response?.status()).toBe(404);
	});
});
