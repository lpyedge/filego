import { describe, it, expect, beforeEach } from 'vitest';
import { ensureTestR2Provider, ownerSignIn, setupTestEnvironment, testFetch, TEST_ORIGIN, userBucket } from './utils/test-setup';

type Owner = Awaited<ReturnType<typeof ownerSignIn>>;

async function rename(owner: Owner, body: unknown, auth: 'full' | 'no-csrf' | 'none' = 'full'): Promise<Response> {
	const headers: Record<string, string> = { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' };
	if (auth !== 'none') {
		headers.Cookie = owner.cookie;
		if (auth === 'full') headers['X-FileGo-CSRF'] = owner.csrfToken;
	}
	return testFetch(`${TEST_ORIGIN}/api/admin/files/rename`, { method: 'POST', headers, body: JSON.stringify(body) });
}

async function stat(owner: Owner, path: string): Promise<Response> {
	return testFetch(`${TEST_ORIGIN}/api/admin/files/stat?storageId=r2&path=${encodeURIComponent(path)}`, {
		headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie },
	});
}

// The stat endpoint answers 200 with {entry: null} when the path is missing.
async function statEntry(owner: Owner, path: string): Promise<any | null> {
	const response = await stat(owner, path);
	expect(response.status).toBe(200);
	return ((await response.json()) as any).entry;
}

describe('POST /api/admin/files/rename', () => {
	beforeEach(async () => {
		await setupTestEnvironment();
	});

	it('needs the Owner and the CSRF token', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		expect((await rename(owner, { storageId: 'r2', source: 'a.txt', name: 'b.txt' }, 'none')).status).toBe(401);
		expect((await rename(owner, { storageId: 'r2', source: 'a.txt', name: 'b.txt' }, 'no-csrf')).status).toBe(403);
	});

	it('renames a file within its folder and keeps its bytes', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await userBucket().put('mounts/r2/a.txt', 'hello', { httpMetadata: { contentType: 'text/plain' } });

		const response = await rename(owner, { storageId: 'r2', source: 'a.txt', name: 'b.txt' });
		expect(response.status).toBe(200);
		expect(((await response.json()) as any).path).toBe('b.txt');

		expect(await statEntry(owner, 'a.txt')).toBeNull();
		const renamed = await statEntry(owner, 'b.txt');
		expect(renamed?.name).toBe('b.txt');
		expect(
			await userBucket()
				.get('mounts/r2/b.txt')
				?.then((object) => object?.text()),
		).toBe('hello');
	});

	it('renames inside a subdirectory without touching the parent', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await userBucket().put('mounts/r2/docs/a.txt', 'nested', { httpMetadata: { contentType: 'text/plain' } });

		const response = await rename(owner, { storageId: 'r2', source: 'docs/a.txt', name: 'b.txt' });
		expect(response.status).toBe(200);
		expect(((await response.json()) as any).path).toBe('docs/b.txt');
		expect(await statEntry(owner, 'docs/a.txt')).toBeNull();
		expect((await statEntry(owner, 'docs/b.txt'))?.name).toBe('b.txt');
	});

	it('renaming to the current name is a no-op', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await userBucket().put('mounts/r2/a.txt', 'hello', { httpMetadata: { contentType: 'text/plain' } });

		const response = await rename(owner, { storageId: 'r2', source: 'a.txt', name: 'a.txt' });
		expect(response.status).toBe(200);
		expect(((await response.json()) as any).path).toBe('a.txt');
		expect((await stat(owner, 'a.txt')).status).toBe(200);
	});

	it('never overwrites: an existing name is 409', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await userBucket().put('mounts/r2/a.txt', 'aaa', { httpMetadata: { contentType: 'text/plain' } });
		await userBucket().put('mounts/r2/b.txt', 'bbb', { httpMetadata: { contentType: 'text/plain' } });

		const response = await rename(owner, { storageId: 'r2', source: 'a.txt', name: 'b.txt' });
		expect(response.status).toBe(409);
		expect(((await response.json()) as any).code).toBe('PATH_CONFLICT');
		// Neither side changed
		expect((await statEntry(owner, 'a.txt'))?.name).toBe('a.txt');
		expect(
			await userBucket()
				.get('mounts/r2/b.txt')
				?.then((object) => object?.text()),
		).toBe('bbb');
	});

	it('rejects bad names, missing sources and unknown providers', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await userBucket().put('mounts/r2/a.txt', 'hello', { httpMetadata: { contentType: 'text/plain' } });

		for (const name of ['..', 'a/b', '']) {
			const response = await rename(owner, { storageId: 'r2', source: 'a.txt', name });
			expect(response.status).toBe(400);
		}
		expect((await rename(owner, { storageId: 'r2', source: 'missing.txt', name: 'b.txt' })).status).toBe(404);
		expect((await rename(owner, { storageId: 'nope', source: 'a.txt', name: 'b.txt' })).status).toBe(404);
	});

	it('renames a directory where the provider moves it natively, else 422', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await userBucket().put('mounts/r2/docs/a.txt', 'nested', { httpMetadata: { contentType: 'text/plain' } });

		const response = await rename(owner, { storageId: 'r2', source: 'docs', name: 'papers' });
		if (response.status === 200) {
			expect(await statEntry(owner, 'docs')).toBeNull();
			expect((await statEntry(owner, 'papers/a.txt'))?.name).toBe('a.txt');
		} else {
			expect(response.status).toBe(422);
			expect(((await response.json()) as any).code).toBe('CAPABILITY_NOT_SUPPORTED');
		}
	});
});
