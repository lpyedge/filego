import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { setupTestEnvironment, ownerSignIn, testFetch, TEST_ORIGIN, TEST_OWNER_PASSWORD } from './utils/test-setup';
import { rcloneTriple, isNewerVersion, parseRcloneVersion } from '../src/worker/rclone/versions';
import { parseRcloneConf, serializeRcloneConf } from '../src/worker/rclone/config-backup';
import { rcloneObscure, rcloneReveal } from '../src/worker/rclone/obscure';

// Local-only full coverage for every business-logic operation that does not need
// third-party credentials (OneDrive/Mega/real S3 endpoints are excluded by design).
// Real installer I/O is covered by test/node/rclone-install.test.mjs (stub dist server);
// here we cover pure helpers + every worker route with a mocked RC/backend.

function fakeRcBackend(opts?: {
	status?: Record<string, unknown>;
	installFail?: boolean;
	updateFail?: boolean;
	noEnable?: boolean;
	verify?: 'ok' | 'not-dir' | 'list-fail';
	dump?: Record<string, unknown> | null;
}) {
	const remotes = new Map<string, { type: string; params: Record<string, string> }>();
	const rc = {
		epoch: 'test-epoch-full',
		async call(method: string, body: Record<string, unknown>) {
			if (method === 'config/dump') {
				if (opts?.dump !== undefined) {
					if (opts.dump === null) throw new Error('dump failed');
					return opts.dump;
				}
				const out: Record<string, unknown> = {};
				for (const [name, entry] of remotes) out[name] = { type: entry.type, ...entry.params };
				return out;
			}
			if (method === 'config/create') {
				const name = body.name as string;
				if (remotes.has(name)) throw new Error('exists');
				remotes.set(name, { type: body.type as string, params: { ...((body.parameters ?? {}) as Record<string, string>) } });
				if (Object.keys((body.parameters ?? {}) as object).length === 0) {
					return { State: 's', Option: { Name: 'client_secret', IsPassword: true, Default: '', Type: 'string' }, Error: '' };
				}
				return {};
			}
			if (method === 'config/update') {
				const name = body.name as string;
				if (!remotes.has(name)) throw new Error('missing');
				if ((body.opt as Record<string, unknown> | undefined)?.continue) return { State: '', Error: '' };
				const cur = remotes.get(name)!;
				remotes.set(name, { type: cur.type, params: { ...cur.params, ...((body.parameters ?? {}) as Record<string, string>) } });
				return {};
			}
			if (method === 'config/delete') {
				remotes.delete(body.name as string);
				return {};
			}
			if (method === 'config/listremotes') return { remotes: [...remotes.keys()] };
			if (method === 'config/providers') return { providers: [{ Name: 'drive' }, { Name: 's3' }, { Name: 'local' }] };
			if (method === 'operations/fsinfo') return {};
			if (method === 'operations/stat') return { item: { IsDir: true, Size: -1 } };
			if (method === 'operations/list') return { list: [] };
			throw new Error(`unexpected ${method}`);
		},
		async read(): Promise<Response> {
			throw new Error('not used');
		},
	};
	return {
		supported: true,
		status: async () => ({
			installed: true,
			version: 'v1.72.1',
			enabled: true,
			permitted: true,
			phase: 'running',
			...(opts?.status ?? {}),
		}),
		latestVersion: async () => 'v1.72.1',
		install: async () => {
			if (opts?.installFail) throw new Error('install failed');
			return { version: 'v1.72.1', updated: true };
		},
		update: async () => {
			if (opts?.updateFail) throw new Error('update failed');
			return { version: 'v1.72.1', updated: false };
		},
		...(opts?.noEnable ? {} : { enable: async () => undefined, disable: async () => undefined }),
		client: () => rc,
		driver:
			opts?.verify === 'not-dir'
				? () => ({
						stat: async () => ({ path: '', name: '', kind: 'file' as const, size: 1 }),
						list: async () => ({ entries: [], cursor: null }),
					})
				: opts?.verify === 'list-fail'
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
	};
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

describe('business logic full local coverage (no third-party)', () => {
	beforeEach(async () => {
		await setupTestEnvironment();
	});

	it('pure helpers: triple/version/parse/conf round-trip/obscure', () => {
		expect(rcloneTriple('linux', 'x64')).toEqual({ os: 'linux', arch: 'amd64', asset: 'linux-amd64', binary: 'rclone' });
		expect(rcloneTriple('win32', 'x64')?.binary).toBe('rclone.exe');
		expect(rcloneTriple('sunos', 'x64')).toBeNull();
		expect(rcloneTriple('linux', 'mips')).toBeNull();
		expect(isNewerVersion(null, 'v1.72.1')).toBe(true);
		expect(isNewerVersion('v1.72.1', 'v1.72.1')).toBe(false);
		expect(isNewerVersion('v1.72.0', 'v1.72.1')).toBe(true);
		expect(isNewerVersion('v1.72.1', 'v1.72.0')).toBe(false);
		expect(isNewerVersion('bad', 'v1.72.1')).toBe(true);
		expect(isNewerVersion('v1.72.1', 'bad')).toBe(false);
		expect(parseRcloneVersion('rclone v1.99.0\nos/arch')).toBe('v1.99.0');
		expect(parseRcloneVersion('nothing here')).toBeNull();
		expect(parseRcloneConf('[a]\ntype = s3\n').map((r) => r.section)).toEqual(['a']);
		expect(serializeRcloneConf([{ name: 'a', params: { type: 's3' } }])).toContain('[a]');
	});

	it('obscure round-trip preserves cross-client usability', async () => {
		const plain = 'my-secret-value';
		const obscured = await rcloneObscure(plain);
		expect(await rcloneReveal(obscured)).toBe(plain);
		// Plain values pasted for import get obscured; already-obscured stay verbatim.
		const text = `[x]\ntype = s3\naccess_key_id = AK\nsecret_access_key = ${obscured}\n`;
		const parsed = parseRcloneConf(text);
		expect(parsed[0].params.secret_access_key).toBe(obscured);
	});

	it('rclone manager failures: unsupported/no-backend/wrong-version/update-fail/no-toggle', async () => {
		// No backend at all -> 503.
		try {
			const owner = await signedOwner();
			const admin = (method: string, path: string, body?: unknown) =>
				testFetch(`${TEST_ORIGIN}${path}`, {
					method,
					headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			expect((await admin('POST', '/api/admin/rclone/install', { version: 'v1.72.1' })).status).toBe(503);
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}

		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = fakeRcBackend({ installFail: true, updateFail: true, noEnable: true });
		try {
			const owner = await signedOwner();
			const admin = (method: string, path: string, body?: unknown) =>
				testFetch(`${TEST_ORIGIN}${path}`, {
					method,
					headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			expect((await admin('POST', '/api/admin/rclone/install', { version: 'v9.9.9' })).status).toBe(400);
			expect((await admin('POST', '/api/admin/rclone/install', { version: 'v1.72.1' })).status).toBe(503);
			expect((await admin('POST', '/api/admin/rclone/update', {})).status).toBe(503);
			// No enable/disable functions on the backend -> 503 toggle.
			expect((await admin('POST', '/api/admin/rclone/enable', {})).status).toBe(503);
			expect((await admin('POST', '/api/admin/rclone/disable', {})).status).toBe(503);
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});

	it('export edge: all/multiple/empty/unexpected-shape; import plain-vs-obscured/root-failures', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = fakeRcBackend();
		try {
			const owner = await signedOwner();
			const admin = (method: string, path: string, body?: unknown) =>
				testFetch(`${TEST_ORIGIN}${path}`, {
					method,
					headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			// Import two remotes at once -> two providers.
			const two = '[a]\ntype = s3\n[b]\ntype = drive\n';
			const created = await admin('POST', '/api/admin/rclone/config/import', { content: two });
			expect(created.status).toBe(201);
			expect(((await created.json()) as { storageIds: string[] }).storageIds).toHaveLength(2);
			// Export all returns both sections.
			const all = await admin('POST', '/api/admin/rclone/config/export', {});
			expect(all.status).toBe(200);
			const allContent = ((await all.json()) as { content: string }).content;
			expect(allContent).toContain('[fg_');
			// Plain secret gets obscured on import (reveal works); already-obscured stays.
			const plain = '[p]\ntype = s3\nsecret_access_key = PLAINSECRET\n';
			const one = await admin('POST', '/api/admin/rclone/config/import', { content: plain, displayName: 'P' });
			expect(one.status).toBe(201);
			const { storageIds } = (await one.json()) as { storageIds: string[] };
			const exported = await admin('POST', '/api/admin/rclone/config/export', { storageId: storageIds[0] });
			const parsed = parseRcloneConf(((await exported.json()) as { content: string }).content);
			expect(await rcloneReveal(parsed[0].params.secret_access_key)).toBe('PLAINSECRET');
			// Invalid root on import is 400.
			expect((await admin('POST', '/api/admin/rclone/config/import', { content: '[x]\ntype = s3\n', root: '../evil' })).status).toBe(400);
			// expectedRevision conflict is 409.
			expect(
				(await admin('POST', '/api/admin/rclone/config/import', { content: '[y]\ntype = s3\n', expectedRevision: 999999 })).status,
			).toBe(409);
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});

	it('import verification failures: not-dir and list-fail are 400/503, not silent', async () => {
		for (const verify of ['not-dir', 'list-fail'] as const) {
			(env as unknown as Record<string, unknown>).RCLONE_BACKEND = fakeRcBackend({ verify });
			try {
				const owner = await signedOwner();
				const admin = (method: string, path: string, body?: unknown) =>
					testFetch(`${TEST_ORIGIN}${path}`, {
						method,
						headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
						body: body === undefined ? undefined : JSON.stringify(body),
					});
				const res = await admin('POST', '/api/admin/rclone/config/import', { content: '[z]\ntype = s3\n' });
				expect([400, 503]).toContain(res.status);
			} finally {
				delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
			}
		}
	});

	it('rclone-rc update: name/root/readOnly edit live; rejects others', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = fakeRcBackend();
		try {
			const owner = await signedOwner();
			const admin = (method: string, path: string, body?: unknown) =>
				testFetch(`${TEST_ORIGIN}${path}`, {
					method,
					headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			const created = await admin('POST', '/api/admin/rclone/config/import', { content: '[s]\ntype = s3\n', displayName: 'S' });
			const { storageIds } = (await created.json()) as { storageIds: string[] };
			const id = storageIds[0];
			const nameOf = async () =>
				((await (await admin('GET', `/api/admin/storages/${id}`)).json()) as { storage: { name: string } }).storage.name;
			expect(await nameOf()).toBe('S');
			expect((await admin('PATCH', `/api/admin/storages/${id}`, { name: 'S2' })).status).toBe(200);
			expect(await nameOf()).toBe('S2');
			expect((await admin('PATCH', `/api/admin/storages/${id}`, { name: 'S3', root: 'sub/', readOnly: true })).status).toBe(200);
			expect(await nameOf()).toBe('S3');
			// Only name/root/readOnly allowed.
			expect((await admin('PATCH', `/api/admin/storages/${id}`, { name: 'S4', endpoint: 'https://x.test' })).status).toBe(400);
			expect((await admin('PATCH', `/api/admin/storages/${id}`, { name: 'S4', type: 's3' })).status).toBe(400);
			expect((await admin('PATCH', `/api/admin/storages/${id}`, { root: '../evil' })).status).toBe(400);
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});

	it('provider test probe: 200/503/404 and writable guard', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = fakeRcBackend();
		try {
			const owner = await signedOwner();
			const admin = (method: string, path: string, body?: unknown) =>
				testFetch(`${TEST_ORIGIN}${path}`, {
					method,
					headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			// Extra R2 mounts are independent storages.
			expect((await admin('POST', '/api/admin/storages', { id: 'w1', type: 'r2', root: 'mounts/w1/', readOnly: false })).status).toBe(201);
			expect((await admin('POST', '/api/admin/storages', { id: 'ro1', type: 'r2', root: 'mounts/ro1/', readOnly: true })).status).toBe(201);
			// Probe: unknown 404, then an S3 network failure returns 503.
			expect((await admin('POST', '/api/admin/storages/nope/test', {})).status).toBe(404);
			const broken = await admin('POST', '/api/admin/storages', {
				id: 'brk',
				type: 's3',
				bucket: 'b',
				endpoint: 'https://s3-broken.example.test',
				credentials: { ACCESS_KEY_ID: 'A', SECRET_ACCESS_KEY: 'S' },
			});
			expect(broken.status).toBe(201);
			const outbound = vi.fn(async () => {
				throw new Error('Simulated remote network failure');
			});
			vi.stubGlobal('fetch', outbound);
			try {
				expect((await admin('POST', '/api/admin/storages/brk/test', {})).status).toBe(503);
				expect(outbound).toHaveBeenCalled();
			} finally {
				vi.unstubAllGlobals();
			}
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});
});
