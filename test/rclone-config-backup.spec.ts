import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { setupTestEnvironment, ownerSignIn, testFetch, TEST_ORIGIN, TEST_OWNER_PASSWORD } from './utils/test-setup';
import { createRcDriver } from '../src/worker/rclone/driver';
import { parseRcloneConf } from '../src/worker/rclone/config-backup';
import { rcloneReveal } from '../src/worker/rclone/obscure';

function fakeBackend() {
	const remotes = new Map<string, { type: string; params: Record<string, string> }>();
	const rc = {
		epoch: 'test-epoch',
		async call(method: string, body: Record<string, unknown>) {
			if (method === 'config/dump') {
				const out: Record<string, unknown> = {};
				for (const [name, entry] of remotes) out[name] = { type: entry.type, ...entry.params };
				return out;
			}
			if (method === 'config/create') {
				const name = body.name as string;
				const type = body.type as string;
				const params = (body.parameters ?? {}) as Record<string, string>;
				if (remotes.has(name)) throw new Error('exists');
				remotes.set(name, { type, params: { ...params } });
				return {};
			}
			if (method === 'config/update') {
				const name = body.name as string;
				const params = (body.parameters ?? {}) as Record<string, string>;
				const existing = remotes.get(name);
				if (!existing) throw new Error('missing');
				remotes.set(name, { type: existing.type, params: { ...existing.params, ...params } });
				return {};
			}
			if (method === 'config/delete') {
				remotes.delete(body.name as string);
				return {};
			}
			if (method === 'config/listremotes') return { remotes: [...remotes.keys()] };
			if (method === 'operations/fsinfo') return {};
			throw new Error(`unexpected ${method}`);
		},
		async read(): Promise<Response> {
			throw new Error('not used');
		},
	};
	return {
		supported: true,
		status: async () => ({ installed: true, version: 'v1.72.1', enabled: true, permitted: true, phase: 'running' }),
		latestVersion: async () => 'v1.72.1',
		install: async () => {
			throw new Error('not used');
		},
		update: async () => {
			throw new Error('not used');
		},
		client: () => rc,
		driver: (name: string, root: string) => createRcDriver(rc as never, name, root),
		__remotes: remotes,
	};
}

// Fake driver stat/list must succeed for verification: our fake RC has no
// operations/list/stat handlers, so override driver to always verify.
function verifyingBackend() {
	const base = fakeBackend();
	return {
		...base,
		driver: () => ({
			stat: async () => ({ path: '', name: '', kind: 'directory' as const }),
			list: async () => ({ entries: [], cursor: null }),
		}),
	};
}

describe('rclone.conf universal backup (export/import)', () => {
	beforeEach(async () => {
		await setupTestEnvironment();
	});

	async function signedOwner() {
		const owner = await ownerSignIn();
		// Rclone mutating APIs require a recent re-entry, not just a login.
		const reauth = await testFetch(`${TEST_ORIGIN}/api/auth/reauth/password`, {
			method: 'POST',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
			body: JSON.stringify({ password: TEST_OWNER_PASSWORD }),
		});
		expect(reauth.status).toBe(200);
		return owner;
	}

	it('imports a pasted rclone.conf snippet and exports it back universally', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = verifyingBackend();
		try {
			const owner = await signedOwner();
			const admin = (method: string, path: string, body?: unknown) =>
				testFetch(`${TEST_ORIGIN}${path}`, {
					method,
					headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			const conf = `[mygdrive]
type = drive
client_id = test-id
client_secret = test-secret
token = {"access_token":"AT","token_type":"Bearer"}
`;
			const imported = await admin('POST', '/api/admin/rclone/config/import', {
				content: conf,
				displayName: 'My Drive',
				root: '',
			});
			expect(imported.status).toBe(201);
			const { storageIds } = (await imported.json()) as { storageIds: string[] };
			expect(storageIds).toHaveLength(1);
			const exported = await admin('POST', '/api/admin/rclone/config/export', { storageId: storageIds[0] });
			expect(exported.status).toBe(200);
			const { filename, content } = (await exported.json()) as { filename: string; content: string };
			expect(filename).toMatch(/\.conf$/);
			// Universal format: another rclone client can paste this verbatim.
			expect(content).toContain('[My_Drive]');
			expect(content).toContain('type = drive');
			expect(content).toContain('client_id = test-id');
			// Re-importing the exported snippet creates a second provider (backup restore).
			const reimported = await admin('POST', '/api/admin/rclone/config/import', { content });
			expect(reimported.status).toBe(201);
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});

	it('replaces auth in place via pasted snippet', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = verifyingBackend();
		try {
			const owner = await signedOwner();
			const admin = (method: string, path: string, body?: unknown) =>
				testFetch(`${TEST_ORIGIN}${path}`, {
					method,
					headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			const first = `[s1]
type = s3
provider = AWS
access_key_id = AAA
secret_access_key = BBB
`;
			const created = await admin('POST', '/api/admin/rclone/config/import', { content: first, displayName: 'S3 A' });
			expect(created.status).toBe(201);
			const { storageIds } = (await created.json()) as { storageIds: string[] };
			const replacement = `[s1]
type = s3
provider = AWS
access_key_id = CCC
secret_access_key = DDD
`;
			const replaced = await admin('POST', '/api/admin/rclone/config/import', { content: replacement, storageId: storageIds[0] });
			expect(replaced.status).toBe(200);
			const exported = await admin('POST', '/api/admin/rclone/config/export', { storageId: storageIds[0] });
			const { content } = (await exported.json()) as { content: string };
			// True secrets are stored obscured (same as any rclone client): reveal to
			// verify replacement. The access key id is a plain identifier and stays plain.
			const parsed = parseRcloneConf(content);
			expect(parsed).toHaveLength(1);
			expect(parsed[0].params.access_key_id).toBe('CCC');
			expect(await rcloneReveal(parsed[0].params.secret_access_key)).toBe('DDD');
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});

	it('requires a share decision before changing an rclone root or importing replacement config', async () => {
		(env as unknown as Record<string, unknown>).RCLONE_BACKEND = verifyingBackend();
		try {
			const owner = await signedOwner();
			const admin = (method: string, path: string, body: unknown) =>
				testFetch(`${TEST_ORIGIN}${path}`, {
					method,
					headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
					body: JSON.stringify(body),
				});
			const conf = '[drive]\ntype = drive\nclient_id = first\n';
			const created = await admin('POST', '/api/admin/rclone/config/import', { content: conf });
			const { storageIds } = (await created.json()) as { storageIds: string[] };
			const storageId = storageIds[0];
			const share = await admin('POST', '/api/admin/files/share', { storageId, paths: ['folder'] });
			expect(share.status).toBe(200);
			const rootChange = await admin('PATCH', `/api/admin/storages/${storageId}`, { root: 'other' });
			expect(rootChange.status).toBe(409);
			const rootError = (await rootChange.json()) as { code: string; error: string };
			expect(rootError.code).toBe('SHARES_CONFIRMATION_REQUIRED');
			const ids = (JSON.parse(rootError.error) as { sessionId: string }[]).map((item) => item.sessionId).sort();
			const replacement = '[drive]\ntype = drive\nclient_id = changed\n';
			const imported = await admin('POST', '/api/admin/rclone/config/import', { content: replacement, storageId, root: 'other' });
			expect(imported.status).toBe(409);
			const before = await admin('POST', '/api/admin/rclone/config/export', { storageId });
			expect(((await before.json()) as { content: string }).content).toContain('client_id = first');
			expect(
				(
					await admin('POST', '/api/admin/rclone/config/import', {
						content: replacement,
						storageId,
						root: 'other',
						shareDecision: 'keep',
						shareIds: ids,
					})
				).status,
			).toBe(200);
			const after = await admin('POST', '/api/admin/rclone/config/export', { storageId });
			expect(((await after.json()) as { content: string }).content).toContain('client_id = changed');
		} finally {
			delete (env as unknown as Record<string, unknown>).RCLONE_BACKEND;
		}
	});
});
