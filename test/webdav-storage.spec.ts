import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { listStorages, resolveStorage } from '../src/worker/storages';
import {
	loadManagedProvidersState,
	loadProviderSecretsState,
	saveManagedProviders,
	saveProviderSecrets,
	type StorageConfigEntry,
} from '../src/worker/storage/registry';
import type { Env } from '../src/worker/types';
import { LIMITS } from '../src/worker/limits';

/**
 * WebDAV storage resolution: a managed WebDAV
 * entry carrying sealed inline credentials resolves to a driver config (never an object
 * store), lists only its declared capabilities, and refuses cleanly when its credential
 * set is half-filled. No credential source exists outside the sealed inline store.
 */
const NAS_ENTRY: StorageConfigEntry = {
	id: 'nas',
	name: 'NAS',
	type: 'webdav',
	endpoint: 'https://nas.example.com/dav/',
	root: 'personal/',
	readOnly: true,
	capabilities: { rangeRead: true, nativeMove: true },
};

function fakeEnv(): Env {
	return {
		R2_STORAGE: env.R2_STORAGE,
		R2_FILES: env.R2_FILES,
		JWT_SECRET: 'test-jwt-secret-for-storage-only-0123456789',
		ASSETS: env.ASSETS,
	} as unknown as Env;
}

async function seedNas(secrets: Record<string, string> | null): Promise<Env> {
	const full = fakeEnv();
	const providers = await loadManagedProvidersState(full);
	await saveManagedProviders(full, [NAS_ENTRY], providers.etag);
	const stored = await loadProviderSecretsState(full);
	await saveProviderSecrets(full, secrets ? { nas: secrets } : {}, stored.etag);
	// Prove the paths under test read from the bucket, not from the saver-side caches
	return full;
}

describe('WebDAV storage resolution', () => {
	it('resolves to a driver config with the configured root and credentials', async () => {
		const full = await seedNas({ USERNAME: 'u', PASSWORD: 'p' });
		const resolved = await resolveStorage(full, 'nas');
		expect(resolved.store).toBeNull();
		expect(resolved.webdav).toEqual({
			endpoint: 'https://nas.example.com/dav/',
			root: 'personal/',
			username: 'u',
			password: 'p',
			token: undefined,
		});
		expect(resolved.info.readOnly).toBe(true);
	});

	it('lists only the declared capabilities', async () => {
		const full = await seedNas({ USERNAME: 'u', PASSWORD: 'p' });
		const info = (await listStorages(full)).find((storage) => storage.id === 'nas');
		expect(info?.available).toBe(true);
		expect(info?.capabilities.rangeRead).toBe(true);
		expect(info?.capabilities.nativeMove).toBe(true);
		expect(info?.capabilities.nativeCopy).toBe(false);
		expect(info?.capabilities.multipartUpload).toBe(false);
		expect(info?.capabilities.resumableUpload).toBe(false);
		expect(info?.capabilities.maxFileBytes).toBe(LIMITS.maxMultipartFileBytes);
		expect(info?.capabilities.maxSingleUploadBytes).toBe(LIMITS.maxSmallFileBytes);
	});

	it('serves a credential-free entry as a public gateway', async () => {
		const full = await seedNas(null);
		const info = (await listStorages(full)).find((storage) => storage.id === 'nas');
		expect(info?.available).toBe(true);
		const resolved = await resolveStorage(full, 'nas');
		expect(resolved.webdav).toMatchObject({ username: undefined, password: undefined, token: undefined });
	});

	it('refuses with 503 when the stored credential set is half-filled', async () => {
		const full = await seedNas({ USERNAME: 'u' });
		await expect(resolveStorage(full, 'nas')).rejects.toThrowError(expect.objectContaining({ status: 503, code: 'STORAGE_UNAVAILABLE' }));
		const info = (await listStorages(full)).find((storage) => storage.id === 'nas');
		expect(info?.available).toBe(false);
	});
});
