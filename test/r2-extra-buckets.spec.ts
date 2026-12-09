import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { listStorages, resolveStorage } from '../src/worker/storages';
import { extraBucket, extraBucketBindings } from '../src/worker/storage/r2-bindings';
import { validateProviderEntry } from '../src/worker/storage/provider-entry';
import { loadManagedProvidersState, saveManagedProviders, type StorageConfigEntry } from '../src/worker/storage/registry';
import type { Env } from '../src/worker/types';
import { ownerSignIn, setupTestEnvironment, testFetch, TEST_ORIGIN } from './utils/test-setup';

/**
 * Extra R2 buckets: any number of buckets bound under any names are found by type, and each can back a provider.
 * The test environment binds EXTRA_PHOTOS and EXTRA_VIDEOS (vitest.config.mts); the code is never told those names.
 */
const bound = env as unknown as Record<string, unknown>;
const fakeEnv = (extra: Record<string, unknown> = {}): Env =>
	({
		R2_STORAGE: env.R2_STORAGE,
		JWT_SECRET: 'test-jwt-secret-for-extra-buckets-0123456789',
		ASSETS: env.ASSETS,
		...extra,
	}) as unknown as Env;

async function seed(entries: StorageConfigEntry[], full: Env): Promise<void> {
	const providers = await loadManagedProvidersState(full);
	await saveManagedProviders(full, entries, providers.etag);
}

describe('finding the extra buckets', () => {
	it('lists every R2 bucket binding by type, whatever it is called, and nothing else', () => {
		const full = fakeEnv({ EXTRA_PHOTOS: bound.EXTRA_PHOTOS, EXTRA_VIDEOS: bound.EXTRA_VIDEOS, SOME_VAR: 'text' });
		expect(extraBucketBindings(full)).toEqual(['EXTRA_PHOTOS', 'EXTRA_VIDEOS']);
	});

	it('never offers the control bucket or the My Files bucket, even when they are R2 buckets', () => {
		const full = fakeEnv({ R2_FILES: bound.EXTRA_VIDEOS, EXTRA_PHOTOS: bound.EXTRA_PHOTOS });
		expect(extraBucketBindings(full)).toEqual(['EXTRA_PHOTOS']);
		expect(extraBucket(full, 'R2_STORAGE')).toBeNull();
		expect(extraBucket(full, 'R2_FILES')).toBeNull();
		expect(extraBucket(full, 'ASSETS')).toBeNull();
	});
});

describe('a provider on an extra bucket', () => {
	it('reaches the whole bucket, separately from the My Files bucket, and a removed binding is unavailable', async () => {
		await setupTestEnvironment();
		const full = fakeEnv({ EXTRA_PHOTOS: bound.EXTRA_PHOTOS });
		await seed([{ id: 'photos', type: 'r2', binding: 'EXTRA_PHOTOS', root: '', readOnly: false }], full);
		expect((await listStorages(full)).find((storage) => storage.id === 'photos')).toMatchObject({
			available: true,
			readOnly: false,
			root: '',
		});
		const resolved = await resolveStorage(full, 'photos');
		await resolved.store?.bucket.put('hello.txt', 'x');
		expect(await (bound.EXTRA_PHOTOS as R2Bucket).head('hello.txt')).not.toBeNull();
		expect(await env.R2_STORAGE.head('hello.txt')).toBeNull();

		const without = fakeEnv();
		expect((await listStorages(without)).find((storage) => storage.id === 'photos')?.available).toBe(false);
		await expect(resolveStorage(without, 'photos')).rejects.toThrowError(expect.objectContaining({ status: 503 }));
	});

	it('refuses to point a provider at the control bucket by its binding name', async () => {
		for (const binding of ['R2_STORAGE', 'R2_FILES', 'ASSETS']) {
			const full = fakeEnv();
			await seed([{ id: 'sneaky', type: 'r2', binding, root: '', readOnly: false }], full);
			expect((await listStorages(full)).find((storage) => storage.id === 'sneaky')?.available, binding).toBe(false);
		}
	});

	it('validates the definition: a binding allows an empty root, no binding still needs a prefix', () => {
		expect(validateProviderEntry({ id: 'p', type: 'r2', binding: 'EXTRA_PHOTOS', root: '' }).entry).toMatchObject({
			binding: 'EXTRA_PHOTOS',
			root: '',
		});
		expect(validateProviderEntry({ id: 'p', type: 'r2', binding: 'EXTRA_PHOTOS' }).entry).toMatchObject({ root: '' });
		expect(validateProviderEntry({ id: 'p', type: 'r2', binding: 'EXTRA_PHOTOS', root: 'sessions/' }).entry).toBeDefined();
		// A leading slash is a typo for the whole bucket, not an error
		expect(validateProviderEntry({ id: 'p', type: 'r2', binding: 'EXTRA_PHOTOS', root: '/' }).entry).toMatchObject({ root: '' });
		expect(validateProviderEntry({ id: 'p', type: 'r2', binding: 'EXTRA_PHOTOS', root: '/photos/' }).entry).toMatchObject({
			root: 'photos/',
		});
		expect(validateProviderEntry({ id: 'p', type: 'r2', binding: 'bad name', root: '' }).error).toBeDefined();
		expect(validateProviderEntry({ id: 'p', type: 'r2', binding: 5, root: '' }).error).toBeDefined();
		expect(validateProviderEntry({ id: 'p', type: 'r2', root: '' }).error).toBeDefined();
		expect(validateProviderEntry({ id: 'p', type: 'r2', root: 'sessions/' }).error).toBeDefined();
	});
});

describe('the Owner API', () => {
	it('lists the extra bindings, creates a provider on one, and refuses one that is not bound', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		const headers = { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' };
		const listed = await testFetch(`${TEST_ORIGIN}/api/admin/storages/r2-buckets`, { headers });
		expect(listed.status).toBe(200);
		expect(await listed.json()).toEqual({ bindings: ['EXTRA_PHOTOS', 'EXTRA_VIDEOS'] });

		const created = await testFetch(`${TEST_ORIGIN}/api/admin/storages`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ id: 'videos', type: 'r2', binding: 'EXTRA_VIDEOS', root: '', readOnly: false }),
		});
		expect(created.status).toBe(201);
		expect(await created.json()).toMatchObject({ storage: { id: 'videos', available: true, root: '' } });

		const missing = await testFetch(`${TEST_ORIGIN}/api/admin/storages`, {
			method: 'POST',
			headers,
			body: JSON.stringify({ id: 'ghost', type: 'r2', binding: 'NOT_BOUND', root: '', readOnly: false }),
		});
		expect(missing.status).toBe(400);
		expect((await testFetch(`${TEST_ORIGIN}/api/admin/storages/r2-buckets`)).status).toBe(401);
	});

	it('browses the folders of an extra bucket for the picker, and nothing else', async () => {
		await setupTestEnvironment();
		const owner = await ownerSignIn();
		const headers = { Origin: TEST_ORIGIN, Cookie: owner.cookie };
		const photos = bound.EXTRA_PHOTOS as R2Bucket;
		await Promise.all(['top.txt', 'albums/2024/a.jpg', 'albums/2025/b.jpg', 'misc/c.txt'].map((key) => photos.put(key, 'x')));
		const tree = async (query: string) => testFetch(`${TEST_ORIGIN}/api/admin/storages/r2-tree?${query}`, { headers });

		const root = await tree('binding=EXTRA_PHOTOS');
		expect(root.status).toBe(200);
		expect(await root.json()).toEqual({
			path: '',
			parent: null,
			entries: [
				{ name: 'albums', path: 'albums/' },
				{ name: 'misc', path: 'misc/' },
			],
			truncated: false,
		});
		expect(await (await tree('binding=EXTRA_PHOTOS&path=albums/')).json()).toMatchObject({
			path: 'albums/',
			parent: '',
			entries: [
				{ name: '2024', path: 'albums/2024/' },
				{ name: '2025', path: 'albums/2025/' },
			],
		});
		expect(await (await tree('binding=EXTRA_PHOTOS&path=albums/2024/')).json()).toMatchObject({ parent: 'albums/', entries: [] });
		// The control bucket, the My Files bucket and unknown names are never browsable
		for (const binding of ['R2_STORAGE', 'R2_FILES', 'ASSETS', 'NOPE'])
			expect((await tree(`binding=${binding}`)).status, binding).toBe(400);
		expect((await tree('binding=EXTRA_PHOTOS&path=../x/')).status).toBe(400);
		expect((await testFetch(`${TEST_ORIGIN}/api/admin/storages/r2-tree?binding=EXTRA_PHOTOS`)).status).toBe(401);
	});
});
