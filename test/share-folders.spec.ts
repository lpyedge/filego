import { describe, it, expect, beforeEach } from 'vitest';
import { ensureTestR2Provider, ownerSignIn, setupTestEnvironment, testFetch, TEST_ORIGIN, userBucket } from './utils/test-setup';

/**
 * Folder-preserving shares. Temporary uploads may carry relative paths (plans/note.txt) so a
 * dropped folder keeps its structure; files and folders dragged from My Files are live path references
 * that become unavailable when their path disappears, and the retrieval page marks them instead of hiding them.
 */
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

async function startSession(owner: Owner): Promise<{ sessionId: string; uploadToken: string }> {
	const response = await admin(owner, '/api/upload-sessions', { method: 'POST', body: {} });
	expect(response.status).toBe(200);
	return (await response.json()) as any;
}

async function uploadTo(
	uploadToken: string,
	sessionId: string,
	files: Array<{ name: string; content: string }>,
): Promise<Array<{ fileId: string; filename: string }>> {
	const formData = new FormData();
	for (const file of files) formData.append('files', new File([file.content], file.name, { type: 'text/plain' }));
	const response = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${sessionId}/files`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${uploadToken}` },
		body: formData,
	});
	expect(response.status).toBe(200);
	return ((await response.json()) as any).uploadedFiles;
}

async function complete(uploadToken: string, sessionId: string, fileIds: string[], extra?: Record<string, unknown>): Promise<Response> {
	return testFetch(`${TEST_ORIGIN}/api/upload-sessions/${sessionId}/complete`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ fileIds, validityDays: 7, ...extra }),
	});
}

async function retrieve(code: string): Promise<any> {
	const response = await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ code }),
	});
	expect(response.status).toBe(200);
	return response.json();
}

describe('folder-preserving shares', () => {
	beforeEach(setupTestEnvironment);

	it('keeps relative paths of temporary uploads and serves them by path', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		const { sessionId, uploadToken } = await startSession(owner);
		const uploaded = await uploadTo(uploadToken, sessionId, [
			{ name: 'plans/note.txt', content: 'quarterly notes' },
			{ name: 'plans/todo.txt', content: 'buy milk' },
			{ name: 'top.txt', content: 'top level' },
		]);
		expect(uploaded.map((f) => f.filename).sort()).toEqual(['plans/note.txt', 'plans/todo.txt', 'top.txt']);

		const done = await complete(
			uploadToken,
			sessionId,
			uploaded.map((f) => f.fileId),
		);
		expect(done.status).toBe(200);
		const { retrievalCode } = (await done.json()) as any;

		const listed: any = (await retrieve(retrievalCode)).files;
		expect(listed.map((f: any) => f.filename).sort()).toEqual(['plans/note.txt', 'plans/todo.txt', 'top.txt']);
		expect(listed.every((f: any) => f.alive === undefined)).toBe(true);

		// Downloads keep working and never leak the managed layout (these bytes are session-owned)
		const fileId = listed.find((f: any) => f.filename === 'plans/note.txt').fileId;
		const chestToken = (
			(await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code: retrievalCode }),
			}).then((response) => response.json())) as any
		).chestToken;
		const authorized = await testFetch(`${TEST_ORIGIN}/api/download/authorize`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${chestToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ fileId }),
		});
		expect(authorized.status).toBe(200);
		const cookie = (authorized.headers.get('set-cookie') ?? '').split(';')[0];
		const download = await testFetch(`${TEST_ORIGIN}/api/download/${fileId}`, { headers: { Cookie: cookie } });
		expect(download.status).toBe(200);
		expect(await download.text()).toBe('quarterly notes');
		expect(download.headers.get('content-disposition')).toContain('attachment;');
	});

	it('rejects escaping or absolute paths at intake', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		const { sessionId, uploadToken } = await startSession(owner);
		for (const name of ['../evil.txt', '/abs.txt', 'a//b.txt', 'a/', '\\windows.txt', '../..']) {
			const formData = new FormData();
			formData.append('files', new File(['x'], name, { type: 'text/plain' }));
			const response = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${sessionId}/files`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${uploadToken}` },
				body: formData,
			});
			expect(response.status, name).toBe(400);
		}
	});

	it('refuses folder paths for managed-files publishes', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		const created = await admin(owner, '/api/upload-sessions', {
			method: 'POST',
			body: { target: { kind: 'files', storageId: 'r2', directory: '' } },
		});
		expect(created.status).toBe(200);
		const { sessionId, uploadToken } = (await created.json()) as any;
		const uploaded = await uploadTo(uploadToken, sessionId, [{ name: 'plans/note.txt', content: 'x' }]);
		const done = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${sessionId}/complete`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ fileIds: uploaded.map((f) => f.fileId) }),
		});
		expect(done.status).toBe(400);
	});

	it('accepts directories as direct references without snapshotting children', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await userBucket().put('mounts/r2/shared/report.txt', 'x', { httpMetadata: { contentType: 'text/plain' } });
		const { sessionId, uploadToken } = await startSession(owner);
		const done = await complete(uploadToken, sessionId, [], {
			referencePaths: [{ storageId: 'r2', path: 'shared' }],
		});
		expect(done.status).toBe(200);
		const { retrievalCode } = (await done.json()) as { retrievalCode: string };
		const result = await retrieve(retrievalCode);
		expect(result.files).toHaveLength(1);
		expect(result.files[0].kind).toBe('directory');
	});

	it('mixes temporary uploads with managed-file references, and marks dead references', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await userBucket().put('mounts/r2/shared/report.txt', 'original numbers', {
			httpMetadata: { contentType: 'text/plain' },
		});
		await userBucket().put('mounts/r2/shared/deep/note.txt', 'deep note', {
			httpMetadata: { contentType: 'text/plain' },
		});

		const { sessionId, uploadToken } = await startSession(owner);
		const uploaded = await uploadTo(uploadToken, sessionId, [{ name: 'temp.txt', content: 'staged bytes' }]);
		const done = await complete(
			uploadToken,
			sessionId,
			uploaded.map((f) => f.fileId),
			{
				referencePaths: [
					{ storageId: 'r2', path: 'shared/report.txt', name: 'report.txt' },
					{ storageId: 'r2', path: 'shared/deep/note.txt', name: 'deep/note.txt' },
				],
			},
		);
		expect(done.status).toBe(200);
		const { retrievalCode } = (await done.json()) as any;

		let listed: any = (await retrieve(retrievalCode)).files;
		expect(listed.map((f: any) => f.filename).sort()).toEqual(['deep/note.txt', 'report.txt', 'temp.txt']);
		expect(listed.every((f: any) => f.alive === undefined || f.alive === true)).toBe(true);

		// Deleting the original kills the reference: the page still lists it, flagged, without download
		await userBucket().delete('mounts/r2/shared/report.txt');
		listed = (await retrieve(retrievalCode)).files as any;
		expect(listed).toHaveLength(3);
		const dead = listed.find((f: any) => f.filename === 'report.txt');
		expect(dead.alive).toBe(false);
		const live = listed.filter((f: any) => f.alive !== false);
		expect(live.map((f: any) => f.filename).sort()).toEqual(['deep/note.txt', 'temp.txt']);

		const chestToken = (
			(await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code: retrievalCode }),
			}).then((response) => response.json())) as any
		).chestToken;
		const denied = await testFetch(`${TEST_ORIGIN}/api/download/authorize`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${chestToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ fileId: dead.fileId }),
		});
		expect(denied.status).toBe(404);

		// Revoking the share removes the manifest but never touches the managed originals
		const revoked = await admin(owner, `/api/admin/shares/${sessionId}`, { method: 'DELETE' });
		expect(revoked.status).toBe(200);
		expect(await userBucket().get('mounts/r2/shared/deep/note.txt')).not.toBeNull();
	});
});
