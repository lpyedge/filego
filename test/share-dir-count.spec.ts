import { describe, it, expect, beforeEach } from 'vitest';
import { ensureTestR2Provider, ownerSignIn, setupTestEnvironment, testFetch, TEST_ORIGIN, userBucket } from './utils/test-setup';

// Reproduces LLJWXMUT: a reference share of a subdirectory holding two non-empty
// files must not list as "1 item(s) · 0 Bytes". Directories are live folders:
// the share summary counts them separately so the UI can show "1 folder"
// instead of a misleading zero-byte file count.
async function admin(owner: Awaited<ReturnType<typeof ownerSignIn>>, path: string, init: { method?: string; body?: unknown } = {}) {
	const method = init.method ?? 'GET';
	const headers: Record<string, string> = { Origin: TEST_ORIGIN, Cookie: owner.cookie };
	if (method !== 'GET' && method !== 'HEAD') {
		headers['X-FileGo-CSRF'] = owner.csrfToken;
		headers['Content-Type'] = 'application/json';
	}
	return testFetch(`${TEST_ORIGIN}${path}`, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
}

describe('directory reference share counts (LLJWXMUT)', () => {
	beforeEach(setupTestEnvironment);

	it('lists a subdirectory share as folders, not 1 item 0 Bytes, and retrieval still lists both files', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await userBucket().put('mounts/r2/Docs/a.txt', 'hello1', { httpMetadata: { contentType: 'text/plain' } });
		await userBucket().put('mounts/r2/Docs/b.txt', 'hello22', { httpMetadata: { contentType: 'text/plain' } });

		const created = await admin(owner, '/api/admin/files/share', { method: 'POST', body: { storageId: 'r2', paths: ['Docs'] } });
		expect(created.status).toBe(200);
		const { retrievalCode, files } = (await created.json()) as { retrievalCode: string; files: Array<{ fileId: string }> };
		const rootId = files[0].fileId;

		const listed = await admin(owner, '/api/admin/shares');
		expect(listed.status).toBe(200);
		const data = (await listed.json()) as {
			shares: Array<{ retrievalCode: string; fileCount: number; dirCount: number; totalSize: number }>;
		};
		const row = data.shares.find((s) => s.retrievalCode === retrievalCode);
		expect(row).toBeDefined();
		// The top level is one live folder, not one zero-byte file.
		expect(row!.dirCount).toBe(1);
		expect(row!.fileCount).toBe(0);
		expect(row!.totalSize).toBe(0);

		// The live folder listing now carries display metadata; dirs show it too.
		const childrenRes = await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ code: retrievalCode, folder: { rootId, path: '' } }),
		});
		expect(childrenRes.status).toBe(200);
		const children = (
			(await childrenRes.json()) as { files: Array<{ kind?: string; size: number; modifiedAt?: string | null; filename: string }> }
		).files;
		expect(children).toHaveLength(2);
		for (const child of children) {
			expect(typeof child.modifiedAt).toBe('string');
		}
	});

	it('lists marker-backed subdirectories with their dates (shared RowBody data)', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		// Explicit mkdir writes a directory marker, so the listing can report its date.
		const mk = await admin(owner, '/api/admin/files/mkdir', { method: 'POST', body: { storageId: 'r2', path: 'Docs/sub' } });
		expect(mk.status).toBe(200);
		await userBucket().put('mounts/r2/Docs/sub/note.txt', 'hello', { httpMetadata: { contentType: 'text/plain' } });

		const listed = await testFetch(`${TEST_ORIGIN}/api/admin/files?storageId=r2&path=Docs`, {
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie },
		});
		expect(listed.status).toBe(200);
		const entries = ((await listed.json()) as { entries: Array<{ kind: string; name: string; modifiedAt?: string }> }).entries;
		const sub = entries.find((e) => e.kind === 'directory' && e.name === 'sub');
		expect(sub).toBeDefined();
		expect(typeof sub!.modifiedAt).toBe('string');
	});
});
