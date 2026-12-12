import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { ensureTestR2Provider, ownerSignIn, setupTestEnvironment, testFetch, TEST_ORIGIN, userBucket } from './utils/test-setup';
import type { RetrieveChestResponse, ReferenceLocation } from '../src/worker/types';
import { cleanupExpired } from '../src/worker/maintenance/cleanup';

/**
 * Reference shares: a retrieval code bound to managed paths. The public flow
 * serves the current content; moving or deleting the original path makes the
 * reference unavailable, and revoking or expiring the share never touches the
 * managed file. Resolution is live by id.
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

async function seed(path: string, content: string): Promise<void> {
	await userBucket().put(`mounts/r2/${path}`, content, { httpMetadata: { contentType: 'text/plain' } });
}

async function createShare(owner: Owner, paths: string[], validityDays?: number): Promise<{ code: string; fileId: string }> {
	const response = await admin(owner, '/api/admin/files/share', {
		method: 'POST',
		body: { storageId: 'r2', paths, ...(validityDays !== undefined ? { validityDays } : {}) },
	});
	expect(response.status).toBe(200);
	const body = (await response.json()) as any;
	return { code: body.retrievalCode, fileId: body.files[0].fileId };
}

async function retrieve(code: string): Promise<Response> {
	return testFetch(`${TEST_ORIGIN}/api/retrieve`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ code }),
	});
}

async function downloadCookie(code: string, fileId: string): Promise<string> {
	const retrieved = await retrieve(code);
	expect(retrieved.status).toBe(200);
	const { chestToken } = (await retrieved.json()) as any;
	const authorized = await testFetch(`${TEST_ORIGIN}/api/download/authorize`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${chestToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ fileId }),
	});
	expect(authorized.status).toBe(200);
	await authorized.json();
	return (authorized.headers.get('set-cookie') ?? '').split(';')[0];
}

async function download(fileId: string, cookie: string): Promise<Response> {
	return testFetch(`${TEST_ORIGIN}/api/download/${fileId}`, { headers: { Cookie: cookie } });
}

describe('reference shares', () => {
	beforeEach(setupTestEnvironment);

	it.each(['keep', 'revoke'] as const)('asks before changing a provider with active shares: %s', async (decision) => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('report.txt', 'old');
		await userBucket().put('mounts/new/report.txt', 'new');
		const { code } = await createShare(owner, ['report.txt']);
		const change = (extra: Record<string, unknown> = {}) =>
			admin(owner, '/api/admin/storages/r2', { method: 'PATCH', body: { root: 'mounts/new/', ...extra } });

		const rejected = await change();
		expect(rejected.status).toBe(409);
		const error = (await rejected.json()) as { code: string; error: string };
		expect(error.code).toBe('SHARES_CONFIRMATION_REQUIRED');
		const shares = JSON.parse(error.error) as { sessionId: string }[];
		expect(shares).toHaveLength(1);
		expect((await retrieve(code)).status).toBe(200);
		expect((await change({ shareDecision: decision, shareIds: [] })).status).toBe(409);
		const shareIds = shares.map((share) => share.sessionId).sort();
		if (decision === 'revoke') {
			expect((await change({ shareDecision: 'revoke', shareIds })).status).toBe(409);
			expect((await retrieve(code)).status).toBe(200);
			expect((await admin(owner, `/api/admin/shares/${shareIds[0]}`, { method: 'DELETE' })).status).toBe(200);
			expect((await change()).status).toBe(200);
		} else {
			expect((await change({ shareDecision: 'keep', shareIds })).status).toBe(200);
		}
		expect((await retrieve(code)).status).toBe(decision === 'keep' ? 200 : 404);
		expect(await (await userBucket().get('mounts/r2/report.txt'))?.text()).toBe('old');
	});

	it('does not require confirmation for a name-only change', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('report.txt', 'old');
		await createShare(owner, ['report.txt']);
		expect((await admin(owner, '/api/admin/storages/r2', { method: 'PATCH', body: { name: 'Updated' } })).status).toBe(200);
	});

	it('requires confirmation when a deleted provider id is recreated', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('report.txt', 'old');
		await createShare(owner, ['report.txt']);
		expect((await admin(owner, '/api/admin/storages/r2', { method: 'DELETE' })).status).toBe(200);
		const definition = { id: 'r2', type: 'r2', root: 'mounts/new/', readOnly: false };
		const result = await admin(owner, '/api/admin/storages', { method: 'POST', body: definition });
		expect(result.status).toBe(409);
		const body = (await result.json()) as { code: string; error: string };
		expect(body.code).toBe('SHARES_CONFIRMATION_REQUIRED');
		const shareIds = (JSON.parse(body.error) as { sessionId: string }[]).map((item) => item.sessionId).sort();
		expect(
			(
				await admin(owner, '/api/admin/storages', {
					method: 'POST',
					body: { ...definition, shareDecision: 'keep', shareIds },
				})
			).status,
		).toBe(201);
	});

	it('requires a fresh decision when a share is added after the initial confirmation', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('first.txt', 'first');
		await seed('second.txt', 'second');
		const first = await createShare(owner, ['first.txt']);
		const update = (body: Record<string, unknown>) => admin(owner, '/api/admin/storages/r2', { method: 'PATCH', body });
		const initial = await update({ root: 'mounts/changed/' });
		expect(initial.status).toBe(409);
		const initialError = (await initial.json()) as { error: string };
		const oldIds = (JSON.parse(initialError.error) as { sessionId: string }[]).map((item) => item.sessionId).sort();
		const second = await createShare(owner, ['second.txt']);

		const stale = await update({ root: 'mounts/changed/', shareDecision: 'keep', shareIds: oldIds });
		expect(stale.status).toBe(409);
		const staleError = (await stale.json()) as { code: string; error: string };
		expect(staleError.code).toBe('SHARES_CONFIRMATION_REQUIRED');
		const currentIds = (JSON.parse(staleError.error) as { sessionId: string }[]).map((item) => item.sessionId).sort();
		expect(currentIds).toHaveLength(2);
		expect((await retrieve(first.code)).status).toBe(200);
		expect((await retrieve(second.code)).status).toBe(200);
		const provider = await admin(owner, '/api/admin/storages/r2');
		expect(((await provider.json()) as { definition: { root: string } }).definition.root).toBe('mounts/r2/');

		expect((await admin(owner, `/api/admin/shares/${oldIds[0]}`, { method: 'DELETE' })).status).toBe(200);
		expect((await update({ root: 'mounts/changed/' })).status).toBe(409);
		expect((await retrieve(first.code)).status).toBe(404);
		expect((await retrieve(second.code)).status).toBe(200);
		const secondId = currentIds.find((id) => id !== oldIds[0]);
		expect((await admin(owner, `/api/admin/shares/${secondId}`, { method: 'DELETE' })).status).toBe(200);
		expect((await update({ root: 'mounts/changed/' })).status).toBe(200);
		expect((await retrieve(second.code)).status).toBe(404);
	});

	it('serves the managed file publicly while the binding is live', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('Docs/report.txt', 'quarterly numbers');
		const { code, fileId } = await createShare(owner, ['Docs/report.txt']);

		const retrieved = await retrieve(code);
		expect(retrieved.status).toBe(200);
		const listed = ((await retrieved.json()) as any).files;
		expect(listed).toHaveLength(1);
		expect(listed[0].filename).toBe('Docs/report.txt');

		const cookie = await downloadCookie(code, fileId);
		const response = await download(fileId, cookie);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('quarterly numbers');
	});

	it('serves updated bytes and dies only when the original is deleted', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('Docs/report.txt', 'version one');
		const { code, fileId } = await createShare(owner, ['Docs/report.txt']);
		const cookie = await downloadCookie(code, fileId);

		await seed('Docs/report.txt', 'version two, changed');
		expect(await (await download(fileId, cookie)).text()).toBe('version two, changed');
		const latest = await retrieve(code);
		expect(latest.status).toBe(200);
		expect(((await latest.json()) as any).files[0].size).toBe('version two, changed'.length);

		await seed('Docs/report.txt', 'version one');
		const second = await createShare(owner, ['Docs/report.txt']);
		const cookie2 = await downloadCookie(second.code, second.fileId);
		await userBucket().delete('mounts/r2/Docs/report.txt');
		expect((await download(second.fileId, cookie2)).status).toBe(404);
	});

	it('shares a folder root, lists current children, and confines download grants to that root', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('Docs/a.txt', 'old');
		await seed('Docs/sub/b.txt', 'nested');
		await seed('Docs-other/private.txt', 'secret');
		const { code, fileId } = await createShare(owner, ['Docs']);
		const initial = (await (await retrieve(code)).json()) as RetrieveChestResponse;
		expect(initial.files).toHaveLength(1);
		expect(initial.files[0].kind).toBe('directory');
		const folder = { rootId: fileId, path: '' };
		const list = (location = folder) =>
			testFetch(`${TEST_ORIGIN}/api/retrieve`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code, folder: location }),
			});
		const before = (await (await list()).json()) as RetrieveChestResponse;
		expect(before.files.map((file) => file.filename).sort()).toEqual(['a.txt', 'sub']);
		await seed('Docs/a.txt', 'new bytes');
		await userBucket().delete('mounts/r2/Docs/sub/b.txt');
		await seed('Docs/new.txt', 'added');
		const after = (await (await list()).json()) as RetrieveChestResponse;
		expect(after.files.map((file) => file.filename).sort()).toEqual(['a.txt', 'new.txt']);
		const item = after.files.find((file) => file.filename === 'a.txt')!;
		expect(item.size).toBe(9);
		const auth = (ref: ReferenceLocation | undefined) =>
			testFetch(`${TEST_ORIGIN}/api/download/authorize`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${after.chestToken}`, 'Content-Type': 'application/json' },
				body: JSON.stringify({ fileId: item.fileId, reference: ref }),
			});
		const grant = await auth(item.reference);
		expect(grant.status).toBe(200);
		const cookie = grant.headers.get('set-cookie')!.split(';')[0];
		expect(await (await download(item.fileId, cookie)).text()).toBe('new bytes');
		expect((await auth({ rootId: fileId, path: '../Docs-other/private.txt' })).status).toBe(400);
		expect((await auth({ rootId: fileId, path: 'new.txt' })).status).toBe(404);
		expect((await list({ rootId: fileId, path: '../Docs-other' })).status).toBe(400);
		const zip = await testFetch(`${TEST_ORIGIN}/api/download/bundle`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${after.chestToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ folder }),
		});
		expect(zip.status).toBe(200);
		const bytes = new TextDecoder().decode(await zip.arrayBuffer());
		expect(bytes).toContain('new bytes');
		expect(bytes).toContain('added');
		expect(bytes).not.toContain('secret');
	});

	it('resolves live by id even with a stale extra field in the manifest', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('Docs/report.txt', 'bound bytes');
		const { code, fileId } = await createShare(owner, ['Docs/report.txt']);
		const cookie = await downloadCookie(code, fileId);

		const key = `codes/${code}`;
		const stored = await env.R2_STORAGE.get(key);
		const manifest = (await stored!.json()) as any;
		manifest.source.staleField = 'tampered';
		await env.R2_STORAGE.put(key, JSON.stringify(manifest), { httpMetadata: { contentType: 'application/json' } });

		// Resolution is live by id: stale fields never block.
		expect(await (await download(fileId, cookie)).text()).toBe('bound bytes');
	});

	it('revoking the share removes only the reference, never the file', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('Docs/report.txt', 'keep me');
		const { code, fileId } = await createShare(owner, ['Docs/report.txt']);
		const cookie = await downloadCookie(code, fileId);

		const shares = (await (await admin(owner, '/api/admin/shares')).json()) as any;
		const summary = shares.shares.find((share: any) => share.retrievalCode === code);
		expect(summary).toBeTruthy();
		const revoked = await admin(owner, `/api/admin/shares/${summary.sessionId}`, { method: 'DELETE' });
		expect(revoked.status).toBe(200);
		await revoked.json();

		expect((await download(fileId, cookie)).status).toBe(404);
		const head = await userBucket().head('mounts/r2/Docs/report.txt');
		expect(head?.size).toBe(7);
		const content = await admin(owner, '/api/admin/files/content?storageId=r2&path=Docs/report.txt');
		expect(content.status).toBe(200);
		expect(await content.text()).toBe('keep me');
	});

	it('expiry cleanup removes only the reference, never the file', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('Docs/report.txt', 'keep me too');
		const { code } = await createShare(owner, ['Docs/report.txt'], 1);

		const future = Math.floor(Date.now() / 1000) + 2 * 24 * 60 * 60;
		await cleanupExpired(env.R2_STORAGE, future);

		expect((await retrieve(code)).status).toBe(404);
		const head = await userBucket().head('mounts/r2/Docs/report.txt');
		expect(head?.size).toBe(11);
	});

	it('validates its input and accepts directory roots', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('Docs/report.txt', 'x');
		const missing = await admin(owner, '/api/admin/files/share', { method: 'POST', body: { storageId: 'r2', paths: ['Docs/nope.txt'] } });
		expect(missing.status).toBe(404);
		await missing.json();
		const directory = await admin(owner, '/api/admin/files/share', { method: 'POST', body: { storageId: 'r2', paths: ['Docs'] } });
		expect(directory.status).toBe(200);
		await directory.json();
		const empty = await admin(owner, '/api/admin/files/share', { method: 'POST', body: { storageId: 'r2', paths: [] } });
		expect(empty.status).toBe(400);
		await empty.json();
		const duplicate = await admin(owner, '/api/admin/files/share', {
			method: 'POST',
			body: { storageId: 'r2', paths: ['Docs/report.txt', 'Docs/report.txt'] },
		});
		expect(duplicate.status).toBe(400);
		await duplicate.json();
	});
});

describe('mixed chests: staged uploads always download, references follow their binding', () => {
	beforeEach(setupTestEnvironment);

	async function shareWithText(owner: Owner, referencePath: string): Promise<{ code: string; textId: string; refId: string }> {
		const session = (await (
			await testFetch(`${TEST_ORIGIN}/api/upload-sessions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken },
				body: JSON.stringify({}),
			})
		).json()) as { sessionId: string; uploadToken: string };
		const form = new FormData();
		form.append('textItems', JSON.stringify({ content: 'a staged note', filename: 'note.txt' }));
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
				referencePaths: [{ storageId: 'r2', path: referencePath, name: 'ref.txt' }],
			}),
		});
		expect(complete.status).toBe(200);
		const { retrievalCode } = (await complete.json()) as { retrievalCode: string };
		const listed = (await (await retrieve(retrievalCode)).json()) as { files: { fileId: string; filename: string; alive?: boolean }[] };
		const text = listed.files.find((file) => file.filename === 'note.txt');
		const ref = listed.files.find((file) => file.filename === 'ref.txt');
		expect(text?.alive).not.toBe(false);
		expect(ref?.alive).not.toBe(false);
		if (!text || !ref) throw new Error('share is missing expected files');
		return { code: retrievalCode, textId: text.fileId, refId: ref.fileId };
	}

	it('serves staged uploads and follows changes to the reference', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		await seed('Docs/pinned.txt', 'original bytes');
		const { code, textId, refId } = await shareWithText(owner, 'Docs/pinned.txt');
		expect(await (await download(textId, await downloadCookie(code, textId))).text()).toBe('a staged note');
		const refCookie = await downloadCookie(code, refId);
		expect(await (await download(refId, refCookie)).text()).toBe('original bytes');
		// Changing the original updates the reference but never the staged text
		await seed('Docs/pinned.txt', 'changed bytes!!');
		const reread = (await (await retrieve(code)).json()) as { files: { fileId: string; alive?: boolean }[] };
		expect(reread.files.find((file) => file.fileId === textId)?.alive).not.toBe(false);
		expect(reread.files.find((file) => file.fileId === refId)?.alive).not.toBe(false);
		expect(await (await download(textId, await downloadCookie(code, textId))).text()).toBe('a staged note');
		expect(await (await download(refId, refCookie)).text()).toBe('changed bytes!!');
	});

	it('spans providers: references from two mounts list and download independently', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		const photos = await admin(owner, '/api/admin/storages', {
			method: 'POST',
			body: { id: 'photos', type: 'r2', root: 'mounts/photos/', readOnly: false },
		});
		expect(photos.status).toBe(201);
		await userBucket().put('mounts/r2/from-r2.txt', 'r2 bytes', { httpMetadata: { contentType: 'text/plain' } });
		await userBucket().put('mounts/photos/from-photos.txt', 'photos bytes', { httpMetadata: { contentType: 'text/plain' } });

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
			body: JSON.stringify({
				fileIds: [],
				validityDays: 7,
				referencePaths: [
					{ storageId: 'r2', path: 'from-r2.txt', name: 'from-r2.txt' },
					{ storageId: 'photos', path: 'from-photos.txt', name: 'from-photos.txt' },
				],
			}),
		});
		expect(complete.status).toBe(200);
		const { retrievalCode } = (await complete.json()) as { retrievalCode: string };
		const storedManifest = await env.R2_STORAGE.get(`codes/${retrievalCode}`);
		expect(storedManifest).not.toBeNull();
		if (!storedManifest) throw new Error('Share manifest was not saved');
		const source = ((await storedManifest.json()) as any).source;
		expect(source.storageId).toBeUndefined();
		expect(source.entries.map((entry: { storageId: string }) => entry.storageId).sort()).toEqual(['photos', 'r2']);
		const listed = (await (await retrieve(retrievalCode)).json()) as {
			files: { fileId: string; filename: string; alive?: boolean }[];
			chestToken: string;
		};
		expect(listed.files.map((file) => file.filename).sort()).toEqual(['from-photos.txt', 'from-r2.txt']);
		const byName = Object.fromEntries(listed.files.map((file) => [file.filename, file]));
		expect(byName['from-r2.txt'].alive).not.toBe(false);
		expect(byName['from-photos.txt'].alive).not.toBe(false);
		// Authorize each file through the public flow and read its own provider's bytes.
		for (const [filename, expected] of [
			['from-r2.txt', 'r2 bytes'],
			['from-photos.txt', 'photos bytes'],
		] as const) {
			const authorized = await testFetch(`${TEST_ORIGIN}/api/download/authorize`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${listed.chestToken}`, 'Content-Type': 'application/json' },
				body: JSON.stringify({ fileId: byName[filename].fileId }),
			});
			expect(authorized.status).toBe(200);
			const dlCookie = authorized.headers.get('set-cookie')!.split(';')[0];
			const response = await testFetch(`${TEST_ORIGIN}/api/download/${byName[filename].fileId}`, { headers: { Cookie: dlCookie } });
			expect(response.status).toBe(200);
			expect(await response.text()).toBe(expected);
		}
		// Deleting one original kills only its own entry; the other stays live.
		await userBucket().delete('mounts/photos/from-photos.txt');
		const reread = (await (await retrieve(retrievalCode)).json()) as {
			files: { fileId: string; filename: string; alive?: boolean }[];
		};
		expect(reread.files.find((file) => file.filename === 'from-r2.txt')?.alive).not.toBe(false);
		expect(reread.files.find((file) => file.filename === 'from-photos.txt')).toMatchObject({ alive: false });
		const pending = await admin(owner, '/api/admin/storages/photos', { method: 'PATCH', body: { root: 'mounts/other/' } });
		expect(pending.status).toBe(409);
		const pendingBody = (await pending.json()) as { code: string; error: string };
		expect(pendingBody.code).toBe('SHARES_CONFIRMATION_REQUIRED');
		const shareIds = (JSON.parse(pendingBody.error) as { sessionId: string }[]).map((item) => item.sessionId).sort();
		expect(shareIds).toEqual([session.sessionId]);
		expect((await admin(owner, `/api/admin/shares/${session.sessionId}`, { method: 'DELETE' })).status).toBe(200);
		expect(
			(
				await admin(owner, '/api/admin/storages/photos', {
					method: 'PATCH',
					body: { root: 'mounts/other/' },
				})
			).status,
		).toBe(200);
		expect((await retrieve(retrievalCode)).status).toBe(404);
	});
});
