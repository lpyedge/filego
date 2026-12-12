import { test, expect, APIRequestContext, Page } from '@playwright/test';
import { OWNER_PASSWORD, randomClientIp, useClientAddress, ownerHeaders, ensureE2EProvider } from './owner';

test.use({ locale: 'en-US' });

async function signIn(page: Page, request: APIRequestContext, clientIp: string) {
	await useClientAddress(page, clientIp);
	await request.get('/api/auth/methods');
	await page.goto('/portal/?lang=en');
	await page.getByLabel('Password', { exact: true }).fill(OWNER_PASSWORD);
	await page.getByRole('button', { name: 'Sign in with password' }).click();
	await expect(page.getByRole('heading', { name: 'My Files', level: 1 })).toBeVisible();
}

test('provider form: plain permission radios, no credentials section, no local type on Workers', async ({ page, request }, testInfo) => {
	const clientIp = randomClientIp();
	await ownerHeaders(request, clientIp);
	await signIn(page, request, clientIp);
	await page.getByRole('button', { name: 'Providers', exact: true }).click();
	await page.getByRole('button', { name: 'Add provider', exact: true }).click();

	// Permission is a plain read-only / writable radio, shown directly, no managed-vs-external maze
	await expect(page.getByRole('radio', { name: 'Read-only', exact: true })).toBeChecked();
	await expect(page.getByRole('radio', { name: 'Writable', exact: true })).toBeVisible();

	// This suite runs on Workers: no local filesystem, so the local type is not offered.
	await expect(page.locator('option[value="local"]')).toHaveCount(0);

	// R2 mounts share this deployment's bucket: a note says so, and no credentials section exists
	const typeSelect = page.locator('select', { has: page.locator('option[value="r2"]') });
	await typeSelect.selectOption('r2');
	await expect(page.getByText(/own bucket/, { exact: false })).toBeVisible();
	await expect(page.getByText('Credentials', { exact: true })).toHaveCount(0);
	await expect(page.getByText(/sealed on this server/i)).toHaveCount(0);
	await page.screenshot({ path: testInfo.outputPath('provider-r2.png') });
});

for (const decision of ['keep', 'revoke'] as const) {
	test(`provider edit confirms affected shares before ${decision}`, async ({ page, request }) => {
		const clientIp = randomClientIp();
		const headers = await ownerHeaders(request, clientIp);
		const id = await ensureE2EProvider(request, headers);
		const provider = await request.get(`/api/admin/storages/${id}`, { headers });
		const { storage } = (await provider.json()) as { storage: { name: string } };
		const shareId = '00000000-0000-4000-8000-000000000001';
		const secondId = '00000000-0000-4000-8000-000000000002';
		const affected = [
			{ sessionId: shareId, title: 'Shared report' },
			{ sessionId: secondId, title: 'Second report' },
		];
		const writes: Record<string, unknown>[] = [];
		const revoked = new Set<string>();
		const revokeAttempts: string[] = [];
		await page.route(/\/api\/admin\/shares\/[a-f0-9-]+$/, async (route) => {
			expect(route.request().method()).toBe('DELETE');
			const id = route.request().url().split('/').at(-1) ?? '';
			revokeAttempts.push(id);
			if (id === secondId && revokeAttempts.length === 2) {
				return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
			}
			revoked.add(id);
			return route.fulfill({ json: { revoked: true, contentRemoved: true } });
		});
		await page.route(`**/api/admin/storages/${id}`, async (route) => {
			if (route.request().method() !== 'PATCH') return route.continue();
			const body = route.request().postDataJSON() as Record<string, unknown>;
			writes.push(body);
			if (!body.shareDecision && revoked.size < affected.length) {
				return route.fulfill({
					status: 409,
					json: { code: 'SHARES_CONFIRMATION_REQUIRED', error: JSON.stringify(affected) },
				});
			}
			if (revoked.size) return route.fulfill({ status: 409, json: { code: 'CONFLICT', error: 'Provider list changed' } });
			return route.fulfill({ status: 200, json: { storage } });
		});
		await signIn(page, request, clientIp);
		await page.getByRole('button', { name: 'Providers', exact: true }).click();
		await page
			.getByRole('listitem')
			.filter({ has: page.getByText(storage.name, { exact: true }) })
			.getByRole('button', { name: 'Edit', exact: true })
			.click();
		const edit = page.getByRole('dialog', { name: `Edit provider ${storage.name}` });
		await edit.getByRole('button', { name: 'Save', exact: true }).click();
		const confirm = page.getByRole('dialog', { name: 'Shares affected by this change' });
		await expect(confirm.getByText('Shared report')).toBeVisible();
		await expect(confirm.getByText(/entire share/)).toBeVisible();
		await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
		await expect(confirm).toHaveCount(0);
		expect(writes).toHaveLength(1);
		await edit.getByRole('button', { name: 'Save', exact: true }).click();
		await expect(confirm).toBeVisible();
		if (decision === 'keep') {
			await confirm.getByRole('button', { name: 'Keep shares and change' }).click();
		} else {
			const revoke = confirm.getByRole('button', { name: 'Revoke shares', exact: true });
			await revoke.click();
			await expect(confirm.getByRole('alert')).toContainText('The provider was not changed.');
			await expect(confirm.getByText('Shared report — Revoked')).toBeVisible();
			expect(writes).toHaveLength(2);
			await revoke.click();
			await expect(confirm.getByRole('status')).toContainText('The provider has not changed yet.');
			expect(writes).toHaveLength(2);
			await confirm.getByRole('button', { name: 'Apply provider change' }).click();
		}
		await expect.poll(() => writes.length).toBe(3);
		if (decision === 'keep') {
			expect(writes[2]).toMatchObject({ shareDecision: 'keep', shareIds: [shareId, secondId] });
			expect(revokeAttempts).toEqual([]);
		} else {
			expect(writes[2].shareDecision).toBeUndefined();
			expect(revokeAttempts).toEqual([shareId, secondId, secondId]);
			await expect(page.getByText(/Provider list changed/)).toBeVisible();
		}
	});
}
