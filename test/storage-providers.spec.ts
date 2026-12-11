import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { listStorages, resolveStorage } from '../src/worker/storages';
import {
	loadManagedProvidersState,
	loadProviderSecretsState,
	saveManagedProviders,
	saveProviderSecrets,
	type StorageConfigEntry,
} from '../src/worker/storage/registry';
import type { Env } from '../src/worker/types';
import { ownerSignIn, setupTestEnvironment, testFetch, TEST_ORIGIN, userBucket } from './utils/test-setup';

/**
 * File provider mounts: an extra R2 prefix on the same bucket, and rclone gateways
 * reached through `rclone serve webdav`. An R2 root is the bound directory for that
 * id: any non-empty prefix except control-plane ranges. Same-directory bindings
 * are allowed; resolution is always live by id.
 */
function fakeEnv(extra: Record<string, unknown> = {}): Env {
	return {
		R2_STORAGE: env.R2_STORAGE,
		R2_FILES: env.R2_FILES,
		JWT_SECRET: 'test-jwt-secret-for-providers-only-0123456789',
		ASSETS: env.ASSETS,
		...extra,
	} as unknown as Env;
}

/** Replaces the whole managed registry (definitions + sealed secrets). */
async function seed(entries: StorageConfigEntry[], secrets: Record<string, Record<string, string>> = {}): Promise<Env> {
	const full = fakeEnv();
	const providers = await loadManagedProvidersState(full);
	await saveManagedProviders(full, entries, providers.etag);
	const stored = await loadProviderSecretsState(full);
	await saveProviderSecrets(full, secrets, stored.etag);
	return full;
}

describe('extra R2 mounts', () => {
	it('shares the same bucket under its own mounts/<id>/ prefix', async () => {
		const full = await seed([
			{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false },
			{ id: 'photos', type: 'r2', root: 'mounts/photos/', readOnly: false },
		]);
		const info = (await listStorages(full)).find((storage) => storage.id === 'photos');
		expect(info).toMatchObject({ available: true, readOnly: false, root: 'mounts/photos/' });
		expect(info?.capabilities.versionBoundRead).toBe(true);
		const resolved = await resolveStorage(full, 'photos');
		expect(resolved.store?.root).toBe('mounts/photos/');
		expect((await resolveStorage(full, 'r2')).store?.root).toBe('mounts/r2/');
		// The same bucket, disjoint prefixes: nothing written under mounts/photos/ shows under mounts/r2/
		await setupTestEnvironment();
		await resolved.store?.bucket.put('mounts/photos/probe.txt', 'x');
		expect(await userBucket().head('mounts/photos/probe.txt')).not.toBeNull();
		expect(await userBucket().head('mounts/r2/probe.txt')).toBeNull();
	});

	it('refuses an empty or control-plane root', async () => {
		for (const root of ['', 'sessions/', 'auth/owner.json']) {
			const full = await seed([{ id: 'photos', type: 'r2', root }]);
			expect((await listStorages(full)).find((storage) => storage.id === 'photos')?.available, root).toBe(false);
			await expect(resolveStorage(full, 'photos')).rejects.toThrowError(expect.objectContaining({ status: 503 }));
		}
		// Ordinary prefixes are all bindable, including the legacy files/ prefix.
		for (const root of ['files/', 'files/sub/', 'files/photos/', 'aaa/bbb/', 'mounts/photos/']) {
			const full = await seed([{ id: 'photos', type: 'r2', root }]);
			expect((await listStorages(full)).find((storage) => storage.id === 'photos')?.available, root).toBe(true);
		}
	});

	it('allows any non-reserved R2 prefix and same-directory bindings', async () => {
		const full = await seed([
			{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false },
			{ id: 'photos', type: 'r2', root: 'files/photos/', readOnly: false },
			{ id: 'alias', type: 'r2', root: 'files/photos/', readOnly: false },
		]);
		expect((await listStorages(full)).find((storage) => storage.id === 'photos')).toMatchObject({ available: true });
		expect((await listStorages(full)).find((storage) => storage.id === 'alias')).toMatchObject({ available: true });
		// The other mount is unaffected by the extra mount
		expect((await resolveStorage(full, 'r2')).info.id).toBe('r2');
	});
});

describe('retired rclone gateways', () => {
	// The legacy `rclone serve webdav` gateway type is retired: the admin API refuses
	// to create it, and an entry smuggled past the API is skipped instead of resolved.
	const LEGACY = {
		id: 'gdrive',
		name: 'GDrive',
		type: 'rclone',
		endpoint: 'https://rclone.example.test/',
		remote: 'gdrive:backup',
		readOnly: true,
	} as unknown as StorageConfigEntry;

	it('skips a legacy entry instead of resolving it through a driver', async () => {
		const full = await seed([LEGACY], { gdrive: { USERNAME: 'u', PASSWORD: 'p' } });
		expect((await listStorages(full)).find((storage) => storage.id === 'gdrive')).toBeUndefined();
		await expect(resolveStorage(full, 'gdrive')).rejects.toThrowError(expect.objectContaining({ status: 404, code: 'STORAGE_NOT_FOUND' }));
	});

	it('lists a plain WebDAV entry on the same endpoint', async () => {
		const webdavEntry: StorageConfigEntry = {
			id: 'gdrive',
			type: 'webdav',
			endpoint: 'https://rclone.example.test/',
			readOnly: true,
		};
		const full = await seed([webdavEntry]);
		expect((await listStorages(full)).find((storage) => storage.id === 'gdrive')).toMatchObject({ id: 'gdrive' });
	});
});

describe('POST /api/admin/storages/{id}/test', () => {
	it('probes an extra R2 mount without moving any bytes', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		const created = await testFetch(`${TEST_ORIGIN}/api/admin/storages`, {
			method: 'POST',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
			body: JSON.stringify({ id: 'photos', type: 'r2', root: 'mounts/photos/', readOnly: false }),
		});
		expect(created.status).toBe(201);
		const response = await testFetch(`${TEST_ORIGIN}/api/admin/storages/photos/test`, {
			method: 'POST',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken },
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as { id: string; available: boolean; entries: number; latencyMs: number };
		expect(body).toMatchObject({ id: 'photos', available: true });
		expect(typeof body.entries).toBe('number');
		expect(typeof body.latencyMs).toBe('number');
	});

	it('answers 404 for an unknown storage and 503 for a broken one', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		const missing = await testFetch(`${TEST_ORIGIN}/api/admin/storages/nope/test`, {
			method: 'POST',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken },
		});
		expect(missing.status).toBe(404);
		// A half-filled credential set is refused at creation time now: WebDAV needs
		// both a username and a password (or a token), so nothing half-configured is stored.
		const halfFilled = await testFetch(`${TEST_ORIGIN}/api/admin/storages`, {
			method: 'POST',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
			body: JSON.stringify({
				id: 'nas',
				type: 'webdav',
				endpoint: 'https://nas.example.test/dav/',
				credentials: { USERNAME: 'u' },
			}),
		});
		expect(halfFilled.status).toBe(400);
		// A well-formed entry is stored; a deterministic network failure makes the probe unavailable.
		const created = await testFetch(`${TEST_ORIGIN}/api/admin/storages`, {
			method: 'POST',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
			body: JSON.stringify({
				id: 'broken',
				type: 's3',
				endpoint: 'https://s3-broken.example.test',
				bucket: 'broken-bucket',
				credentials: { ACCESS_KEY_ID: 'A', SECRET_ACCESS_KEY: 'S' },
			}),
		});
		expect(created.status).toBe(201);
		const outbound = vi.fn(async () => {
			throw new Error('Simulated remote network failure');
		});
		vi.stubGlobal('fetch', outbound);
		try {
			const broken = await testFetch(`${TEST_ORIGIN}/api/admin/storages/broken/test`, {
				method: 'POST',
				headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken },
			});
			expect(broken.status).toBe(503);
			expect(outbound).toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe('Owner-managed providers (graphical add/delete)', () => {
	async function admin(method: string, path: string, owner: { cookie: string; csrfToken: string }, body?: unknown): Promise<Response> {
		return testFetch(`${TEST_ORIGIN}${path}`, {
			method,
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	it('browses server directories for the local path picker when the runtime provides them', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		// The Workers runtime has no filesystem browser: the picker falls back to manual input
		expect((await admin('GET', '/api/admin/storages/local-tree', owner)).status).toBe(501);
		expect((await admin('POST', '/api/admin/storages/local-tree', owner, { parent: '/', name: 'x' })).status).toBe(501);
		expect((await testFetch(`${TEST_ORIGIN}/api/admin/storages/local-tree`)).status).toBe(401);
		(env as unknown as Record<string, unknown>).SERVER_DIR_BROWSER = async (input: string | undefined) => ({
			path: input ?? '/',
			parent: null,
			entries: [{ name: 'mnt', path: '/mnt' }],
			truncated: false,
		});
		(env as unknown as Record<string, unknown>).SERVER_DIR_MKDIR = async (parent: string, name: string) => ({
			path: `${parent}/${name}`,
		});
		try {
			const ok = await admin('GET', '/api/admin/storages/local-tree?path=%2F', owner);
			expect(ok.status).toBe(200);
			expect(await ok.json()).toMatchObject({ path: '/', entries: [{ name: 'mnt', path: '/mnt' }] });
			const listed = (await (await admin('GET', '/api/admin/storages', owner)).json()) as { runtime: string };
			// The listing reports the composed runtime services kind (worker here), not the
			// presence of the server directory browser hook used by the picker above.
			expect(listed.runtime).toBe('worker');
			const created = await admin('POST', '/api/admin/storages/local-tree', owner, { parent: '/mnt', name: 'photos' });
			expect(created.status).toBe(200);
			expect(await created.json()).toMatchObject({ path: '/mnt/photos' });
			const bad = await admin('POST', '/api/admin/storages/local-tree', owner, { parent: '/mnt' });
			expect(bad.status).toBe(400);
		} finally {
			delete (env as unknown as Record<string, unknown>).SERVER_DIR_BROWSER;
			delete (env as unknown as Record<string, unknown>).SERVER_DIR_MKDIR;
		}
	});

	it('creates, lists, probes and deletes an extra R2 mount', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		expect((await admin('POST', '/api/admin/storages', owner, { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false })).status).toBe(
			201,
		);
		const created = await admin('POST', '/api/admin/storages', owner, {
			id: 'photos',
			name: 'Photos',
			type: 'r2',
			root: 'mounts/photos/',
			readOnly: true,
		});
		expect(created.status).toBe(201);
		expect(((await created.json()) as { storage: { source: string; available: boolean } }).storage).toMatchObject({
			source: 'managed',
			available: true,
		});
		const listed = (await (await admin('GET', '/api/admin/storages', owner)).json()) as {
			storages: { id: string; source: string }[];
			runtime: string;
		};
		expect(listed.storages.find((storage) => storage.id === 'photos')).toMatchObject({ source: 'managed' });
		expect(listed.storages.find((storage) => storage.id === 'r2')).toMatchObject({ source: 'managed' });
		// The test runtime is Workers: no local filesystem binding exists
		expect(listed.runtime).toBe('worker');
		const probe = await admin('POST', '/api/admin/storages/photos/test', owner, {});
		expect(probe.status).toBe(200);
		const removed = await admin('DELETE', '/api/admin/storages/photos', owner);
		expect(removed.status).toBe(200);
		const relisted = (await (await admin('GET', '/api/admin/storages', owner)).json()) as {
			storages: { id: string }[];
		};
		expect(relisted.storages.some((storage) => storage.id === 'photos')).toBe(false);
	});

	it('refuses duplicates and structural problems', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		// Arbitrary non-reserved R2 prefixes are bindable, including same-directory ones.
		for (const body of [
			{ id: 'r2', type: 'r2', root: 'photos/' },
			{ id: 'photos', type: 'r2', root: 'files/' },
		]) {
			const ok = await admin('POST', '/api/admin/storages', owner, body);
			expect(ok.status, JSON.stringify(body)).toBe(201);
			expect((await admin('DELETE', `/api/admin/storages/${(body as { id: string }).id}`, owner)).status).toBe(200);
		}
		for (const body of [
			{ id: 'Bad Id', type: 'r2', root: 'photos/' },
			{ id: 'docs', type: 'local', root: 'relative/path' },
			{ id: 'arc', type: 's3' },
			{ id: 'arc', type: 's3', bucket: 'b' },
			{ id: 'nas', type: 'webdav', endpoint: 'not a url' },
		]) {
			const response = await admin('POST', '/api/admin/storages', owner, body);
			expect(response.status, JSON.stringify(body)).toBe(400);
		}
		// An S3 entry without inline secrets is refused; with them it is stored
		const missing = await admin('POST', '/api/admin/storages', owner, { id: 'arc', type: 's3', bucket: 'b' });
		expect(missing.status).toBe(400);
		const pending = await admin('POST', '/api/admin/storages', owner, {
			id: 'arc',
			type: 's3',
			bucket: 'b',
			credentials: { ACCESS_KEY_ID: 'A', SECRET_ACCESS_KEY: 'S' },
		});
		expect(pending.status).toBe(201);
		const again = await admin('POST', '/api/admin/storages', owner, { id: 'arc', type: 'r2', root: 'arc/' });
		expect(again.status).toBe(400);
	});

	it('deletes any provider including r2, and 404s unknown ones', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		expect((await admin('POST', '/api/admin/storages', owner, { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false })).status).toBe(
			201,
		);
		expect((await admin('DELETE', '/api/admin/storages/r2', owner)).status).toBe(200);
		expect((await admin('DELETE', '/api/admin/storages/nope', owner)).status).toBe(404);
		// Disconnect removes only the provider registration, not files.
		expect(
			(await admin('POST', '/api/admin/storages', owner, { id: 'wid', type: 'r2', root: 'mounts/wid/', readOnly: false })).status,
		).toBe(201);
		await userBucket().put('mounts/wid/keep.txt', 'keep');
		expect((await admin('DELETE', '/api/admin/storages/wid', owner)).status).toBe(200);
		expect(await (await userBucket().get('mounts/wid/keep.txt'))?.text()).toBe('keep');
		// Read-only mounts stay freely deletable.
		expect((await admin('POST', '/api/admin/storages', owner, { id: 'arc', type: 'r2', root: 'mounts/arc/' })).status).toBe(201);
		expect((await admin('DELETE', '/api/admin/storages/arc', owner)).status).toBe(200);
		expect((await admin('DELETE', '/api/admin/storages/arc', owner)).status).toBe(404);
	});

	it('never leaks credentials or endpoints in the listing', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		expect(
			(
				await admin('POST', '/api/admin/storages', owner, {
					id: 'arc',
					type: 's3',
					endpoint: 'https://secret-host.example.test',
					bucket: 'b',
					credentials: { ACCESS_KEY_ID: 'AK-SECRET-VALUE', SECRET_ACCESS_KEY: 'SK-SECRET-VALUE' },
					readOnly: true,
				})
			).status,
		).toBe(201);
		expect(
			(
				await admin('POST', '/api/admin/storages', owner, {
					id: 'nas',
					type: 'webdav',
					endpoint: 'https://secret-nas.example.test/dav/',
					credentials: { USERNAME: 'u', PASSWORD: 'DAV-SECRET-VALUE' },
					readOnly: true,
				})
			).status,
		).toBe(201);
		const listed = await (await admin('GET', '/api/admin/storages', owner)).text();
		for (const secret of ['AK-SECRET-VALUE', 'SK-SECRET-VALUE', 'DAV-SECRET-VALUE', 'secret-host', 'secret-nas']) {
			expect(listed).not.toContain(secret);
		}
	});
});

describe('OAuth linking management API', () => {
	async function admin(method: string, path: string, owner: { cookie: string; csrfToken: string }, body?: unknown): Promise<Response> {
		return testFetch(`${TEST_ORIGIN}${path}`, {
			method,
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	it('refuses to create a legacy rclone gateway: linking runs through the RC wizard', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		const created = await admin('POST', '/api/admin/storages', owner, {
			id: 'gphotos',
			name: 'GPhotos',
			type: 'rclone',
			endpoint: 'https://rclone.example.test/',
			credentials: { CLIENT_ID: 'cid-123', CLIENT_SECRET: 'csecret-456' },
			remote: 'gdrive:backup',
			oauth: { preset: 'gdrive' },
			readOnly: true,
		});
		expect(created.status).toBe(400);
		expect(await created.json()).toMatchObject({ code: 'INVALID_REQUEST' });
	});

	it('has no legacy OAuth paths: status, start and reveal are all 404', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		// Unknown ids, never-created legacy ids, and plain providers without OAuth all miss the router.
		for (const id of ['nope', 'gphotos', 'r2']) {
			const status = await admin('GET', `/api/admin/storages/${id}/oauth`, owner);
			expect(status.status, id).toBe(404);
			await status.text();
			for (const action of ['start', 'reveal']) {
				const response = await admin('POST', `/api/admin/storages/${id}/oauth/${action}`, owner, {});
				expect(response.status, `${id}/${action}`).toBe(404);
				await response.text();
			}
		}
	});
});

describe('Owner-managed provider editing', () => {
	async function admin(method: string, path: string, owner: { cookie: string; csrfToken: string }, body?: unknown): Promise<Response> {
		return testFetch(`${TEST_ORIGIN}${path}`, {
			method,
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	it('edits the display name and rebinds the non-secret definition', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		expect((await admin('POST', '/api/admin/storages', owner, { id: 'arc', type: 'r2', root: 'mounts/arc/' })).status).toBe(201);
		// A name-only edit preserves the binding.
		const patched = await admin('PATCH', '/api/admin/storages/arc', owner, { name: 'Archive' });
		expect(patched.status).toBe(200);
		expect(((await patched.json()) as { storage: { root: string; name: string } }).storage).toMatchObject({
			root: 'mounts/arc/',
			name: 'Archive',
		});
		// Rebinding retains the id but invalidates references to the old binding.
		expect((await admin('PATCH', '/api/admin/storages/arc', owner, { root: 'mounts/arc/sub/', readOnly: false })).status).toBe(200);
		const single = (await (await admin('GET', '/api/admin/storages/arc', owner)).json()) as {
			storage: { id: string };
			definition: { id: string; type: string; root: string } | null;
		};
		expect(single.storage.id).toBe('arc');
		expect(single.definition).toMatchObject({ id: 'arc', type: 'r2', root: 'mounts/arc/sub/' });
	});

	it('merges patched credentials instead of replacing them', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		expect(
			(
				await admin('POST', '/api/admin/storages', owner, {
					id: 'nas',
					type: 'webdav',
					endpoint: 'https://nas.example.test/dav/',
					credentials: { USERNAME: 'u', PASSWORD: 'old' },
				})
			).status,
		).toBe(201);
		// Changing only the password must keep the saved username: blank means keep
		const patched = await admin('PATCH', '/api/admin/storages/nas', owner, { credentials: { PASSWORD: 'new' } });
		expect(patched.status).toBe(200);
		const single = (await (await admin('GET', '/api/admin/storages/nas', owner)).json()) as {
			definition: { credentialsSet: string[] };
			storage: { available: boolean };
		};
		expect(single.definition.credentialsSet.sort()).toEqual(['PASSWORD', 'USERNAME']);
		expect(single.storage.available).toBe(true);
		const listed = await (await admin('GET', '/api/admin/storages', owner)).text();
		expect(listed).not.toContain('new');
		// Clearing travels as {} and drops the whole set
		expect((await admin('PATCH', '/api/admin/storages/nas', owner, { credentials: {} })).status).toBe(200);
		const cleared = (await (await admin('GET', '/api/admin/storages/nas', owner)).json()) as {
			definition: { credentialsSet: string[] };
			storage: { available: boolean };
		};
		expect(cleared.definition.credentialsSet).toEqual([]);
		// No credentials at all means a public gateway, so it stays listed as available
		expect(cleared.storage.available).toBe(true);
	});

	it('refuses id changes, bad values and unknown ids', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		expect((await admin('POST', '/api/admin/storages', owner, { id: 'arc', type: 'r2', root: 'mounts/arc/' })).status).toBe(201);
		expect((await admin('POST', '/api/admin/storages', owner, { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false })).status).toBe(
			201,
		);
		expect((await admin('PATCH', '/api/admin/storages/arc', owner, { id: 'other' })).status).toBe(400);
		expect((await admin('PATCH', '/api/admin/storages/arc', owner, { root: 'sessions/' })).status).toBe(400);
		expect((await admin('PATCH', '/api/admin/storages/r2', owner, { name: 'Primary' })).status).toBe(200);
		expect((await admin('GET', '/api/admin/storages/r2', owner)).status).toBe(200);
		expect((await admin('PATCH', '/api/admin/storages/nope', owner, { root: 'x/' })).status).toBe(404);
		expect((await admin('GET', '/api/admin/storages/nope', owner)).status).toBe(404);
	});
});
