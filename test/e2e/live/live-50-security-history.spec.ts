import { test, expect } from '@playwright/test';
import { apiHeaders, seedCopyHistory } from './helpers';

test.use({ locale: 'en-US' });

// Read-only tour of the sensitive areas: nothing here mutates credentials,
// methods, or sessions on the live instance (those paths are covered by the
// dev-suite e2e against an ephemeral server).

test('security page renders methods without changing anything', async ({ page }) => {
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Security settings', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Security settings', level: 1 })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Change password', exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Sign out', exact: true }).first()).toBeVisible();
	await expect(page.getByText(/Authenticator|Passkey/i).first()).toBeVisible();
});

test('copy/move history records a completed file operation', async ({ page, request }) => {
	await seedCopyHistory(request, await apiHeaders(request), 'history-listed');
	await page.goto('/portal/?lang=en');
	await page.getByRole('button', { name: 'Copy / move history', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Copy / move history', level: 1 })).toBeVisible();
	const record = page.getByRole('listitem').filter({ hasText: 'Copy · e2e-review → e2e-review/history-listed' }).first();
	await expect(record.getByText('Done', { exact: true })).toBeVisible();
});
