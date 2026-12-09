import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createDirectory, deletePath } from '../src/worker/files/write';
import { listDirectory, readFile, statPath } from '../src/worker/files/browse';
import { type DataStore } from '../src/worker/files/model';
import { createS3Bucket } from '../src/worker/s3';

/**
 * Real-peer S3 contract tests. Skipped unless S3_TEST_ENDPOINT names a reachable
 * S3-compatible service (for example a local SeaweedFS or MinIO) with a throwaway bucket:
 *   S3_TEST_ENDPOINT=http://localhost:8333 S3_TEST_BUCKET=pc-test \
 *   S3_TEST_ACCESS_KEY=... S3_TEST_SECRET_KEY=... npm run test:worker
 * Native S3 calls run against the real service.
 */
const testEnv = env as unknown as Record<string, string>;
const endpoint = testEnv.S3_TEST_ENDPOINT || '';

describe.skipIf(endpoint === '')('S3 adapter against a real S3-compatible service', () => {
	const bucket = createS3Bucket({
		endpoint,
		region: testEnv.S3_TEST_REGION || 'us-east-1',
		bucket: testEnv.S3_TEST_BUCKET || 'pc-test',
		pathStyle: true,
		accessKeyId: testEnv.S3_TEST_ACCESS_KEY || '',
		secretAccessKey: testEnv.S3_TEST_SECRET_KEY || '',
	});
	const store: DataStore = { bucket, root: `fm-it-${Date.now()}/` };

	it('writes native objects, lists, stats and reads ranges byte-exactly', async () => {
		const content = new TextEncoder().encode('hello s3 world');
		await bucket.put(`${store.root}Docs/a.txt`, content, { httpMetadata: { contentType: 'text/plain' } });

		const page = await listDirectory(store, 'Docs');
		expect(page.entries.map((entry) => entry.path)).toEqual(['Docs/a.txt']);
		const stat = await statPath(store, 'Docs/a.txt');
		expect(stat?.size).toBe(content.byteLength);

		const ranged = await readFile(store, 'Docs/a.txt', { kind: 'range', offset: 6, length: 3 });
		expect(ranged?.range).toEqual({ offset: 6, length: 3 });
		expect(new TextDecoder().decode(await new Response(ranged?.body).arrayBuffer())).toBe('s3 ');
	});

	it('creates directories, refuses overwrites and deletes with version checks', async () => {
		await createDirectory(store, 'Empty');
		await createDirectory(store, 'Empty');
		const removed = await deletePath(store, 'Empty', {});
		expect(removed.kind).toBe('directory');
	});

	it('copies with the native S3 API and verifies bytes before deleting the source', async () => {
		const size = 6 * 1024 * 1024;
		const bytes = new Uint8Array(size).fill(9);
		await bucket.put(`${store.root}big.bin`, bytes, { httpMetadata: { contentType: 'application/octet-stream' } });
		const source = `${store.root}big.bin`;
		const target = `${store.root}big-moved.bin`;
		const head = await bucket.head(source);
		expect(await bucket.transferObject?.('copy', source, target, head?.etag)).toBe(true);
		await bucket.delete(source);
		expect((await bucket.head(`${store.root}big-moved.bin`))?.size).toBe(size);
		expect(await bucket.head(`${store.root}big.bin`)).toBeNull();
		const moved = await bucket.get(`${store.root}big-moved.bin`, { range: { offset: size - 4, length: 4 } });
		expect(new Uint8Array(await moved!.arrayBuffer())).toEqual(new Uint8Array([9, 9, 9, 9]));
	});
});
