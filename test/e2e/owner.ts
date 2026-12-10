import { expect, APIRequestContext, Page } from '@playwright/test';

// The dev server is started with this as its bootstrap secret, so it is also the owner's password
export const ORIGIN = 'http://localhost:8788';
export const OWNER_PASSWORD = 'e2e-bootstrap-password-0123456789';

// Each test is its own client, so per-address limits of one test never affect another
export function randomClientIp(): string {
	return `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
}

// Signs in as the owner over the API and returns the headers that owner-only endpoints need
export async function ownerHeaders(request: APIRequestContext, clientIp: string): Promise<Record<string, string>> {
	// Claims the owner on a fresh bucket; later runs get 409 because the owner already exists
	await request.get('/api/auth/methods');
	const login = await request.post('/api/auth/login/password', {
		headers: { Origin: ORIGIN, 'CF-Connecting-IP': clientIp },
		data: { password: OWNER_PASSWORD },
	});
	expect(login.status()).toBe(200);
	const cookie = (login.headers()['set-cookie'] ?? '').split(';')[0];
	const { csrfToken } = (await login.json()) as { csrfToken: string };
	return { Origin: ORIGIN, Cookie: cookie, 'X-FileGo-CSRF': csrfToken, 'CF-Connecting-IP': clientIp };
}

// Gives every request this page makes its own client address
export async function useClientAddress(page: Page, clientIp: string): Promise<void> {
	await page.setExtraHTTPHeaders({ 'CF-Connecting-IP': clientIp });
}

// Every provider is ordinary and the registry starts empty, so a fresh server has no
// mount until one is created. Suites that need a files mount call this first: it
// creates the `r2` mount when the listing is empty and returns the first provider id.
export async function ensureE2EProvider(request: APIRequestContext, headers: Record<string, string>): Promise<string> {
	const list = async () =>
		((await (await request.get('/api/admin/storages', { headers })).json()) as any).storages as Array<{
			id: string;
		}>;
	let storages = (await list()) ?? [];
	if (storages.length === 0) {
		await request.post('/api/admin/storages', {
			headers,
			data: { id: 'r2', name: 'R2', type: 'r2', root: 'mounts/r2/', readOnly: false },
		});
		storages = (await list()) ?? [];
	}
	return storages[0].id as string;
}

// Workspaces with more than one provider land on the locations view instead of opening
// a storage directly. This enters the default mount when that happens, so tests
// do not depend on how many mounts previous suites left behind. The default mount is
// labelled Local on the Node runtime and R2 on Workers.
export async function ensureFilesView(page: Page): Promise<void> {
	// Portal views are now pages: if we are on providers/shares/history/security,
	// go back to the files view first via the header My Files button.
	if ((await page.getByTestId('myfiles-dropzone').count()) === 0) {
		const myFiles = page.getByRole('button', { name: 'My Files', exact: true });
		if ((await myFiles.count()) > 0) await myFiles.first().click();
	}
	if ((await page.getByTestId('myfiles-dropzone').count()) === 0) {
		const local = page.getByRole('button', { name: 'Local', exact: true });
		if ((await local.count()) > 0) await local.click();
		else await page.getByRole('button', { name: 'R2', exact: true }).click();
	}
	await expect(page.getByTestId('myfiles-dropzone')).toBeVisible();
}

// New menu -> New folder / New text file -> name dialog (the one create flow in My Files)
export async function createViaNewMenu(page: Page, item: 'New folder' | 'New text file', name: string): Promise<void> {
	await page.getByRole('button', { name: 'New', exact: true }).click();
	await page.getByRole('menuitem', { name: item, exact: true }).click();
	const dialog = page.getByRole('dialog', { name: item });
	await dialog.getByRole('textbox').fill(name);
	await dialog.getByRole('button', { name: 'Create', exact: true }).click();
}

// On a narrow screen the share window starts collapsed into a bubble; open it
export async function openShareWindow(page: Page): Promise<void> {
	const bubble = page.getByRole('button', { name: /Open share window|展開分享視窗|共有ウィンドウを開く/ });
	await page.getByRole('complementary').or(bubble).first().waitFor();
	if (await bubble.isVisible()) await bubble.click();
}

// Clicks the "Add text" switch of the share window
export async function addText(page: Page, name: string | RegExp = /Add text|テキストを追加|加入文字/): Promise<void> {
	const toggle = page.getByRole('switch', { name });
	const bubble = page.getByRole('button', { name: /Open share window|展開分享視窗|共有ウィンドウを開く/ });
	await toggle.or(bubble).first().waitFor();
	// The panel may already be open (its switch is showing): only the collapsed
	// bubble needs opening. On mobile an open panel has no bubble and no aside,
	// so asking to open it again would wait forever.
	if (await bubble.isVisible()) await openShareWindow(page);
	await toggle.click();
}

// The shared dev server keeps what earlier tests created, so a listing can span several pages: page on until the
// entry is listed. The first page may still be loading when this runs (no rows and no Load more button yet),
// so wait until it settles before deciding whether there are further pages.
export async function revealEntry(page: Page, name: string): Promise<void> {
	const row = page.locator(`[data-entry-row="${name}"]`);
	const more = page.getByRole('button', { name: 'Load more', exact: true });
	// "Loading..." is the first-page placeholder and the Load more label while a page loads.
	await expect(page.getByText('Loading...')).toHaveCount(0);
	for (let guard = 0; guard < 50 && !(await row.isVisible()); guard++) {
		if (!(await more.first().isVisible())) break;
		const before = await page.locator('[data-entry-row]').count();
		await more.first().click();
		await expect.poll(async () => page.locator('[data-entry-row]').count(), { timeout: 15000 }).not.toBe(before);
	}
	await expect(row).toBeVisible();
}
