import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { routes } from './routes';
import { resetStorage, setupTestEnvironment, testFetch, TEST_ORIGIN } from '../utils/test-setup';

describe('route contract', () => {
	beforeAll(async () => {
		await resetStorage();
	});

	beforeEach(async () => {
		await setupTestEnvironment();
	});

	it('covers the current routes', () => {
		expect(routes.length).toBeGreaterThan(25);
	});

	for (const [method, path] of routes) {
		it(`${method} ${path} exists`, async () => {
			const url = `${TEST_ORIGIN}${path.replace(/\{uuid\}/g, '00000000-0000-4000-8000-000000000000').replace(/\{[^}]+\}/g, 'fake-id')}`;
			const response = await testFetch(url, {
				method,
				headers: { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' },
				body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : '{}',
			});
			const body = (await response.json().catch(() => ({}))) as { code?: string };
			expect(body.code === 'NOT_FOUND' && response.status === 404, `${method} ${path} is not routed`).toBe(false);
		});
	}

	const RETIRED: [string, string][] = [
		['POST', '/api/chest'],
		['GET', '/api/config'],
		['POST', '/api/admin/storages/default'],
		['GET', '/api/retrieve/ABC123'],
		['POST', '/api/chest/00000000-0000-4000-8000-000000000000/upload'],
	];
	for (const [method, path] of RETIRED) {
		it(`${method} ${path} is retired and answers 404`, async () => {
			const response = await testFetch(`${TEST_ORIGIN}${path}`, {
				method,
				headers: { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' },
				body: method === 'POST' ? '{}' : undefined,
			});
			expect(response.status).toBe(404);
			expect(((await response.json()) as { code?: string }).code).toBe('NOT_FOUND');
		});
	}

	it('does not accept the retired query-string token on download', async () => {
		const byQueryToken = await testFetch(`${TEST_ORIGIN}/api/download/00000000-0000-4000-8000-000000000000?token=abc`);
		expect(byQueryToken.status).toBe(401);
		await byQueryToken.text();
	});
});
