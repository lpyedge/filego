import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { routes } from './routes';
import { resetStorage, setupTestEnvironment, testFetch, TEST_ORIGIN } from '../utils/test-setup';
const rows = routes.filter(([, path]) => path.startsWith('/api/admin'));
describe('admin routes refuse requests without a session', () => {
	beforeAll(async () => {
		await resetStorage();
	});
	beforeEach(async () => {
		await setupTestEnvironment();
	});
	it('has rows', () => expect(rows.length).toBeGreaterThan(20));
	for (const [method, path] of rows) {
		it(`${method} ${path} -> 401`, async () => {
			const url = `${TEST_ORIGIN}${path.replace(/\{uuid\}/g, '00000000-0000-4000-8000-000000000000').replace(/\{[^}]+\}/g, 'fake-id')}`;
			const res = await testFetch(url, {
				method,
				headers: { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' },
				body: ['GET', 'HEAD', 'DELETE'].includes(method) ? undefined : '{}',
			});
			await res.text();
			expect(res.status, `${method} ${path}`).toBe(401);
		});
	}
});
