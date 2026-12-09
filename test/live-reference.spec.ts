import { describe, expect, it, vi } from 'vitest';
import type { FilePage, FileRead, RangeResult } from '../src/worker/files/model';
import type { FileDriver } from '../src/worker/files/model';
import { WebDavDriverImpl } from '../src/worker/webdav';
import { fetchDownload, ownerSignIn, setupTestEnvironment, testFetch, TEST_ORIGIN } from './utils/test-setup';

/**
 * Live references: storages without version-bound reads still share, following the current
 * bytes. A fake in-memory WebDAV gateway stands in for a NAS (no network in tests).
 */
type FakeFile = { content: string; mimeType: string };

const DAV_FILES = new Map<string, FakeFile>();

function entryOf(path: string) {
	const file = DAV_FILES.get(path);
	if (!file) return null;
	return {
		path,
		name: path.split('/').pop() as string,
		kind: 'file' as const,
		size: new TextEncoder().encode(file.content).byteLength,
		mimeType: file.mimeType,
	};
}

class FakeDav implements FileDriver {
	async list(path: string): Promise<FilePage> {
		const prefix = path === '' ? '' : `${path}/`;
		const entries = [...DAV_FILES.keys()]
			.filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
			.map((key) => entryOf(key))
			.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
		return { entries, cursor: null };
	}
	async stat(path: string) {
		if (path === '') return { path: '', name: '', kind: 'directory' as const };
		return entryOf(path);
	}
	async head(path: string) {
		return this.stat(path);
	}
	async read(path: string, _range: RangeResult): Promise<FileRead | null> {
		const file = DAV_FILES.get(path);
		if (!file) return null;
		const bytes = new TextEncoder().encode(file.content);
		return { body: new Blob([bytes]).stream(), size: bytes.byteLength, mimeType: file.mimeType };
	}
	async mkdir(_path: string): Promise<void> {
		throw new Error('not needed');
	}
	async removeFile(path: string): Promise<void> {
		DAV_FILES.delete(path);
	}
	async removeTree(_path: string, _keys: string[]): Promise<void> {
		throw new Error('not needed');
	}
	async listTreeKeys(_path: string): Promise<string[]> {
		return [];
	}
	async writeNew(path: string, body: ReadableStream | null, contentType?: string): Promise<{ size: number }> {
		const text = body ? await new Response(body).text() : '';
		DAV_FILES.set(path, { content: text, mimeType: contentType ?? 'application/octet-stream' });
		return { size: new TextEncoder().encode(text).byteLength };
	}
	async copyMove(): Promise<void> {
		throw new Error('not needed');
	}
}

// Route the real WebDAV driver's methods to the in-memory fake
const fakeDav = new FakeDav() as unknown as Record<string, (...args: unknown[]) => unknown>;
const davPrototype = WebDavDriverImpl.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
for (const name of Object.getOwnPropertyNames(FakeDav.prototype).filter((key) => key !== 'constructor')) {
	vi.spyOn(davPrototype, name).mockImplementation((...args) => fakeDav[name](...args));
}

async function useDavNas(owner: { cookie: string; csrfToken: string }): Promise<void> {
	const created = await testFetch(`${TEST_ORIGIN}/api/admin/storages`, {
		method: 'POST',
		headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
		body: JSON.stringify({
			id: 'nas',
			name: 'NAS',
			type: 'webdav',
			endpoint: 'https://nas.example.test/dav/',
			credentials: { USERNAME: 'u', PASSWORD: 'p' },
			readOnly: false,
			capabilities: { rangeRead: true },
		}),
	});
	expect(created.status).toBe(201);
}

async function filesTargetPublish(owner: { cookie: string; csrfToken: string }, filename: string, content: string): Promise<void> {
	const create = await testFetch(`${TEST_ORIGIN}/api/upload-sessions`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken },
		body: JSON.stringify({ target: { kind: 'files', storageId: 'nas', directory: '' } }),
	});
	expect(create.status).toBe(200);
	const session = (await create.json()) as { sessionId: string; uploadToken: string };
	const form = new FormData();
	form.append('files', new File([content], filename, { type: 'text/plain' }));
	const uploaded = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/files`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${session.uploadToken}` },
		body: form,
	});
	expect(uploaded.status).toBe(200);
	const { uploadedFiles } = (await uploaded.json()) as { uploadedFiles: { fileId: string }[] };
	const done = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/complete`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${session.uploadToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ fileIds: uploadedFiles.map((file) => file.fileId) }),
	});
	expect(done.status).toBe(200);
}

describe('live references on storages without version-bound reads', () => {
	it('completes a mixed share, serves current bytes, and marks dead files', async () => {
		await setupTestEnvironment();
		DAV_FILES.clear();
		const owner = await ownerSignIn();
		await useDavNas(owner);
		await filesTargetPublish(owner, 'doc.txt', 'version one');

		const session = (await (
			await testFetch(`${TEST_ORIGIN}/api/upload-sessions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken },
				body: JSON.stringify({}),
			})
		).json()) as { sessionId: string; uploadToken: string };
		const form = new FormData();
		form.append('textItems', JSON.stringify({ content: 'a note', filename: 'note.txt' }));
		const uploaded = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/files`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${session.uploadToken}` },
			body: form,
		});
		expect(uploaded.status).toBe(200);
		const { uploadedFiles } = (await uploaded.json()) as { uploadedFiles: { fileId: string }[] };
		const complete = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/complete`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${session.uploadToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({
				fileIds: uploadedFiles.map((file) => file.fileId),
				validityDays: 7,
				referencePaths: [{ storageId: 'nas', path: 'doc.txt', name: 'doc.txt' }],
			}),
		});
		expect(complete.status).toBe(200);
		const { retrievalCode } = (await complete.json()) as { retrievalCode: string };

		const retrieve = await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ code: retrievalCode }),
		});
		expect(retrieve.status).toBe(200);
		const chest = (await retrieve.json()) as { files: { fileId: string; filename: string; alive?: boolean }[]; chestToken: string };
		expect(chest.files.some((file) => file.filename === 'doc.txt' && file.alive !== false)).toBe(true);
		const doc = chest.files.find((file) => file.filename === 'doc.txt') as { fileId: string };
		expect(await (await fetchDownload(chest.chestToken, doc.fileId)).text()).toBe('version one');

		// Live means live: an update shows up in the same share
		DAV_FILES.set('doc.txt', { content: 'version two', mimeType: 'text/plain' });
		expect(await (await fetchDownload(chest.chestToken, doc.fileId)).text()).toBe('version two');

		// ...and a deletion only marks the reference dead
		DAV_FILES.delete('doc.txt');
		const reread = (await (
			await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code: retrievalCode }),
			})
		).json()) as { files: { filename: string; alive?: boolean }[] };
		expect(reread.files.find((file) => file.filename === 'doc.txt')).toMatchObject({ alive: false });
	});

	it('serves a pure live share and drops it when the file is gone', async () => {
		await setupTestEnvironment();
		DAV_FILES.clear();
		DAV_FILES.set('pic.bin', { content: 'bytes', mimeType: 'application/octet-stream' });
		const owner = await ownerSignIn();
		await useDavNas(owner);
		const session = (await (
			await testFetch(`${TEST_ORIGIN}/api/upload-sessions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken },
				body: JSON.stringify({}),
			})
		).json()) as { sessionId: string; uploadToken: string };
		const complete = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/complete`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${session.uploadToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ fileIds: [], validityDays: 7, referencePaths: [{ storageId: 'nas', path: 'pic.bin' }] }),
		});
		expect(complete.status).toBe(200);
		const { retrievalCode } = (await complete.json()) as { retrievalCode: string };
		const chest = (await (
			await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code: retrievalCode }),
			})
		).json()) as { files: { fileId: string }[]; chestToken: string };
		expect(chest.files).toHaveLength(1);
		expect(await (await fetchDownload(chest.chestToken, chest.files[0].fileId)).text()).toBe('bytes');
		DAV_FILES.delete('pic.bin');
		const gone = await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ code: retrievalCode }),
		});
		expect(gone.status).toBe(404);
	});

	it('bundles a single directory on request and rejects unknown ones', async () => {
		await setupTestEnvironment();
		DAV_FILES.clear();
		DAV_FILES.set('plans/a.txt', { content: 'A', mimeType: 'text/plain' });
		DAV_FILES.set('other.txt', { content: 'other', mimeType: 'text/plain' });
		const owner = await ownerSignIn();
		await useDavNas(owner);
		const created = await testFetch(`${TEST_ORIGIN}/api/admin/files/share`, {
			method: 'POST',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
			body: JSON.stringify({ storageId: 'nas', paths: ['plans/a.txt', 'other.txt'] }),
		});
		expect(created.status).toBe(200);
		const { retrievalCode } = (await created.json()) as { retrievalCode: string };
		const chest = (await (
			await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code: retrievalCode }),
			})
		).json()) as { chestToken: string };
		const scoped = await testFetch(`${TEST_ORIGIN}/api/download/bundle`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${chest.chestToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ dir: 'plans' }),
		});
		expect(scoped.status).toBe(200);
		expect(scoped.headers.get('Content-Disposition')).toContain('plans.zip');
		const scopedText = new TextDecoder().decode(new Uint8Array(await scoped.arrayBuffer()));
		expect(scopedText).toContain('a.txt');
		expect(scopedText).not.toContain('other.txt');
		const missing = await testFetch(`${TEST_ORIGIN}/api/download/bundle`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${chest.chestToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ dir: 'nope' }),
		});
		expect(missing.status).toBe(404);
		const malformed = await testFetch(`${TEST_ORIGIN}/api/download/bundle`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${chest.chestToken}`, 'Content-Type': 'application/json' },
			body: '{"dir":',
		});
		expect(malformed.status).toBe(400);
	});

	it('bundles a text-only share without a files section', async () => {
		await setupTestEnvironment();
		DAV_FILES.clear();
		const owner = await ownerSignIn();
		await useDavNas(owner);
		const session = (await (
			await testFetch(`${TEST_ORIGIN}/api/upload-sessions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken },
				body: JSON.stringify({}),
			})
		).json()) as { sessionId: string; uploadToken: string };
		const form = new FormData();
		form.append('textItems', JSON.stringify({ content: 'lone note', filename: 'note.txt' }));
		const uploaded = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/files`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${session.uploadToken}` },
			body: form,
		});
		expect(uploaded.status).toBe(200);
		const { uploadedFiles } = (await uploaded.json()) as { uploadedFiles: { fileId: string }[] };
		const complete = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/complete`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${session.uploadToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ fileIds: uploadedFiles.map((file) => file.fileId), validityDays: 7 }),
		});
		expect(complete.status).toBe(200);
		const { retrievalCode } = (await complete.json()) as { retrievalCode: string };
		const chest = (await (
			await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code: retrievalCode }),
			})
		).json()) as { chestToken: string };
		const bundle = await testFetch(`${TEST_ORIGIN}/api/download/bundle`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${chest.chestToken}` },
		});
		expect(bundle.status).toBe(200);
		const text = new TextDecoder().decode(new Uint8Array(await bundle.arrayBuffer()));
		expect(text).toContain('note.txt');
		expect(text).toContain('lone note');
	});
	it('creates pure live shares from the files API too', async () => {
		await setupTestEnvironment();
		DAV_FILES.clear();
		DAV_FILES.set('a.txt', { content: 'A', mimeType: 'text/plain' });
		const owner = await ownerSignIn();
		await useDavNas(owner);
		const created = await testFetch(`${TEST_ORIGIN}/api/admin/files/share`, {
			method: 'POST',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
			body: JSON.stringify({ storageId: 'nas', paths: ['a.txt'] }),
		});
		expect(created.status).toBe(200);
		const { retrievalCode } = (await created.json()) as { retrievalCode: string };
		const chest = (await (
			await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code: retrievalCode }),
			})
		).json()) as { files: { fileId: string }[]; chestToken: string };
		expect(await (await fetchDownload(chest.chestToken, chest.files[0].fileId)).text()).toBe('A');
	});

	it('bundles every live file into one zip and skips dead references', async () => {
		await setupTestEnvironment();
		DAV_FILES.clear();
		DAV_FILES.set('keep.txt', { content: 'keep me', mimeType: 'text/plain' });
		DAV_FILES.set('gone.txt', { content: 'gone', mimeType: 'text/plain' });
		const owner = await ownerSignIn();
		await useDavNas(owner);
		const session = (await (
			await testFetch(`${TEST_ORIGIN}/api/upload-sessions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken },
				body: JSON.stringify({}),
			})
		).json()) as { sessionId: string; uploadToken: string };
		const form = new FormData();
		form.append('textItems', JSON.stringify({ content: 'bundled note', filename: 'note.txt' }));
		const uploaded = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/files`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${session.uploadToken}` },
			body: form,
		});
		expect(uploaded.status).toBe(200);
		const { uploadedFiles } = (await uploaded.json()) as { uploadedFiles: { fileId: string }[] };
		const complete = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${session.sessionId}/complete`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${session.uploadToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({
				fileIds: uploadedFiles.map((file) => file.fileId),
				validityDays: 7,
				referencePaths: [
					{ storageId: 'nas', path: 'keep.txt', name: 'keep.txt' },
					{ storageId: 'nas', path: 'gone.txt', name: 'gone.txt' },
				],
			}),
		});
		expect(complete.status).toBe(200);
		const { retrievalCode } = (await complete.json()) as { retrievalCode: string };
		DAV_FILES.delete('gone.txt');
		const chest = (await (
			await testFetch(`${TEST_ORIGIN}/api/retrieve`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code: retrievalCode }),
			})
		).json()) as { files: { fileId: string }[]; chestToken: string };
		const bundle = await testFetch(`${TEST_ORIGIN}/api/download/bundle`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${chest.chestToken}` },
		});
		expect(bundle.status).toBe(200);
		expect(bundle.headers.get('Content-Type')).toContain('application/zip');
		const names = [...new Uint8Array(await bundle.arrayBuffer())];
		const text = new TextDecoder('utf-8').decode(new Uint8Array(names));
		expect(text).toContain('note.txt');
		expect(text).toContain('keep.txt');
		expect(text).toContain('bundled note');
		expect(text).toContain('keep me');
		expect(text).not.toContain('gone.txt');
		const denied = await testFetch(`${TEST_ORIGIN}/api/download/bundle`, { method: 'POST' });
		expect(denied.status).toBe(401);
	});
});
