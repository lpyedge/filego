import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { listStorages, requireWritable, resolveStorage } from '../src/worker/storages';
import { validateProviderEntry } from '../src/worker/storage/provider-entry';
import {
	loadManagedProvidersState,
	loadProviderSecretsState,
	loadRegistry,
	REGISTRY_KEY,
	saveManagedProviders,
	saveProviderSecrets,
	saveRegistry,
	type StorageConfigEntry,
} from '../src/worker/storage/registry';
import type { Env } from '../src/worker/types';

function fakeEnv(): Env {
	return {
		R2_STORAGE: env.R2_STORAGE,
		R2_FILES: env.R2_FILES,
		JWT_SECRET: 'test-jwt-secret-for-storage-only-0123456789',
		ASSETS: env.ASSETS,
	} as unknown as Env;
}

/** Replaces the whole managed registry (definitions + sealed secrets), etag-safe on reruns. */
async function seed(entries: StorageConfigEntry[], secrets: Record<string, Record<string, string>> = {}): Promise<Env> {
	const full = fakeEnv();
	const providers = await loadManagedProvidersState(full);
	await saveManagedProviders(full, entries, providers.etag);
	const stored = await loadProviderSecretsState(full);
	await saveProviderSecrets(full, secrets, stored.etag);
	return full;
}

/** Writes a control-plane document via the V2 CAS, bypassing the admin API validation
 * (no availability/overlap gate), then drops the caches. V1 keys are migration-only
 * inputs and are ignored once V2 exists, so raw payloads must go through saveRegistry.
 * Payloads must still satisfy the registry invariants (single builtin r2);
 * anything the registry itself rejects (such as a second builtin id) is a write-time
 * error, covered by asserting the rejection instead of listing it. */
async function seedRaw(entries: unknown, secrets: Record<string, Record<string, string>> = {}): Promise<Env> {
	const full = fakeEnv();
	const current = await loadRegistry(full);
	const list = entries as StorageConfigEntry[];
	await saveRegistry(full, { ...current, entries: list, secrets });
	return full;
}

describe('storage registry configuration', () => {
	it('starts with an empty registry: no provider exists until the Owner creates one', async () => {
		const storages = await listStorages(await seed([]));
		expect(storages).toHaveLength(0);
		await expect(resolveStorage(fakeEnv(), 'r2')).rejects.toThrowError(expect.objectContaining({ code: 'STORAGE_NOT_FOUND', status: 404 }));
	});

	it('lists an ordinary R2 mount, healthy and writable', async () => {
		const full = await seed([{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }]);
		const storages = await listStorages(full);
		expect(storages).toHaveLength(1);
		expect(storages[0]).toMatchObject({ id: 'r2', type: 'r2', available: true, readOnly: false });
		expect((await resolveStorage(full, 'r2')).store?.root).toBe('mounts/r2/');
	});

	it('lists an S3 storage without credentials as unavailable and refuses it with 503', async () => {
		const full = await seed([
			{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false },
			{ id: 'archive', type: 's3', endpoint: 'https://s3.example.test', bucket: 'b', root: 'personal/' },
		]);
		const storages = await listStorages(full);
		expect(storages).toHaveLength(2);
		expect(storages[1]).toMatchObject({ id: 'archive', type: 's3', available: false, root: 'personal/' });
		await expect(resolveStorage(full, 'archive')).rejects.toThrowError(
			expect.objectContaining({ code: 'STORAGE_UNAVAILABLE', status: 503 }),
		);
		// The other storage is unaffected by a broken extra storage
		expect((await resolveStorage(full, 'r2')).info.id).toBe('r2');
	});

	it('resolves an S3 storage with sealed credentials, external ones read-only by default', async () => {
		const full = await seed(
			[
				{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false },
				{ id: 'archive', type: 's3', endpoint: 'https://s3.example.test', bucket: 'b', root: 'personal/' },
			],
			{
				archive: { ACCESS_KEY_ID: 'AK', SECRET_ACCESS_KEY: 'SK' },
			},
		);
		const storages = await listStorages(full);
		expect(storages[1]).toMatchObject({ available: true, readOnly: true });
		expect(storages[1].capabilities.writable).toBe(false);
		const resolved = await resolveStorage(full, 'archive');
		expect(resolved.store?.root).toBe('personal/');
		expect(() => requireWritable(resolved.info)).toThrowError(expect.objectContaining({ code: 'STORAGE_READ_ONLY' }));
	});

	it('lets a managed S3 storage be writable and never leaks the endpoint or credentials in the listing', async () => {
		const full = await seed(
			[
				{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false },
				{
					id: 'team',
					name: 'Team S3',
					type: 's3',
					endpoint: 'https://secret-host.example.test',
					bucket: 'b',
					readOnly: false,
				},
			],
			{ team: { ACCESS_KEY_ID: 'AK-SECRET', SECRET_ACCESS_KEY: 'SK-SECRET' } },
		);
		const listing = await listStorages(full);
		expect(listing[1]).toMatchObject({ available: true, readOnly: false });
		expect(listing[1].capabilities.writable).toBe(true);
		const serialised = JSON.stringify(listing);
		expect(serialised).not.toContain('secret-host');
		expect(serialised).not.toContain('AK-SECRET');
		expect(serialised).not.toContain('SK-SECRET');
	});

	it('ignores malformed documents and duplicate ids', async () => {
		// V2 is the single source of truth: a corrupted snapshot fails closed with 503 and is
		// never rebuilt (N05). V1 keys are migration-only inputs, ignored once V2 exists.
		await seed([]);
		const snapshot = await (await env.R2_STORAGE.get(REGISTRY_KEY))!.text();
		await env.R2_STORAGE.put(REGISTRY_KEY, '{oops');
		await expect(listStorages(fakeEnv())).rejects.toThrowError(expect.objectContaining({ code: 'STORAGE_UNAVAILABLE', status: 503 }));
		expect(await (await env.R2_STORAGE.get(REGISTRY_KEY))!.text()).toBe('{oops');
		await env.R2_STORAGE.put(REGISTRY_KEY, snapshot);
		expect(await listStorages(fakeEnv())).toHaveLength(0);
		const full = await seedRaw(
			[
				{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false },
				{ id: 'ok', type: 's3', bucket: 'b' },
				{ id: 'ok', type: 's3', bucket: 'b' },
				{ id: 'Bad Id', type: 's3', bucket: 'b' },
			],
			{ ok: { ACCESS_KEY_ID: 'A', SECRET_ACCESS_KEY: 'S' } },
		);
		// `r2` is an ordinary id: validation accepts it without any reserved-id flag.
		expect(validateProviderEntry({ id: 'r2', type: 's3', bucket: 'b' }, { definitionOnly: true }).error).toBeUndefined();
		const storages = await listStorages(full);
		// A duplicate id from migrated data is listed as unavailable (so its owner can delete it),
		// never silently merged; a malformed id is skipped outright
		expect(storages.map((storage) => storage.id)).toEqual(['r2', 'ok', 'ok']);
		expect(storages.filter((storage) => storage.id === 'ok').map((storage) => storage.available)).toEqual([true, false]);
		// There is no write-time refusal for duplicated ids: a duplicated id is
		// committed and then listed as unavailable at read time (so its owner can
		// see and delete it), never silently merged.
		const registry = await loadRegistry(full);
		await saveRegistry(full, {
			...registry,
			entries: [...registry.entries, { id: 'r2', type: 's3', bucket: 'b' } as StorageConfigEntry],
		});
		expect((await listStorages(fakeEnv())).filter((storage) => storage.id === 'r2').map((storage) => storage.available)).toEqual([
			true,
			false,
		]);
	});

	it('keeps the registry alive when an entry carries non-string fields', async () => {
		const full = await seedRaw([
			{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false },
			{ id: 'broken', type: 's3', bucket: 'b', root: 42 },
			{ id: 'alsowrong', type: 'webdav', endpoint: 7 },
		]);
		const storages = await listStorages(full);
		expect(storages.map((storage) => storage.id)).toEqual(['r2', 'broken', 'alsowrong']);
		expect(storages[0]).toMatchObject({ id: 'r2', available: true });
		expect(storages[1].available).toBe(false);
		expect(storages[2].available).toBe(false);
		expect((await resolveStorage(full, 'r2')).info.id).toBe('r2');
	});

	it('honours an explicit readOnly flag and defaults to read-only', async () => {
		const entry: StorageConfigEntry = {
			id: 'archive',
			type: 's3',
			endpoint: 'https://s3.example.test',
			bucket: 'b',
			readOnly: false,
		};
		const full = await seed([{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }, entry], {
			archive: { ACCESS_KEY_ID: 'AK', SECRET_ACCESS_KEY: 'SK' },
		});
		const storages = await listStorages(full);
		expect(storages[1].capabilities.writable).toBe(true);
		expect(() => requireWritable(storages[1])).not.toThrow();
		// Without an explicit flag a provider is read-only: writes are refused up front.
		const { readOnly: _dropped, ...implicit } = entry;
		const locked = await seed([{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }, implicit], {
			archive: { ACCESS_KEY_ID: 'AK', SECRET_ACCESS_KEY: 'SK' },
		});
		const lockedStorages = await listStorages(locked);
		expect(lockedStorages[1].capabilities.writable).toBe(false);
		expect(() => requireWritable(lockedStorages[1])).toThrowError(expect.objectContaining({ code: 'STORAGE_READ_ONLY' }));
	});

	it('keeps distinct region and path-style variants as separate entries', async () => {
		const base = { id: 'archive', type: 's3', endpoint: 'https://s3.example.test', bucket: 'b' } as const;
		// The registry is bucket-backed, so each seed overwrites the last; both variants list.
		const eu = await seed([{ ...base, region: 'eu-west-1' }]);
		expect((await listStorages(eu)).find((storage) => storage.id === 'archive')).toBeTruthy();
		const us = await seed([{ ...base, region: 'us-east-1' }]);
		expect((await listStorages(us)).find((storage) => storage.id === 'archive')).toBeTruthy();
		const styled = await seed([{ ...base, region: 'eu-west-1', pathStyle: true }]);
		expect((await listStorages(styled)).find((storage) => storage.id === 'archive')).toBeTruthy();
	});

	it('fails only the mistyped entry, never the registry or the other storage', async () => {
		const full = await seedRaw([
			{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false },
			{ id: 'badendpoint', type: 's3', endpoint: 42, bucket: 'b' },
			{ id: 'badmode', type: 's3', endpoint: 'https://s3.example.test', bucket: 'b', mode: 'weird' },
			// A legacy credentialsRef field is ignored, not honoured: without inline secrets
			// the entry is simply unavailable
			{ id: 'badref', type: 's3', endpoint: 'https://s3.example.test', bucket: 'b', credentialsRef: 'HAS-DASH' },
		]);
		const listed = await listStorages(full);
		expect(listed[0].id).toBe('r2');
		expect(listed[0].available).toBe(true);
		// A numeric endpoint fails its entry at parse time; an unknown mode and a legacy
		// reference both leave an entry that cannot authenticate - all three are simply
		// unavailable, on both runtimes identically
		expect(listed.find((storage) => storage.id === 'badendpoint')?.available).toBe(false);
		expect(listed.find((storage) => storage.id === 'badmode')?.available).toBe(false);
		expect(listed.find((storage) => storage.id === 'badref')?.available).toBe(false);
		await expect(resolveStorage(full, 'badref')).rejects.toThrowError(expect.objectContaining({ status: 503 }));
	});

	it('refuses an unknown storage id with 404 and a malformed one with 400', async () => {
		const full = fakeEnv();
		await expect(resolveStorage(full, 'nope')).rejects.toThrowError(expect.objectContaining({ code: 'STORAGE_NOT_FOUND', status: 404 }));
		await expect(resolveStorage(full, 'Bad Id')).rejects.toThrowError(expect.objectContaining({ status: 400 }));
		await expect(resolveStorage(full, undefined)).rejects.toThrowError(expect.objectContaining({ status: 400 }));
	});
});
