import { test, expect } from '@playwright/test';

// Smoke checks for the three entry points, on desktop and at 375px width
const pages = [
	{ path: '/', heading: 'FileGo' },
	{ path: '/portal/', heading: 'Share Files & Text' },
	{ path: '/retrieve/', heading: 'Retrieve Files' },
];

for (const { path, heading } of pages) {
	test(`${path} renders its heading`, async ({ page }) => {
		await page.goto(path);
		await expect(page.getByRole('heading', { name: heading }).first()).toBeVisible();
	});

	test(`${path} has no horizontal overflow`, async ({ page }) => {
		await page.goto(path);
		await expect(page.getByRole('heading', { name: heading }).first()).toBeVisible();
		// String form: this file is type-checked against the Worker runtime, which has no DOM lib
		const overflow = await page.evaluate<number>('document.documentElement.scrollWidth - document.documentElement.clientWidth');
		expect(overflow).toBeLessThanOrEqual(0);
	});
}

test('home page links to both applications', async ({ page }) => {
	await page.goto('/zh/');
	await expect(page.getByRole('link', { name: /我的檔案/ })).toHaveAttribute('href', '/portal/?lang=zh');
	await expect(page.getByRole('link', { name: /輸入取件碼/ })).toHaveAttribute('href', '/retrieve/zh/');
});

test('home page ships no application script', async ({ request }) => {
	const html = await (await request.get('/')).text();
	expect(html).not.toMatch(/<script[^>]+type="module"/);
});

// The policy is enforced: it must be served, and the real pages must not violate it
for (const path of ['/', '/portal/', '/retrieve/']) {
	test(`${path} is served with an enforced CSP and does not violate it`, async ({ page }) => {
		const violations: string[] = [];
		page.on('console', (message) => {
			if (/Content Security Policy|Content-Security-Policy/i.test(message.text())) violations.push(message.text());
		});
		const response = await page.goto(path);
		const policy = response?.headers()['content-security-policy'] ?? '';
		expect(policy).toContain("object-src 'none'");
		expect(policy).toContain("base-uri 'none'");
		expect(policy).toContain("frame-ancestors 'none'");
		await page.waitForLoadState('networkidle');
		expect(violations).toEqual([]);
	});
}
