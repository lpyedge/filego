import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import apiDoc from '../../docs/API.md?raw';
import { resetStorage, setupTestEnvironment, testFetch, TEST_ORIGIN } from '../utils/test-setup';
const ROW = /^\| \d+[a-z]* \| (GET|HEAD|POST|PUT|PATCH|DELETE) \| `(\/api\/admin[^`]*)` \| [^|]*\| ([^|]*)\|/gm;
const rows = [...apiDoc.matchAll(ROW)]
	.filter((m) => !m[2].includes('…') && !m[3].includes('[removed]'))
	.map((m) => ({ method: m[1], path: m[2] }));
describe('admin routes refuse requests without a session', () => {
	beforeAll(async () => {
		await resetStorage();
	});
	beforeEach(async () => {
		await setupTestEnvironment();
	});
	it('has rows', () => expect(rows.length).toBeGreaterThan(20));
	for (const r of rows) {
		it(`${r.method} ${r.path} -> 401`, async () => {
			const url = `${TEST_ORIGIN}${r.path.replace(/\{uuid\}/g, '00000000-0000-4000-8000-000000000000').replace(/\{[^}]+\}/g, 'fake-id')}`;
			const res = await testFetch(url, {
				method: r.method,
				headers: { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' },
				body: ['GET', 'HEAD', 'DELETE'].includes(r.method) ? undefined : '{}',
			});
			await res.text();
			expect(res.status, `${r.method} ${r.path}`).toBe(401);
		});
	}
});
