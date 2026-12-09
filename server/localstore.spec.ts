import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalObjectBucket, publishFile } from './localstore';

/**
 * Contract tests for the Local FS object store: the same semantics the Worker code relies
 * on from R2 - conditional creates, ETag CAS, ranges, delimiter listing with cursors, directory
 * markers and multipart staging - plus the local-only safety rules (no key escapes, no symlinks).
 */
describe('LocalObjectBucket', () => {
	let dir: string;
	let bucket: LocalObjectBucket;

	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pc-localstore-'));
		bucket = new LocalObjectBucket(dir);
	});
	afterEach(async () => {
		await fsp.rm(dir, { recursive: true, force: true });
	});

	it('an aborted multipart cannot be resurrected by a late uploadPart', async () => {
		const upload = await bucket.createMultipartUpload('d7.bin', { createOnly: true });
		const part = await upload.uploadPart(1, Buffer.from('part'));
		expect(part.etag).toBeTruthy();
		await upload.abort();
		// The old upload id is dead: a late part write must refuse, not recreate the
		// staging directory (a recreated meta.json would also lose createOnly)
		await expect(upload.uploadPart(2, Buffer.from('late'))).rejects.toThrow();
		await expect(upload.complete([part])).rejects.toThrow();
		// And a fresh upload to the same key is unaffected
		const again = await bucket.createMultipartUpload('d7.bin', { createOnly: true });
		const fresh = await again.uploadPart(1, Buffer.from('part'));
		await again.complete([fresh]);
		expect((await bucket.head('d7.bin'))?.size).toBe(4);
	});

	it('multipart abort propagates real cleanup failures instead of swallowing them', async () => {
		const upload = await bucket.createMultipartUpload('doomed.bin');
		await upload.uploadPart(1, new Uint8Array([1, 2, 3]));
		// Sabotage the multipart area: replacing the directory with a regular file
		// makes the recursive removal fail with ENOTDIR - a real failure, not the
		// already-gone case force:true legitimately treats as success
		const multipartRoot = path.join(dir, '.pcmultipart');
		await fsp.rm(multipartRoot, { recursive: true, force: true });
		await fsp.writeFile(multipartRoot, 'not a directory');
		await expect(upload.abort()).rejects.toThrow();
	});

	it('puts, heads and gets objects with content metadata and a content version', async () => {
		const put = await bucket.put('a/b.txt', 'hello', { httpMetadata: { contentType: 'text/plain' }, customMetadata: { name: 'b' } });
		expect(put?.size).toBe(5);
		const head = await bucket.head('a/b.txt');
		expect(head?.etag).toBe(put?.etag);
		expect(head?.httpMetadata?.contentType).toBe('text/plain');
		expect(head?.customMetadata).toEqual({ name: 'b' });
		const got = await bucket.get('a/b.txt');
		expect(await got?.text()).toBe('hello');
	});

	it('honours conditional creates and ETag compare-and-swap', async () => {
		await bucket.put('k', 'v1', {});
		const refused = await bucket.put('k', 'v2', { onlyIf: new Headers({ 'If-None-Match': '*' }) });
		expect(refused).toBeNull();
		expect(await (await bucket.get('k'))?.text()).toBe('v1');
		const head = await bucket.head('k');
		const swapped = await bucket.put('k', 'v2', { onlyIf: { etagMatches: head!.etag } });
		expect(swapped).not.toBeNull();
		const stale = await bucket.put('k', 'v3', { onlyIf: { etagMatches: head!.etag } });
		expect(stale).toBeNull();
		expect(await (await bucket.get('k'))?.text()).toBe('v2');
	});

	it('reads byte ranges and suffixes', async () => {
		await bucket.put('r', '0123456789', {});
		const ranged = await bucket.get('r', { range: { offset: 2, length: 3 } });
		expect(await ranged?.text()).toBe('234');
		const suffix = await bucket.get('r', { range: { suffix: 2 } });
		expect(await suffix?.text()).toBe('89');
	});

	it('lists with delimiters, prefixes and cursors, hiding sidecars and staging', async () => {
		await bucket.put('files/a.txt', 'a', {});
		await bucket.put('files/sub/b.txt', 'b', {});
		await bucket.put('files/sub/c.txt', 'c', {});
		await bucket.put('other.txt', 'o', {});
		const page = await bucket.list({ prefix: 'files/', delimiter: '/' });
		expect(page.objects.map((object) => object.key)).toEqual(['files/a.txt']);
		expect(page.delimitedPrefixes).toEqual(['files/sub/']);
		const first = await bucket.list({ prefix: 'files/sub/', limit: 1 });
		expect(first.truncated).toBe(true);
		const second = await bucket.list({ prefix: 'files/sub/', limit: 1, cursor: first.cursor });
		expect(second.objects.map((object) => object.key)).toEqual(['files/sub/c.txt']);
		const all = await bucket.list({});
		expect(all.objects.map((object) => object.key)).not.toContain('files/a.txt.pcmeta');
	});

	it('treats trailing-slash keys as directory markers', async () => {
		await bucket.put('files/Docs/', '', {});
		const head = await bucket.head('files/Docs/');
		expect(head?.size).toBe(0);
		const page = await bucket.list({ prefix: 'files/', delimiter: '/' });
		// At the parent level the marker collapses into a delimited prefix, exactly as R2 reports
		// it - the file manager builds directory entries from those, never from file objects.
		expect(page.delimitedPrefixes).toContain('files/Docs/');
		expect(page.objects.map((object) => object.key)).not.toContain('files/Docs/');
		const own = await bucket.list({ prefix: 'files/Docs/', delimiter: '/' });
		expect(own.objects.map((object) => object.key)).toContain('files/Docs/');
		await bucket.delete('files/Docs/');
		expect(await bucket.head('files/Docs/')).toBeNull();
	});

	it('deletes objects and their sidecars; missing keys are a no-op', async () => {
		await bucket.put('d', 'x', {});
		await bucket.delete(['d', 'missing']);
		expect(await bucket.head('d')).toBeNull();
		await expect(fsp.stat(path.join(dir, 'd.pcmeta'))).rejects.toThrow();
	});

	it('F3-01: a create-only multipart complete refuses to replace an existing target', async () => {
		await bucket.put('taken.bin', 'original');
		const upload = await bucket.createMultipartUpload('taken.bin', { createOnly: true });
		const part = await upload.uploadPart(1, 'replacement');
		await expect(upload.complete([part])).rejects.toThrow(/already exists/i);
		expect(await (await bucket.get('taken.bin'))?.text()).toBe('original');
		// The same upload shape to a free target publishes normally
		const free = await bucket.createMultipartUpload('free.bin', { createOnly: true });
		const freePart = await free.uploadPart(1, 'fresh bytes');
		const done = (await free.complete([freePart])) as { size: number } | null;
		expect(done?.size).toBe(11);
		expect(await (await bucket.get('free.bin'))?.text()).toBe('fresh bytes');
	});

	it('stages, completes and aborts multipart uploads', async () => {
		const upload = await bucket.createMultipartUpload('big.bin', { httpMetadata: { contentType: 'application/octet-stream' } });
		const p1 = await upload.uploadPart(1, new Uint8Array([1, 2, 3]));
		const p2 = await upload.uploadPart(2, new Uint8Array([4, 5]));
		const done = (await upload.complete([p2, p1])) as { size: number } | null;
		expect(done?.size).toBe(5);
		expect([...new Uint8Array(await (await bucket.get('big.bin'))!.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);

		const aborted = await bucket.createMultipartUpload('nope.bin');
		await aborted.uploadPart(1, new Uint8Array([9]));
		await aborted.abort();
		expect(await bucket.head('nope.bin')).toBeNull();
		const staged = await fsp.readdir(path.join(dir, '.pcmultipart')).catch(() => []);
		expect(staged).toEqual([]);
	});

	it('refuses keys that escape the root and symbolic links inside it', async () => {
		await expect(bucket.put('../escape.txt', 'x', {})).rejects.toThrow();
		await fsp.writeFile(path.join(dir, 'outside.txt'), 'secret');
		await fsp.mkdir(path.join(dir, 'real'), { recursive: true });
		await fsp.symlink(path.join(dir, 'outside.txt'), path.join(dir, 'real', 'link.txt'));
		await expect(bucket.get('real/link.txt')).rejects.toThrow();
	});

	it('reads files placed by other tools with a weak version and no sidecar', async () => {
		await fsp.writeFile(path.join(dir, 'external.txt'), 'placed by hand');
		const head = await bucket.head('external.txt');
		expect(head?.size).toBe(14);
		expect(head?.etag).toMatch(/^ext-/);
		expect(await (await bucket.get('external.txt'))?.text()).toBe('placed by hand');
	});

	it('removes nested directories fully on recursive delete, markers included', async () => {
		await bucket.put('docs/', '', { httpMetadata: { contentType: 'application/x-directory' } });
		await bucket.put('docs/inner/', '', { httpMetadata: { contentType: 'application/x-directory' } });
		await bucket.put('docs/inner/deep.txt', 'deep');
		await bucket.put('docs/top.txt', 'top');
		// Marker keys are passed first on purpose: the store must still delete children first
		await bucket.delete(['docs/', 'docs/inner/', 'docs/inner/deep.txt', 'docs/top.txt']);
		expect(await bucket.head('docs/inner/deep.txt')).toBeNull();
		expect(await bucket.head('docs/')).toBeNull();
		await expect(fsp.stat(path.join(dir, 'docs'))).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('refuses reserved internal names at the bucket boundary', async () => {
		await bucket.put('a.txt', 'content');
		// The sidecar of a real file is not a readable object, and no internal name can be
		// written, read or deleted through the object API
		await expect(bucket.get('a.txt.pcmeta')).rejects.toThrow(/Reserved/);
		await expect(bucket.head('a.txt.pcmeta')).rejects.toThrow(/Reserved/);
		await expect(bucket.put('evil.pcmeta', 'x')).rejects.toThrow(/Reserved/);
		await expect(bucket.delete('a.txt.pcmeta')).rejects.toThrow(/Reserved/);
		await expect(bucket.put('.pcmultipart/x', 'x')).rejects.toThrow(/Reserved/);
		// The real file is unaffected
		expect(await (await bucket.get('a.txt'))?.text()).toBe('content');
	});

	it('deletes conditionally on the exact version', async () => {
		const put = await bucket.put('v.txt', 'one');
		expect(await bucket.deleteIfVersion('v.txt', 'wrong-version')).toBe(false);
		expect(await bucket.head('v.txt')).not.toBeNull();
		expect(await bucket.deleteIfVersion('v.txt', put!.etag)).toBe(true);
		expect(await bucket.head('v.txt')).toBeNull();
		expect(await bucket.deleteIfVersion('v.txt', put!.etag)).toBe(false);
	});

	it('refuses a versioned delete when the bytes changed under the recorded version (R08)', async () => {
		const put = await bucket.put('doc.txt', 'old');
		// An external edit with the same length leaves the sidecar (and its etag) untouched
		await fsp.writeFile(path.join(dir, 'doc.txt'), 'new');
		expect((await bucket.head('doc.txt'))?.etag).not.toBe(put!.etag); // stale sidecar must not supply the old version
		expect(await bucket.deleteIfVersion('doc.txt', put!.etag)).toBe(false);
		expect(await fsp.readFile(path.join(dir, 'doc.txt'), 'utf8')).toBe('new');
		// A foreign file's weak version is likewise recomputed from the current stat
		await fsp.writeFile(path.join(dir, 'ext.txt'), 'one');
		const weak = (await bucket.head('ext.txt'))?.etag as string;
		expect(weak.startsWith('ext-')).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await fsp.writeFile(path.join(dir, 'ext.txt'), 'two!!');
		expect(await bucket.deleteIfVersion('ext.txt', weak)).toBe(false);
		expect(await fsp.readFile(path.join(dir, 'ext.txt'), 'utf8')).toBe('two!!');
	});

	it('refuses reserved names in any segment and on multipart resume (R09)', async () => {
		await expect(bucket.put('dir/x.pcmeta/inner.txt', 'x')).rejects.toThrow(/Reserved/);
		await expect(bucket.put('a/.pcmeta-dir/b.txt', 'x')).rejects.toThrow(/Reserved/);
		await expect(bucket.put('a/.pcmultipart/b.txt', 'x')).rejects.toThrow(/Reserved/);
		expect(() => bucket.resumeMultipartUpload('x.pcmeta', 'some-upload')).toThrow(/Reserved/);
		await expect(bucket.head('dir/x.pcmeta/inner.txt')).rejects.toThrow(/Reserved/);
	});

	it('refuses to list through a symlinked directory (R09)', async () => {
		const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'pc-outside-'));
		try {
			await fsp.writeFile(path.join(outside, 'secret.txt'), 'outside');
			await bucket.put('real.txt', 'inside');
			await fsp.symlink(outside, path.join(dir, 'linkdir'), 'dir');
			await expect(bucket.list({ prefix: 'linkdir/' })).rejects.toThrow(/Symbolic link/);
		} finally {
			await fsp.rm(outside, { recursive: true, force: true });
		}
	});

	it('refuses to delete through a symbolic link and leaves the outside file intact', async () => {
		const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'pc-localstore-outside-'));
		try {
			await fsp.writeFile(path.join(outside, 'victim.txt'), 'do not touch');
			await fsp.symlink(path.join(outside, 'victim.txt'), path.join(dir, 'link.txt'));
			await expect(bucket.delete('link.txt')).rejects.toThrow(/Symbolic link/);
			expect(await fsp.readFile(path.join(outside, 'victim.txt'), 'utf8')).toBe('do not touch');
		} finally {
			await fsp.rm(outside, { recursive: true, force: true });
		}
	});

	it('refuses a multipart completion whose part etags do not match', async () => {
		const upload = await bucket.createMultipartUpload('big.bin');
		const part = await upload.uploadPart(1, new TextEncoder().encode('chunk'));
		await expect(upload.complete([{ partNumber: 1, etag: 'deadbeef' }])).rejects.toThrow(/etag mismatch/);
		expect(await bucket.head('big.bin')).toBeNull();
		await upload.complete([part]);
		expect((await bucket.head('big.bin'))?.size).toBe(5);
	});

	it('reads an out-of-range offset as empty instead of failing', async () => {
		await bucket.put('a.txt', 'abc');
		const object = await bucket.get('a.txt', { range: { offset: 10, length: 4 } });
		expect(object).not.toBeNull();
		expect(await object?.text()).toBe('');
		expect((await object?.arrayBuffer())?.byteLength).toBe(0);
	});
});

describe('file manager over the Local FS store', () => {
	it('reports directories as directories, matching the object-store behaviour', async () => {
		const { listDirectory, statPath } = await import('../src/worker/files/browse');
		const { createDirectory } = await import('../src/worker/files/write');
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pc-localstore-fm-'));
		try {
			const bucket = new LocalObjectBucket(dir);
			const store = { bucket, root: 'files/' };
			await createDirectory(store, 'Docs');
			await bucket.put('files/Docs/a.txt', 'hello');
			await bucket.put('files/top.txt', 'top');
			const root = await listDirectory(store, '');
			expect(root.entries.map((entry) => [entry.name, entry.kind])).toEqual([
				['Docs', 'directory'],
				['top.txt', 'file'],
			]);
			const docs = await listDirectory(store, 'Docs');
			expect(docs.entries.map((entry) => entry.name)).toEqual(['a.txt']);
			expect((await statPath(store, 'Docs'))?.kind).toBe('directory');
			// The internal marker file never appears as a managed file
			expect(JSON.stringify(root.entries)).not.toContain('.pcmeta');
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});
});

describe('publishFile (one driver, every OS)', () => {
	async function staged(dir: string, content: string): Promise<string> {
		const temp = path.join(dir, `.pctmp-${randomUUID()}`);
		await fsp.writeFile(temp, content);
		return temp;
	}
	for (const platform of ['linux', 'darwin', 'win32']) {
		it(`overwrites an existing file on ${platform}`, async () => {
			const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pc-localstore-pub-'));
			try {
				const target = path.join(dir, 'a.txt');
				await fsp.writeFile(target, 'old');
				await publishFile(await staged(dir, 'new'), target, platform);
				expect(await fsp.readFile(target, 'utf8')).toBe('new');
			} finally {
				await fsp.rm(dir, { recursive: true, force: true });
			}
		});
	}
	it('publishes a new file on every OS branch', async () => {
		const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pc-localstore-pub-'));
		try {
			for (const platform of ['linux', 'win32']) {
				const target = path.join(dir, `n-${platform}.txt`);
				await publishFile(await staged(dir, platform), target, platform);
				expect(await fsp.readFile(target, 'utf8')).toBe(platform);
			}
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});
});
