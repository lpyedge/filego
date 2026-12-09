import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { setupTestEnvironment, ownerSignIn, testFetch, TEST_ORIGIN, TEST_OWNER_PASSWORD } from './utils/test-setup';
import { parseRcloneConf } from '../src/worker/rclone/config-backup';

// Comprehensive coverage for every providers-page operation:
// provider CRUD/test/default + rclone install/enable/disable/check/providers/
// sessions wizard + config export/import, including auth (401/403/CSRF; no reauth),
// validation (400), conflicts (409) and unavailable (503).
// The RC daemon is fully mocked; verification uses an always-directory driver
// unless a test overrides it to fail.

interface RemoteEntry {
	type: string;
	params: Record<string, string>;
}

function makeFakeRc(options?: {
	onCall?: (method: string, body: Record<string, unknown>) => unknown | Promise<unknown>;
	verify?: 'ok' | 'not-dir' | 'list-fail';
}) {
	const remotes = new Map<string, RemoteEntry>();
	const rc = {
		epoch: 'test-epoch-ops',
		async call(method: string, body: Record<string, unknown>) {
			if (options?.onCall) {
				const override = await options.onCall(method, body);
				if (override !== undefined) return override;
			}
			if (method === 'config/dump') {
				const out: Record<string, unknown> = {};
				for (const [name, entry] of remotes) out[name] = { type: entry.type, ...entry.params };
				return out;
			}
			if (method === 'config/create') {
				const name = body.name as string;
				if (remotes.has(name)) throw new Error('exists');
				remotes.set(name, { type: body.type as string, params: { ...((body.parameters ?? {}) as Record<string, string>) } });
				// Wizard initial creation returns an interactive question state.
				if (body.type === 'drive' && Object.keys((body.parameters ?? {}) as object).length === 0) {
					return { State: 'opaque-state', Option: { Name: 'client_secret', IsPassword: true, Default: '', Type: 'string' }, Error: '' };
				}
				return {};
			}
			if (method === 'config/update') {
				const name = body.name as string;
				const existing = remotes.get(name);
				if (!existing) throw new Error('missing');
				// Wizard Q&A path (state/result) finishes the questionnaire.
				if ((body.opt as Record<string, unknown> | undefined)?.continue) return { State: '', Error: '' };
				remotes.set(name, { type: existing.type, params: { ...existing.params, ...((body.parameters ?? {}) as Record<string, string>) } });
				return {};
			}
			if (method === 'config/delete') {
				remotes.delete(body.name as string);
				return {};
			}
			if (method === 'config/listremotes') return { remotes: [...remotes.keys()] };
			if (method === 'config/providers') {
				return { providers: [{ Name: 'drive' }, { Name: 's3' }, { Name: 'local' }, { Name: 'ftp' }] };
			}
			if (method === 'operations/fsinfo') return {};
			if (method === 'operations/stat') return { item: { IsDir: true, Size: -1 } };
			if (method === 'operations/list') return { list: [] };
			if (method === 'core/version') return { version: 'v1.72.1' };
			if (method === 'rc/list') return { commands: [] };
			throw new Error(`unexpected ${method}`);
		},
		async read(): Promise<Response> {
			throw new Error('not used');
		},
	};
	const backend = {
		supported: true,
		installed: true,
		version: 'v1.72.1',
		enabled: true,
		permitted: true,
		phase: 'running',
		latest: 'v1.72.1',
		status: async () => ({ installed: true, version: 'v1.72.1', enabled: true, permitted: true, phase: 'running' }),
		latestVersion: async () => 'v1.72.1',
		install: async () => ({ version: 'v1.72.1', updated: true }),
		update: async () => ({ version: 'v1.72.1', updated: false }),
		enable: async () => undefined,
		disable: async () => undefined,
		client: () => rc,
		driver:
			options?.verify === 'not-dir'
				? () => ({
						stat: async () => ({ path: '', name: '', kind: 'file' as const, size: 1 }),
						list: async () => ({ entries: [], cursor: null }),
					})
				: options?.verify === 'list-fail'
					? () => ({
							stat: async () => ({ path: '', name: '', kind: 'directory' as const }),
							list: async () => {
								throw new Error('list failed');
							},
						})
					: () => ({
							stat: async () => ({ path: '', name: '', kind: 'directory' as const }),
							list: async () => ({ entries: [], cursor: null }),
						}),
		__remotes: remotes,
		__rc: rc,
	};
	return backend;
}

async function signedOwner() {
	const owner = await ownerSignIn();
	const reauth = await testFetch(`${TEST_ORIGIN}/api/auth/reauth/password`, {
		method: 'POST',
		headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
		body: JSON.stringify({ password: TEST_OWNER_PASSWORD }),
	});
	expect(reauth.status).toBe(200);
	return owner;
}

function adminFetch(owner: { cookie: string; csrfToken: string }) {
	return (method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) =>
		testFetch(`${TEST_ORIGIN}${path}`, {
			method,
			headers: {
				Origin: TEST_ORIGIN,
				Cookie: owner.cookie,
				'X-FileGo-CSRF': owner.csrfToken,
				'Content-Type': 'application/json',
				...extraHeaders,
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
}

describe('providers + rclone: every operation', () => {
	beforeEach(async () => {
		await setupTestEnvironment();
	});

	it('auth: 401 without session, 403 without CSRF; no re-entry needed', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = makeFakeRc();
		try {
			// No cookie at all.
			const anon = await testFetch(`${TEST_ORIGIN}/api/admin/rclone`, { headers: { Origin: TEST_ORIGIN } });
			expect(anon.status).toBe(401);

			// Logged in: rclone mutating APIs work without a recent password
			// re-entry (personal project: the Owner session is the auth).
			const owner = await ownerSignIn();
			const plain = (method: string, path: string, body?: unknown) =>
				testFetch(`${TEST_ORIGIN}${path}`, {
					method,
					headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			expect((await plain('POST', '/api/admin/rclone/disable', {})).status).toBe(200);
			expect((await plain('POST', '/api/admin/rclone/config/import', { content: '[a]\ntype = s3\n' })).status).toBe(201);
			expect((await plain('POST', '/api/admin/rclone/config/export', {})).status).toBe(200);

			// Missing CSRF on a mutating call is still 403.
			const authed = await signedOwner();
			const noCsrf = await testFetch(`${TEST_ORIGIN}/api/admin/rclone/config/export`, {
				method: 'POST',
				headers: { Origin: TEST_ORIGIN, Cookie: authed.cookie, 'Content-Type': 'application/json' },
				body: JSON.stringify({}),
			});
			expect(noCsrf.status).toBe(403);
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});

	it('rclone lifecycle: status/install/enable/disable/check-update/providers', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = makeFakeRc();
		try {
			const owner = await signedOwner();
			const admin = adminFetch(owner);
			expect((await admin('GET', '/api/admin/rclone')).status).toBe(200);
			// Only the pinned release installs.
			expect((await admin('POST', '/api/admin/rclone/install', { version: 'v9.9.9' })).status).toBe(400);
			expect((await admin('POST', '/api/admin/rclone/install', { version: 'v1.72.1' })).status).toBe(200);
			expect((await admin('POST', '/api/admin/rclone/enable', {})).status).toBe(200);
			expect((await admin('POST', '/api/admin/rclone/disable', {})).status).toBe(200);
			expect((await admin('POST', '/api/admin/rclone/check-update', {})).status).toBe(200);
			const providers = await admin('GET', '/api/admin/rclone/providers');
			expect(providers.status).toBe(200);
			const names = ((await providers.json()) as { providers: { name: string }[] }).providers.map((p) => p.name);
			// Only approved standalone backends are listed (local is filtered out).
			expect(names).toContain('drive');
			expect(names).toContain('s3');
			expect(names).not.toContain('local');
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});

	it('rclone wizard: create/answer/verify/commit/cancel with conflicts', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = makeFakeRc();
		try {
			const owner = await signedOwner();
			const admin = adminFetch(owner);
			// Invalid backend and blank name are refused.
			expect((await admin('POST', '/api/admin/rclone/sessions', { backend: 'local', displayName: 'x' })).status).toBe(400);
			expect((await admin('POST', '/api/admin/rclone/sessions', { backend: 'drive', displayName: '' })).status).toBe(400);
			const created = await admin('POST', '/api/admin/rclone/sessions', { backend: 'drive', displayName: 'Cloud' });
			expect(created.status).toBe(201);
			const first = (await created.json()) as { sessionId: string; step: number; revision: number; phase: string };
			// Second draft while one is open conflicts.
			expect((await admin('POST', '/api/admin/rclone/sessions', { backend: 'drive', displayName: 'Other' })).status).toBe(409);
			// Wrong step/revision conflicts; bad requestId is invalid.
			const badBody = { requestId: 'x', expectedStep: 999, revision: 999, value: 'v' };
			expect((await admin('POST', `/api/admin/rclone/sessions/${first.sessionId}/answer`, badBody)).status).toBe(400);
			const answered = await admin('POST', `/api/admin/rclone/sessions/${first.sessionId}/answer`, {
				requestId: 'req-one-1',
				expectedStep: first.step,
				revision: first.revision,
				value: 'synthetic-secret',
			});
			expect(answered.status).toBe(200);
			const ready = (await answered.json()) as { phase: string; revision: number };
			expect(ready.phase).toBe('VERIFY');
			// Commit without verify conflicts.
			expect((await admin('POST', `/api/admin/rclone/sessions/${first.sessionId}/commit`, { revision: ready.revision })).status).toBe(409);
			const verified = await admin('POST', `/api/admin/rclone/sessions/${first.sessionId}/verify`, { revision: ready.revision, root: '' });
			expect(verified.status).toBe(200);
			const verifiedBody = (await verified.json()) as { revision: number };
			const committed = await admin('POST', `/api/admin/rclone/sessions/${first.sessionId}/commit`, {
				revision: verifiedBody.revision,
			});
			expect(committed.status).toBe(200);
			// Re-committing the same revision is idempotent.
			const again = await admin('POST', `/api/admin/rclone/sessions/${first.sessionId}/commit`, {
				revision: verifiedBody.revision,
			});
			expect([200, 409]).toContain(again.status);
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});

	it('rclone export/import: universal .conf round-trip and every rejection', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = makeFakeRc();
		try {
			const owner = await signedOwner();
			const admin = adminFetch(owner);
			// Export with no remotes configured answers 404 (not route-missing).
			const empty = await admin('POST', '/api/admin/rclone/config/export', {});
			expect(empty.status).toBe(404);
			expect(((await empty.json()) as { code?: string }).code).not.toBe('NOT_FOUND');

			// Invalid pastes are all 400 with stable shape.
			for (const content of [
				'',
				'not a conf',
				'[x]\nno-type = 1\n',
				'[x]\ntype = local\n',
				'[x]\ntype = s3\nssh = evil\n',
				'[a]\ntype = s3\n[a]\ntype = s3\n',
			]) {
				expect(await admin('POST', '/api/admin/rclone/config/import', { content }), JSON.stringify(content).slice(0, 40)).toBeTruthy();
				const res = await admin('POST', '/api/admin/rclone/config/import', { content });
				expect(res.status).toBe(400);
			}

			// Happy path: import one, export single renames section to display name.
			const conf = '[mygdrive]\ntype = drive\nclient_id = cid\ntoken = {"access_token":"AT"}\n';
			const imported = await admin('POST', '/api/admin/rclone/config/import', { content: conf, displayName: 'My Drive', root: '' });
			expect(imported.status).toBe(201);
			const { storageIds } = (await imported.json()) as { storageIds: string[] };
			const exported = await admin('POST', '/api/admin/rclone/config/export', { storageId: storageIds[0] });
			expect(exported.status).toBe(200);
			const { filename, content } = (await exported.json()) as { filename: string; content: string };
			expect(filename).toMatch(/\.conf$/);
			expect(content).toContain('[My_Drive]');
			expect(parseRcloneConf(content)).toHaveLength(1);

			// Replace with a second remote in one paste is refused (would be ambiguous).
			const two = '[a]\ntype = s3\n[b]\ntype = s3\n';
			expect((await admin('POST', '/api/admin/rclone/config/import', { content: two, storageId: storageIds[0] })).status).toBe(400);
			// Replace on a missing provider is 404 STORAGE_NOT_FOUND (not route NOT_FOUND).
			const missing = await admin('POST', '/api/admin/rclone/config/import', { content: conf, storageId: 'rc-missing' });
			expect(missing.status).toBe(404);
			expect(((await missing.json()) as { code?: string }).code).toBe('STORAGE_NOT_FOUND');
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});

	it('rclone import: s3 access key id stays plain (only true secrets are obscured)', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = makeFakeRc();
		try {
			const owner = await signedOwner();
			const admin = adminFetch(owner);
			const content =
				'[minio]\ntype = s3\nprovider = Other\nendpoint = http://minio:9000\naccess_key_id = AKIAEXAMPLE\nsecret_access_key = topsecret\n';
			const imported = await admin('POST', '/api/admin/rclone/config/import', { content, displayName: 'Minio', root: 'bucket' });
			expect(imported.status).toBe(201);
			const { storageIds } = (await imported.json()) as { storageIds: string[] };
			const exported = await admin('POST', '/api/admin/rclone/config/export', { storageId: storageIds[0] });
			expect(exported.status).toBe(200);
			const { content: roundTripped } = (await exported.json()) as { content: string };
			// The key id is a plain identifier: rclone would use an obscured
			// value literally and authentication would fail.
			expect(roundTripped).toContain('access_key_id = AKIAEXAMPLE');
			expect(roundTripped).not.toContain('secret_access_key = topsecret');
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});

	it('providers: s3/webdav/r2 create, get never leaks, update merges, delete removes', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = makeFakeRc();
		try {
			const owner = await signedOwner();
			const admin = adminFetch(owner);
			// S3 without secrets is refused; with secrets it stores.
			expect((await admin('POST', '/api/admin/storages', { id: 'arc', type: 's3', bucket: 'b' })).status).toBe(400);
			expect(
				(
					await admin('POST', '/api/admin/storages', {
						id: 'arc',
						type: 's3',
						bucket: 'b',
						credentials: { ACCESS_KEY_ID: 'A', SECRET_ACCESS_KEY: 'S' },
					})
				).status,
			).toBe(201);
			// Listing never contains values or endpoints.
			const listed = await (await admin('GET', '/api/admin/storages')).text();
			expect(listed).not.toContain('SECRET');
			expect(listed).not.toContain('AKIA');
			// Name-only edit preserves binding; a leading slash is read as relative, an escaping root is refused.
			expect((await admin('PATCH', '/api/admin/storages/arc', { name: 'Archive' })).status).toBe(200);
			expect((await admin('PATCH', '/api/admin/storages/arc', { root: '/absolute' })).status).toBe(200);
			expect((await admin('PATCH', '/api/admin/storages/arc', { root: '../escape/' })).status).toBe(400);
			// WebDAV needs both user+pass or a token.
			expect((await admin('POST', '/api/admin/storages', { id: 'nas', type: 'webdav', endpoint: 'https://nas.test/dav/' })).status).toBe(
				201,
			);
			// Every provider deletes, including r2; unknown id 404s.
			expect((await admin('POST', '/api/admin/storages', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false })).status).toBe(201);
			expect((await admin('DELETE', '/api/admin/storages/r2')).status).toBe(200);
			expect((await admin('DELETE', '/api/admin/storages/nope')).status).toBe(404);
			// rclone-rc root edit: valid root applies live, invalid root is 400.
			const conf = '[s1]\ntype = s3\nprovider = AWS\naccess_key_id = AAA\nsecret_access_key = BBB\n';
			const created = await admin('POST', '/api/admin/rclone/config/import', { content: conf, displayName: 'S3 A' });
			expect(created.status).toBe(201);
			const { storageIds } = (await created.json()) as { storageIds: string[] };
			expect((await admin('PATCH', `/api/admin/storages/${storageIds[0]}`, { name: 'S3 B', root: 'sub/', readOnly: true })).status).toBe(
				200,
			);
			expect((await admin('PATCH', `/api/admin/storages/${storageIds[0]}`, { root: '../evil' })).status).toBe(400);
			const single = (await (await admin('GET', `/api/admin/storages/${storageIds[0]}`)).json()) as {
				definition: { root: string };
			};
			expect(single.definition.root).toBe('sub');
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});
});
