import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestEnvironment, testFetch } from './utils/test-setup';

/** HTTPS only: plain HTTP from anywhere but local development is moved to HTTPS. */
describe('http to https redirect', () => {
	beforeEach(async () => {
		await setupTestEnvironment();
	});

	it('redirects a non-local http API request to https with HSTS', async () => {
		const response = await testFetch('http://example.com/api/auth/methods');
		expect(response.status).toBe(301);
		expect(response.headers.get('Location')).toBe('https://example.com/api/auth/methods');
		expect(response.headers.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains');
	});

	it('redirects a non-local http page request before serving assets', async () => {
		const response = await testFetch('http://example.com/portal/');
		expect(response.status).toBe(301);
		expect(response.headers.get('Location')).toBe('https://example.com/portal/');
	});

	it('serves https normally', async () => {
		const response = await testFetch('https://example.com/api/auth/methods');
		expect(response.status).toBe(200);
	});

	it('leaves local development http alone', async () => {
		const response = await testFetch('http://localhost:8787/api/auth/methods');
		expect(response.status).toBe(200);
	});
});
