import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { ensureTestR2Provider, ownerSignIn, setupTestEnvironment, testFetch, TEST_ORIGIN, userBucket } from './utils/test-setup';
import { cleanupExpired } from '../src/worker/maintenance/cleanup';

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

async function seed(path: string, content: string | Uint8Array, mimeType = 'text/plain'): Promise<void> {
	await userBucket().put(`mounts/r2/${path}`, content, { httpMetadata: { contentType: mimeType } });
}

async function filesSession(owner: Owner, directory = ''): Promise<{ sessionId: string; uploadToken: string }> {
	const response = await testFetch(`${TEST_ORIGIN}/api/upload-sessions`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken },
		body: JSON.stringify({ target: { kind: 'files', storageId: 'r2', directory } }),
	});
	expect(response.status).toBe(200);
	return (await response.json()) as { sessionId: string; uploadToken: string };
}

async function uploadSmallResponse(session: { sessionId: string; uploadToken: string }, name: string, content: string): Promise<Response> {
	const form = new FormData();
	form.append('files', new File([content], name, { type: 'text/plain' }));
	return testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/files`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${session.uploadToken}` },
		body: form,
	});
}

async function uploadSmall(session: { sessionId: string; uploadToken: string }, name: string, content: string): Promise<string> {
	const uploaded = await uploadSmallResponse(session, name, content);
	expect(uploaded.status).toBe(200);
	return (((await uploaded.json()) as any).uploadedFiles[0] as any).fileId;
}

async function completeFiles(session: { sessionId: string; uploadToken: string }, fileIds: string[]): Promise<Response> {
	return testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/complete`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ fileIds }),
	});
}

describe('managed files (My Files)', () => {
	beforeEach(setupTestEnvironment);

	it('requires the Owner for storages and files, and CSRF for writes', async () => {
		const anonymous = await testFetch(`${TEST_ORIGIN}/api/admin/storages`);
		expect(anonymous.status).toBe(401);
		await anonymous.text();

		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		const noCsrf = await testFetch(`${TEST_ORIGIN}/api/admin/files/mkdir`, {
			method: 'POST',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: 'Docs' }),
		});
		expect(noCsrf.status).toBe(403);
		expect(((await noCsrf.json()) as any).code).toBe('CSRF_REJECTED');

		const storages = await admin(owner, '/api/admin/storages');
		expect(storages.status).toBe(200);
		const data = (await storages.json()) as any;
		expect(data.storages).toHaveLength(1);
		expect(data.storages[0]).toMatchObject({ id: 'r2', type: 'r2', readOnly: false });
		expect(data.storages[0].capabilities).toMatchObject({ writable: true, rangeRead: true, multipartUpload: true, nativeMove: false });
		// The only credential word allowed in the listing is the boolean hasCredentials flag
		// (never a value); everything else with secret/credential in it is a leak.
		for (const storage of data.storages) {
			expect(typeof storage.hasCredentials).toBe('boolean');
			const { hasCredentials, ...redacted } = storage;
			expect(JSON.stringify(redacted)).not.toMatch(/secret|credential/i);
		}
	});

	it('creates directories and lists one bounded page with files and directories apart', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		const mkdir = await admin(owner, '/api/admin/files/mkdir', { method: 'POST', body: { storageId: 'r2', path: 'Documents' } });
		expect(mkdir.status).toBe(200);
		const again = await admin(owner, '/api/admin/files/mkdir', { method: 'POST', body: { storageId: 'r2', path: 'Documents' } });
		expect(again.status).toBe(200);

		await seed('Documents/report.txt', 'hello');
		await seed('top.txt', 'top');
		const root = (await (await admin(owner, '/api/admin/files?storageId=r2&path=')).json()) as any;
		expect(root.entries.map((e: any) => [e.name, e.kind])).toEqual([
			['Documents', 'directory'],
			['top.txt', 'file'],
		]);
		const docs = (await (await admin(owner, '/api/admin/files?storageId=r2&path=Documents')).json()) as any;
		expect(docs.entries).toHaveLength(1);
		expect(docs.entries[0]).toMatchObject({ path: 'Documents/report.txt', size: 5 });
		expect(typeof docs.entries[0].version).toBe('string');

		const missing = await admin(owner, '/api/admin/files?storageId=r2&path=Nope');
		expect(missing.status).toBe(404);
	});

	it('refuses path traversal and paths into internal key ranges', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		for (const path of ['../auth', 'a/../../sessions', '/etc', 'a//b']) {
			const response = await admin(owner, `/api/admin/files?storageId=r2&path=${encodeURIComponent(path)}`);
			expect(response.status).toBe(400);
			expect(((await response.json()) as any).code).toBe('INVALID_PATH');
		}
		const badStorage = await admin(owner, '/api/admin/files?storageId=..%2Fauth&path=');
		expect(badStorage.status).toBe(400);
	});

	it('publishes a small upload as a permanent file, idempotently, with no retrieval code', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await admin(owner, '/api/admin/files/mkdir', { method: 'POST', body: { storageId: 'r2', path: 'Documents' } });
		const session = await filesSession(owner, 'Documents');
		const fileId = await uploadSmall(session, 'report.txt', 'permanent content');
		const done = await completeFiles(session, [fileId]);
		expect(done.status).toBe(200);
		const body = (await done.json()) as any;
		expect(body).toMatchObject({ published: true, storageId: 'r2', directory: 'Documents' });
		expect(body.files).toEqual([{ path: 'Documents/report.txt', size: 17 }]);
		expect(body.retrievalCode).toBeUndefined();

		// The staged object is gone and the managed object holds the bytes
		expect(await env.R2_STORAGE.head(`${session.sessionId}/${fileId}`)).toBeNull();
		expect(await (await userBucket().get('mounts/r2/Documents/report.txt'))!.text()).toBe('permanent content');
		const record = JSON.parse(await (await env.R2_STORAGE.get(`sessions/${session.sessionId}`))!.text());
		expect(record.status).toBe('PUBLISHED');
		expect(record.target).toMatchObject({ kind: 'files', storageId: 'r2', directory: 'Documents' });
		expect(record.target).not.toHaveProperty('fingerprint');

		// Repeating Complete returns the same result instead of publishing twice
		const repeat = await completeFiles(session, [fileId]);
		expect(repeat.status).toBe(200);
		expect(((await repeat.json()) as any).files).toEqual([{ path: 'Documents/report.txt', size: 17 }]);

		// Cancelling afterwards cannot remove the published file
		await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/cancel`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${session.uploadToken}` },
		});
		expect(await userBucket().head('mounts/r2/Documents/report.txt')).not.toBeNull();
	});

	it('refuses to publish over a different existing file and leaves the session open', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('report.txt', 'original');
		const session = await filesSession(owner);
		const done = await uploadSmallResponse(session, 'report.txt', 'replacement!');
		expect(done.status).toBe(409);
		expect(((await done.json()) as any).code).toBe('PATH_CONFLICT');
		expect(await (await userBucket().get('mounts/r2/report.txt'))!.text()).toBe('original');
		const record = JSON.parse(await (await env.R2_STORAGE.get(`sessions/${session.sessionId}`))!.text());
		expect(record.status).toBe('OPEN');
	});

	it('refuses to publish a file whose name is an existing directory, and leaves the directory intact', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await admin(owner, '/api/admin/files/mkdir', { method: 'POST', body: { storageId: 'r2', path: 'Reports' } });
		const session = await filesSession(owner);
		const done = await uploadSmallResponse(session, 'Reports', 'not a folder');
		expect(done.status).toBe(409);
		expect(((await done.json()) as any).code).toBe('PATH_CONFLICT');
		// No file object was written beside the directory marker, and the directory still lists
		expect(await userBucket().head('mounts/r2/Reports')).toBeNull();
		expect(await userBucket().head('mounts/r2/Reports/')).not.toBeNull();
		const listed = await admin(owner, '/api/admin/files?storageId=r2&path=');
		const entries = ((await listed.json()) as any).entries;
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ path: 'Reports', name: 'Reports', kind: 'directory' });
		expect(typeof entries[0].modifiedAt).toBe('string');
	});

	it('publishes a multipart upload byte for byte', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		const session = await filesSession(owner);
		const size = 3 * 1024 * 1024;
		const bytes = new Uint8Array(size);
		for (let i = 0; i < size; i++) bytes[i] = i % 251;
		const created = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/multipart/create`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${session.uploadToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ filename: 'big.bin', mimeType: 'application/octet-stream', fileSize: size }),
		});
		const { fileId, uploadId } = (await created.json()) as any;
		const part = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/multipart/${fileId}/parts/1`, {
			method: 'PUT',
			headers: { Authorization: `Bearer ${uploadId}`, 'Content-Type': 'application/octet-stream' },
			body: bytes,
		});
		const { etag } = (await part.json()) as any;
		const completed = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/multipart/${fileId}/complete`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${uploadId}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ parts: [{ partNumber: 1, etag }] }),
		});
		expect(completed.status).toBe(200);
		const done = await completeFiles(session, [fileId]);
		expect(done.status).toBe(200);
		const stored = await userBucket().get('mounts/r2/big.bin');
		expect(stored!.size).toBe(size);
		const storedBytes = new Uint8Array(await stored!.arrayBuffer());
		expect(storedBytes[123456]).toBe(123456 % 251);
		expect(storedBytes[size - 1]).toBe((size - 1) % 251);
	});

	it('serves content with real Range semantics, HEAD and If-Range', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('data.txt', '0123456789');
		const get = (headers: Record<string, string> = {}, query = '') =>
			testFetch(`${TEST_ORIGIN}/api/admin/files/content?storageId=r2&path=data.txt${query}`, {
				headers: { Cookie: owner.cookie, ...headers },
			});

		const full = await get();
		expect(full.status).toBe(200);
		expect(await full.text()).toBe('0123456789');
		const etag = full.headers.get('ETag')!;

		const ranged = await get({ Range: 'bytes=2-5' });
		expect(ranged.status).toBe(206);
		expect(ranged.headers.get('Content-Range')).toBe('bytes 2-5/10');
		expect(await ranged.text()).toBe('2345');

		const suffix = await get({ Range: 'bytes=-3' });
		expect(await suffix.text()).toBe('789');
		const open = await get({ Range: 'bytes=8-' });
		expect(await open.text()).toBe('89');

		const unsatisfiable = await get({ Range: 'bytes=10-' });
		expect(unsatisfiable.status).toBe(416);
		expect(unsatisfiable.headers.get('Content-Range')).toBe('bytes */10');

		const multi = await get({ Range: 'bytes=0-1,3-4' });
		expect(multi.status).toBe(200);
		expect(await multi.text()).toBe('0123456789');

		const staleIfRange = await get({ Range: 'bytes=0-1', 'If-Range': '"stale"' });
		expect(staleIfRange.status).toBe(200);
		const freshIfRange = await get({ Range: 'bytes=0-1', 'If-Range': etag });
		expect(freshIfRange.status).toBe(206);

		const head = await testFetch(`${TEST_ORIGIN}/api/admin/files/content?storageId=r2&path=data.txt`, {
			method: 'HEAD',
			headers: { Cookie: owner.cookie },
		});
		expect(head.status).toBe(200);
		expect(head.headers.get('Content-Length')).toBe('10');
		expect(await head.text()).toBe('');

		// HTML is never previewed inline from this origin
		await seed('page.html', '<script>1</script>', 'text/html');
		const html = await testFetch(`${TEST_ORIGIN}/api/admin/files/content?storageId=r2&path=page.html&disposition=inline`, {
			headers: { Cookie: owner.cookie },
		});
		expect(html.headers.get('Content-Disposition')).toContain('attachment');
		await html.text();
	});

	it('deletes files with a version check and directories only when empty or recursive', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('Docs/a.txt', 'a');
		await seed('Docs/b.txt', 'b');
		await seed('solo.txt', 'solo');
		const list = (await (await admin(owner, '/api/admin/files?storageId=r2&path=')).json()) as any;
		const solo = list.entries.find((e: any) => e.name === 'solo.txt');

		const stale = await admin(owner, '/api/admin/files/delete', {
			method: 'POST',
			body: { storageId: 'r2', path: 'solo.txt', expectedVersion: '"not-the-version"' },
		});
		expect(stale.status).toBe(409);
		expect(((await stale.json()) as any).code).toBe('FILE_VERSION_CHANGED');

		const notEmpty = await admin(owner, '/api/admin/files/delete', { method: 'POST', body: { storageId: 'r2', path: 'Docs' } });
		expect(notEmpty.status).toBe(409);
		expect(((await notEmpty.json()) as any).code).toBe('DIRECTORY_NOT_EMPTY');

		const deleted = await admin(owner, '/api/admin/files/delete', {
			method: 'POST',
			body: { storageId: 'r2', path: 'solo.txt', expectedVersion: solo.version },
		});
		expect(deleted.status).toBe(200);
		expect(await userBucket().head('mounts/r2/solo.txt')).toBeNull();

		const recursive = await admin(owner, '/api/admin/files/delete', {
			method: 'POST',
			body: { storageId: 'r2', path: 'Docs', recursive: true },
		});
		expect(recursive.status).toBe(200);
		expect(((await recursive.json()) as any).removed).toBe(2);

		const root = await admin(owner, '/api/admin/files/delete', { method: 'POST', body: { storageId: 'r2', path: '' } });
		expect(root.status).toBe(400);
	});

	it('copies and moves single files without overwriting, without persisted operation records', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('a.txt', 'copy me');
		const operationId = '123e4567-e89b-42d3-a456-426614174000';
		const copy = await admin(owner, '/api/admin/files/copy', {
			method: 'POST',
			body: { storageId: 'r2', source: 'a.txt', target: 'b.txt', operationId },
		});
		expect(copy.status).toBe(200);
		expect(((await copy.json()) as any).state).toBe('done');
		expect(await (await userBucket().get('mounts/r2/b.txt'))!.text()).toBe('copy me');
		expect(await userBucket().head('mounts/r2/a.txt')).not.toBeNull();

		expect((await env.R2_STORAGE.list({ prefix: 'fileops/' })).objects).toHaveLength(0);

		const conflict = await admin(owner, '/api/admin/files/copy', {
			method: 'POST',
			body: { storageId: 'r2', source: 'a.txt', target: 'b.txt' },
		});
		expect(conflict.status).toBe(409);
		expect(((await conflict.json()) as any).code).toBe('PATH_CONFLICT');

		const move = await admin(owner, '/api/admin/files/move', {
			method: 'POST',
			body: { storageId: 'r2', source: 'a.txt', target: 'moved.txt' },
		});
		expect(move.status).toBe(202);
		const continuation = (await move.json()) as { operationId: string; cursor: string; stage: string };
		expect(continuation.stage).toBe('delete');
		expect(await userBucket().head('mounts/r2/a.txt')).not.toBeNull();
		expect(
			(
				await admin(owner, '/api/admin/files/move', {
					method: 'POST',
					body: {
						storageId: 'r2',
						source: 'a.txt',
						target: 'moved.txt',
						operationId: continuation.operationId,
						cursor: continuation.cursor,
					},
				})
			).status,
		).toBe(200);
		expect(await userBucket().head('mounts/r2/a.txt')).toBeNull();
		expect(await (await userBucket().get('mounts/r2/moved.txt'))!.text()).toBe('copy me');
	});

	it('runs a batch with per-item results', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('x.txt', 'x');
		await seed('y.txt', 'y');
		const response = await admin(owner, '/api/admin/files/batch', {
			method: 'POST',
			body: {
				storageId: 'r2',
				operations: [
					{ action: 'delete', path: 'x.txt' },
					{ action: 'mkdir', path: 'NewDir' },
					{ action: 'delete', path: 'missing.txt' },
				],
			},
		});
		expect(response.status).toBe(200);
		const { results } = (await response.json()) as any;
		expect(results.map((r: any) => r.ok)).toEqual([true, true, false]);
		expect(results[2].code).toBe('FILE_NOT_FOUND');
		expect(await userBucket().head('mounts/r2/y.txt')).not.toBeNull();
	});

	it('cleanup never removes managed files or file-operation records', async () => {
		await seed('keep.txt', 'keep');
		await env.R2_STORAGE.put('fileops/123e4567-e89b-42d3-a456-426614174000.json', '{}');
		await cleanupExpired(env.R2_STORAGE, Math.floor(Date.now() / 1000));
		expect(await (await userBucket().get('mounts/r2/keep.txt'))!.text()).toBe('keep');
		expect(await env.R2_STORAGE.head('fileops/123e4567-e89b-42d3-a456-426614174000.json')).not.toBeNull();
	});

	it('bundles a directory and an explicit file list as zips, and refuses bad scopes', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('Docs/a.txt', 'aaa');
		await seed('Docs/sub/b.txt', 'bbb');
		await seed('top.txt', 'top');
		const headers = {
			Origin: TEST_ORIGIN,
			Cookie: owner.cookie,
			'X-FileGo-CSRF': owner.csrfToken,
			'Content-Type': 'application/json',
		};
		const bundle = async (body: unknown): Promise<Response> => {
			const grant = await testFetch(`${TEST_ORIGIN}/api/admin/files/bundle/authorize`, {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
			});
			if (!grant.ok) return grant;
			const { url } = (await grant.json()) as { url: string };
			return testFetch(`${TEST_ORIGIN}${url}`, { headers: { Cookie: owner.cookie, Origin: TEST_ORIGIN } });
		};

		// Whole directory: paths stored relative to it, archive named after it
		const scoped = await bundle({ storageId: 'r2', dir: 'Docs' });
		expect(scoped.status).toBe(200);
		expect(scoped.headers.get('Content-Type')).toBe('application/zip');
		expect(scoped.headers.get('Content-Disposition')).toContain('Docs.zip');
		const scopedText = new TextDecoder().decode(new Uint8Array(await scoped.arrayBuffer()));
		expect(scopedText).toContain('a.txt');
		expect(scopedText).toContain('sub/b.txt');
		expect(scopedText).not.toContain('top.txt');

		// Explicit list with archive names, for reference groups without one directory
		const listed = await bundle({
			storageId: 'r2',
			files: [
				{ path: 'Docs/a.txt', name: 'renamed.txt' },
				{ path: 'top.txt', name: 'top.txt' },
			],
			filename: 'picked.zip',
		});
		expect(listed.status).toBe(200);
		expect(listed.headers.get('Content-Disposition')).toContain('picked.zip');
		const listedText = new TextDecoder().decode(new Uint8Array(await listed.arrayBuffer()));
		expect(listedText).toContain('renamed.txt');
		expect(listedText).toContain('top.txt');
		expect(listedText).not.toContain('sub/b.txt');

		// Guards: unknown storage, missing or file-as-dir, empty scope, malformed body
		expect((await bundle({ storageId: 'nope', dir: 'Docs' })).status).toBe(404);
		expect((await bundle({ storageId: 'r2', dir: 'missing' })).status).toBe(404);
		expect((await bundle({ storageId: 'r2', dir: 'top.txt' })).status).toBe(400);
		expect((await bundle({ storageId: 'r2' })).status).toBe(400);
		await seed('Empty/.keep', 'x');
		const removed = await admin(owner, '/api/admin/files/delete', { method: 'POST', body: { storageId: 'r2', path: 'Empty/.keep' } });
		expect(removed.status).toBe(200);
		expect((await bundle({ storageId: 'r2', dir: 'Empty' })).status).toBe(404);
		const malformed = await testFetch(`${TEST_ORIGIN}/api/admin/files/bundle/authorize`, {
			method: 'POST',
			headers,
			body: '{"dir":',
		});
		expect(malformed.status).toBe(400);
	});
});
