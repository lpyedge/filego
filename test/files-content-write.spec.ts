import { describe, it, expect, beforeEach } from 'vitest';
import { ensureTestR2Provider, ownerSignIn, setupTestEnvironment, testFetch, TEST_ORIGIN, userBucket } from './utils/test-setup';

type Owner = Awaited<ReturnType<typeof ownerSignIn>>;

async function admin(owner: Owner, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
	const method = init.method ?? 'GET';
	const headers: Record<string, string> = { Origin: TEST_ORIGIN, Cookie: owner.cookie };
	if (method !== 'GET' && method !== 'HEAD') {
		headers['X-FileGo-CSRF'] = owner.csrfToken;
		headers['Content-Type'] = 'application/json';
	}
	return testFetch(`${TEST_ORIGIN}${path}`, {
		method,
		headers,
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	});
}

async function seed(path: string, content: string, mimeType = 'text/plain'): Promise<void> {
	await userBucket().put(`mounts/r2/${path}`, content, { httpMetadata: { contentType: mimeType } });
}

async function listVersion(owner: Owner, path: string): Promise<string> {
	const response = await admin(owner, `/api/admin/files?storageId=r2&path=${encodeURIComponent(path.split('/').slice(0, -1).join('/'))}`);
	expect(response.status).toBe(200);
	const data = (await response.json()) as any;
	const name = path.split('/').pop() as string;
	const entry = data.entries.find((e: any) => e.name === name);
	expect(entry?.version).toBeTruthy();
	return entry.version as string;
}

describe('managed file text save (PUT /api/admin/files/content)', () => {
	beforeEach(setupTestEnvironment);

	it('requires the Owner and CSRF', async () => {
		const anonymous = await testFetch(`${TEST_ORIGIN}/api/admin/files/content`, {
			method: 'PUT',
			headers: { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' },
			body: JSON.stringify({ storageId: 'r2', path: 'a.txt', expectedVersion: '"x"', content: 'hi' }),
		});
		expect(anonymous.status).toBe(401);

		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		const noCsrf = await testFetch(`${TEST_ORIGIN}/api/admin/files/content`, {
			method: 'PUT',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'Content-Type': 'application/json' },
			body: JSON.stringify({ storageId: 'r2', path: 'a.txt', expectedVersion: '"x"', content: 'hi' }),
		});
		expect(noCsrf.status).toBe(403);
		expect(((await noCsrf.json()) as any).code).toBe('CSRF_REJECTED');
	});

	it('overwrites text only while it is still the expected version', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('note.txt', 'original');

		const version = await listVersion(owner, 'note.txt');
		const saved = await admin(owner, '/api/admin/files/content', {
			method: 'PUT',
			body: { storageId: 'r2', path: 'note.txt', expectedVersion: version, content: 'edited content' },
		});
		expect(saved.status).toBe(200);
		const data = (await saved.json()) as any;
		expect(typeof data.version).toBe('string');
		expect(data.version).not.toBe(version);
		expect(data.size).toBe(new TextEncoder().encode('edited content').length);
		expect(await (await userBucket().get('mounts/r2/note.txt'))!.text()).toBe('edited content');
		// The content type is preserved, so the preview still renders as text
		expect((await userBucket().head('mounts/r2/note.txt'))?.httpMetadata?.contentType).toBe('text/plain');

		// The stale version no longer matches: nothing is overwritten
		const stale = await admin(owner, '/api/admin/files/content', {
			method: 'PUT',
			body: { storageId: 'r2', path: 'note.txt', expectedVersion: version, content: 'lost update' },
		});
		expect(stale.status).toBe(409);
		expect(((await stale.json()) as any).code).toBe('FILE_VERSION_CHANGED');
		expect(await (await userBucket().get('mounts/r2/note.txt'))!.text()).toBe('edited content');

		// Saving again with the fresh version works
		const again = await admin(owner, '/api/admin/files/content', {
			method: 'PUT',
			body: { storageId: 'r2', path: 'note.txt', expectedVersion: data.version, content: 'second edit' },
		});
		expect(again.status).toBe(200);
		expect(await (await userBucket().get('mounts/r2/note.txt'))!.text()).toBe('second edit');
	});

	it('validates the target and bounds the body at 10 MiB', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('note.txt', 'original');
		await admin(owner, '/api/admin/files/mkdir', { method: 'POST', body: { storageId: 'r2', path: 'Docs' } });
		const version = await listVersion(owner, 'note.txt');

		const missingVersion = await admin(owner, '/api/admin/files/content', {
			method: 'PUT',
			body: { storageId: 'r2', path: 'note.txt', content: 'hi' },
		});
		expect(missingVersion.status).toBe(400);

		const directory = await admin(owner, '/api/admin/files/content', {
			method: 'PUT',
			body: { storageId: 'r2', path: 'Docs', expectedVersion: version, content: 'hi' },
		});
		expect(directory.status).toBe(400);

		const missing = await admin(owner, '/api/admin/files/content', {
			method: 'PUT',
			body: { storageId: 'r2', path: 'absent.txt', expectedVersion: '"none"', content: 'hi' },
		});
		expect(missing.status).toBe(404);

		// Past the old 1 MiB ceiling but inside the new one: saves fine
		const twoMb = await admin(owner, '/api/admin/files/content', {
			method: 'PUT',
			body: { storageId: 'r2', path: 'note.txt', expectedVersion: version, content: 'x'.repeat(2 * 1024 * 1024) },
		});
		expect(twoMb.status).toBe(200);
		expect(((await twoMb.json()) as any).size).toBe(2 * 1024 * 1024);

		const tooLarge = await admin(owner, '/api/admin/files/content', {
			method: 'PUT',
			body: { storageId: 'r2', path: 'note.txt', expectedVersion: version, content: 'x'.repeat(6 * 1024 * 1024) },
		});
		expect(tooLarge.status).toBe(413);
		expect(((await tooLarge.json()) as any).code).toBe('PAYLOAD_TOO_LARGE');
		expect(await (await userBucket().get('mounts/r2/note.txt'))!.text()).toHaveLength(2 * 1024 * 1024);
	});

	it('writes raw bytes from contentBase64 and keeps the version guard', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('gbk.txt', 'original');
		const version = await listVersion(owner, 'gbk.txt');
		// "你好" in GBK: not valid UTF-8, so it could not travel as a JSON string
		const gbk = Uint8Array.from([0xc4, 0xe3, 0xba, 0xc3]);
		const saved = await admin(owner, '/api/admin/files/content', {
			method: 'PUT',
			body: { storageId: 'r2', path: 'gbk.txt', expectedVersion: version, contentBase64: btoa(String.fromCharCode(...gbk)) },
		});
		expect(saved.status).toBe(200);
		expect(((await saved.json()) as any).size).toBe(4);
		expect(new Uint8Array(await (await userBucket().get('mounts/r2/gbk.txt'))!.arrayBuffer())).toEqual(gbk);

		const stale = await admin(owner, '/api/admin/files/content', {
			method: 'PUT',
			body: { storageId: 'r2', path: 'gbk.txt', expectedVersion: version, contentBase64: btoa('x') },
		});
		expect(stale.status).toBe(409);
	});

	it('rejects ambiguous, malformed and oversized byte bodies', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('note.txt', 'original');
		const version = await listVersion(owner, 'note.txt');
		const put = (extra: Record<string, unknown>) =>
			admin(owner, '/api/admin/files/content', {
				method: 'PUT',
				body: { storageId: 'r2', path: 'note.txt', expectedVersion: version, ...extra },
			});

		expect((await put({ content: 'a', contentBase64: 'YQ==' })).status).toBe(400);
		expect((await put({})).status).toBe(400);
		expect((await put({ contentBase64: '***not base64***' })).status).toBe(400);
		expect((await put({ contentBase64: btoa('x'.repeat(6 * 1024 * 1024)) })).status).toBe(413);
		expect(await (await userBucket().get('mounts/r2/note.txt'))!.text()).toBe('original');
	});
});
