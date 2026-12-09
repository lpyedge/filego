// Public live-share integration using actual disk bytes, registry and session/JWT code.
// Remote protocol libraries are deliberately replaced with fail-fast stubs ONLY in this temporary test tree.
// Any S3/XML use fails this suite; real remote protocol acceptance belongs to the Worker test suite.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { randomUUID } from 'node:crypto';

/* global Request, Response, Buffer, ReadableStream */

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = fileURLToPath(new URL('../../', import.meta.url));
const compiled = await mkdtemp(path.join(tmpdir(), 'filego-live-share-compiled-'));
async function compile(relative) {
	const source = await readFile(path.join(root, relative), 'utf8');
	const dest = path.join(compiled, relative.replace(/\.ts$/, '.js'));
	await mkdir(path.dirname(dest), { recursive: true });
	await writeFile(
		dest,
		ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
	);
}
async function compileTree(relative) {
	for (const item of await readdir(path.join(root, relative), { withFileTypes: true })) {
		if (item.isDirectory()) await compileTree(`${relative}/${item.name}`);
		else if (item.name.endsWith('.ts') && !item.name.endsWith('.d.ts')) await compile(`${relative}/${item.name}`);
	}
}
await compileTree('src/worker');
await compile('server/localstore.ts');
for (const [name, implementation] of [
	['aws4fetch', 'exports.AwsClient = class { constructor(){ throw new Error("remote S3 is outside this local test"); } };'],
	['fast-xml-parser', 'exports.XMLParser = class { parse(){ throw new Error("remote XML is outside this local test"); } };'],
]) {
	const dir = path.join(compiled, 'node_modules', name);
	await mkdir(dir, { recursive: true });
	await writeFile(path.join(dir, 'index.js'), implementation);
}
const load = (file) => require(path.join(compiled, file + '.js'));
const { LocalObjectBucket } = load('server/localstore');
const { saveRegistry } = load('src/worker/storage/registry');
const { collectReferences, childId, referenceTarget } = load('src/worker/shares/source');
const { resolveDriver } = load('src/worker/drivers/resolve');
const routes = load('src/worker/shares/routes');
const { openSession } = load('src/worker/uploads/store');
const { finalizeChest, revokeShare, readManifest } = load('src/worker/shares/store');
const { getCurrentTimestamp } = load('src/worker/utils');
const { zipStream } = load('src/worker/shares/bundle');
after(() => rm(compiled, { recursive: true, force: true }));
const now = getCurrentTimestamp;
const success = { limit: async () => ({ success: true }) };
const post = (url, body, token) =>
	new Request(`https://filego.test${url}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		body: JSON.stringify(body),
	});
async function fixture(t) {
	const dir = await mkdtemp(path.join(tmpdir(), 'filego-live-share-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const bucket = new LocalObjectBucket(dir);
	const env = {
		R2_STORAGE: bucket,
		JWT_SECRET: 'local-integration-test-key-not-for-production',
		RETRIEVE_LIMITER: success,
		RETRIEVE_GLOBAL_LIMITER: success,
		DOWNLOAD_LIMITER: success,
	};
	const seed = (p, v) => bucket.put(`mounts/r2/${p}`, v, { httpMetadata: { contentType: 'text/plain' } });
	// Every provider is ordinary: the suite registers its own `r2` mount explicitly.
	await saveRegistry(env, {
		revision: 0,
		entries: [{ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }],
		secrets: {},
		etag: null,
	});
	const share = async (paths) => {
		const refs = await collectReferences(
			env,
			'r2',
			paths.map((p) => ({ path: p, name: p })),
		);
		const sessionId = randomUUID();
		await openSession(bucket, sessionId, now());
		const source = { kind: 'reference', storageId: 'r2', entries: refs.entries };
		const code = await finalizeChest(bucket, sessionId, { createdAt: now(), files: refs.files, expiresAt: null, validityDays: -1, source });
		return { code, sessionId, refs };
	};
	const retrieve = async (code, folder, cursor) =>
		(
			await routes.handleRetrieveChest(post('/api/retrieve', { code, ...(folder ? { folder } : {}), ...(cursor ? { cursor } : {}) }), env)
		).json();
	const authorize = async (token, fileId, reference) =>
		routes.handleAuthorizeDownload(post('/api/download/authorize', { fileId, ...(reference ? { reference } : {}) }, token), env);
	const download = (fileId, cookie, headers = {}) =>
		routes.handleDownloadFile(
			new Request(`https://filego.test/api/download/${fileId}`, { headers: { Cookie: cookie, ...headers } }),
			env,
			fileId,
		);
	const cookie = (response) => response.headers.get('set-cookie').split(';')[0];
	return { bucket, env, seed, share, retrieve, authorize, download, cookie };
}

test('single live path follows updates; delete fails closed', async (t) => {
	const f = await fixture(t);
	await f.seed('a.txt', 'old');
	{
		const { code, refs } = await f.share(['a.txt']);
		const id = refs.files[0].fileId;
		const before = await f.retrieve(code);
		const grant = f.cookie(await f.authorize(before.chestToken, id));
		await f.seed('a.txt', 'new version');
		assert.equal((await f.retrieve(code)).files[0].size, 11);
		assert.equal(await (await f.download(id, grant)).text(), 'new version');
		const range = await f.download(id, grant, { Range: 'bytes=0-2' });
		assert.equal(range.status, 206);
		assert.equal(await range.text(), 'new');
		await f.bucket.delete('mounts/r2/a.txt');
		await assert.rejects(f.download(id, grant), { code: 'FILE_NOT_FOUND' });
		await assert.rejects(f.retrieve(code), { code: 'CHEST_NOT_FOUND' });
		await f.seed('a.txt', 'old');
		assert.equal(await (await f.download(id, grant)).text(), 'old');
	}
});

test('directory references expose additions, modifications, deletions, nesting and an empty folder', async (t) => {
	const f = await fixture(t);
	const { driver } = await resolveDriver(f.env, 'r2');
	await driver.mkdir('docs');
	await f.seed('docs/a.txt', 'old');
	await f.seed('docs/sub/b.txt', 'nested');
	await f.seed('docs-other/secret.txt', 'private');
	const { code, refs } = await f.share(['docs']);
	const rootId = refs.files[0].fileId;
	const folder = { rootId, path: '' };
	assert.equal((await f.retrieve(code)).files[0].kind, 'directory');
	const before = await f.retrieve(code, folder);
	assert.deepEqual(before.files.map((x) => x.filename).sort(), ['a.txt', 'sub']);
	const nested = await f.retrieve(code, { rootId, path: 'sub' });
	assert.equal(nested.files[0].filename, 'b.txt');
	await f.seed('docs/a.txt', 'updated');
	await f.seed('docs/new.txt', 'added');
	await f.bucket.delete('mounts/r2/docs/sub/b.txt');
	const after = await f.retrieve(code, folder);
	assert.deepEqual(after.files.map((x) => x.filename).sort(), ['a.txt', 'new.txt']);
	const a = after.files.find((x) => x.filename === 'a.txt');
	const grant = f.cookie(await f.authorize(after.chestToken, a.fileId, a.reference));
	assert.equal(await (await f.download(a.fileId, grant)).text(), 'updated');
	const auth = await routes.handleAuthorizeShareBundle(post('/api/download/bundle/authorize', { folder }, after.chestToken), f.env);
	const grantUrl = (await auth.json()).url;
	await assert.rejects(routes.handleDownloadBundle(new Request(`https://filego.test${grantUrl}x`), f.env), { code: 'AUTH_INVALID' });
	const result = await routes.handleDownloadBundle(new Request(`https://filego.test${grantUrl}`), f.env);
	const bytes = Buffer.from(await result.arrayBuffer());
	assert.equal(bytes.readUInt32LE(0), 0x04034b50);
	assert.ok(bytes.includes(Buffer.from('updated')) && bytes.includes(Buffer.from('added')));
	assert.ok(!bytes.includes(Buffer.from('private')));
	await f.bucket.delete(['mounts/r2/docs/a.txt', 'mounts/r2/docs/new.txt']);
	assert.deepEqual((await f.retrieve(code, folder)).files, []);
	assert.equal((await f.retrieve(code)).files[0].kind, 'directory');
	await assert.rejects(f.download(a.fileId, grant), { code: 'FILE_NOT_FOUND' });
});

test('folder locators reject traversal, sibling prefixes, wrong IDs, and unrelated share roots', async (t) => {
	const f = await fixture(t);
	await f.seed('docs/a.txt', 'visible');
	await f.seed('docs-other/private.txt', 'secret');
	const { code, refs } = await f.share(['docs']);
	const other = await f.share(['docs-other']);
	const rootId = refs.files[0].fileId;
	const page = await f.retrieve(code, { rootId, path: '' });
	const a = page.files[0];
	await assert.rejects(f.retrieve(code, { rootId, path: '../docs-other' }), { code: 'INVALID_PATH' });
	await assert.rejects(f.retrieve(code, { rootId: other.refs.files[0].fileId, path: '' }), { code: 'FILE_NOT_FOUND' });
	await assert.rejects(f.authorize(page.chestToken, a.fileId, { rootId, path: '../docs-other/private.txt' }), { code: 'INVALID_PATH' });
	await assert.rejects(f.authorize(page.chestToken, a.fileId, { rootId, path: 'not-the-file.txt' }), { code: 'FILE_NOT_FOUND' });
	const foreign = { rootId: other.refs.files[0].fileId, path: 'private.txt' };
	await assert.rejects(f.authorize(page.chestToken, await childId(foreign), foreign), { code: 'FILE_NOT_FOUND' });
	const manifest = await readManifest(f.bucket, code);
	assert.equal(referenceTarget(manifest, randomUUID()), null);
});

test('unified driver mutations use the real object adapter and retain conflicts/version checks', async (t) => {
	const f = await fixture(t);
	const { driver } = await resolveDriver(f.env, 'r2');
	await driver.mkdir('folder');
	await f.seed('folder/a.txt', 'old');
	const before = await driver.head('folder/a.txt');
	await driver.saveText('folder/a.txt', before.version, 'changed');
	await assert.rejects(driver.saveText('folder/a.txt', before.version, 'stale'), { code: 'FILE_VERSION_CHANGED' });
	assert.equal(await new Response((await driver.read('folder/a.txt', { kind: 'full' })).body).text(), 'changed');
	const { transferFile } = load('src/worker/files/transfer');
	const copy = await transferFile(f.env, {
		kind: 'copy',
		storageId: 'r2',
		targetStorageId: 'r2',
		source: 'folder/a.txt',
		target: 'folder/b.txt',
		operationId: randomUUID(),
	});
	assert.equal(copy.state, 'done');
	assert.equal(await new Response((await driver.read('folder/b.txt', { kind: 'full' })).body).text(), 'changed');
	await driver.delete('folder/b.txt', {});
	assert.equal(await driver.stat('folder/b.txt'), null);
	await assert.rejects(driver.delete('folder', { recursive: false }), { code: 'DIRECTORY_NOT_EMPTY' });
});

test('ZIP bodies are opened on demand and not materialized as a whole', async () => {
	let opened = 0;
	const parts = Array.from({ length: 3 }, (_, i) => ({
		name: `${i}.txt`,
		size: 1,
		body: null,
		open: async () => {
			opened++;
			return new Response('x').body;
		},
	}));
	const zip = zipStream(parts);
	assert.equal(opened, 0);
	const reader = zip.body.getReader();
	await reader.read();
	assert.ok(opened <= 1);
	while (!(await reader.read()).done) {
		/* drain */
	}
	assert.equal(opened, 3);
});

test('directory pages remain scoped and revocation invalidates previously granted downloads', async (t) => {
	const f = await fixture(t);
	for (let i = 0; i < 103; i++) await f.seed(`docs/${String(i).padStart(3, '0')}.txt`, 'live');
	const { code, refs, sessionId } = await f.share(['docs']);
	const folder = { rootId: refs.files[0].fileId, path: '' };
	const first = await f.retrieve(code, folder);
	assert.equal(first.files.length, 100);
	assert.ok(first.cursor);
	const second = await f.retrieve(code, folder, first.cursor);
	assert.equal(second.files.length, 3);
	assert.equal(second.cursor, null);
	assert.equal(new Set([...first.files, ...second.files].map((file) => file.fileId)).size, 103);
	const item = first.files[0];
	const grant = f.cookie(await f.authorize(first.chestToken, item.fileId, item.reference));
	assert.equal(await (await f.download(item.fileId, grant)).text(), 'live');
	assert.equal(await revokeShare(f.bucket, sessionId, now()), true);
	await assert.rejects(f.retrieve(code, folder), { code: 'CHEST_NOT_FOUND' });
	await assert.rejects(f.download(item.fileId, grant), { code: 'FILE_NOT_FOUND' });
	assert.equal(await (await f.bucket.get('mounts/r2/docs/000.txt')).text(), 'live');
});

test('cancelling a ZIP releases the active stream before opening the next body', async () => {
	let cancelled = false;
	let otherOpened = false;
	const parts = [
		{
			name: 'a.txt',
			size: 5,
			body: null,
			open: async () =>
				new ReadableStream({
					cancel() {
						cancelled = true;
					},
				}),
		},
		{
			name: 'b.txt',
			size: 1,
			body: null,
			open: async () => {
				otherOpened = true;
				return new Response('x').body;
			},
		},
	];
	const reader = zipStream(parts).body.getReader();
	await reader.read();
	await reader.cancel();
	assert.equal(cancelled, true);
	assert.equal(otherOpened, false);
});

test('parallel completion converges on one share without a persistent finalizing state', async (t) => {
	const f = await fixture(t);
	const id = randomUUID();
	const file = { fileId: randomUUID(), filename: 'file.txt', size: 1, mimeType: 'text/plain', isText: false, fileExtension: 'txt' };
	await openSession(f.bucket, id, now());
	await f.bucket.put(`${id}/${file.fileId}`, 'x');
	const plan = { createdAt: now(), expiresAt: null, validityDays: -1, files: [file] };
	const codes = await Promise.all(Array.from({ length: 4 }, () => finalizeChest(f.bucket, id, plan)));
	assert.equal(new Set(codes).size, 1);
	assert.equal((await f.bucket.list({ prefix: 'codes/' })).objects.length, 1);
	assert.equal((await f.bucket.list({ prefix: 'finalizing/' })).objects.length, 0);
});

test('share-owned bytes support Range, If-Range, HEAD and unsatisfiable requests', async (t) => {
	const f = await fixture(t);
	const id = randomUUID();
	const file = { fileId: randomUUID(), filename: 'file.txt', size: 10, mimeType: 'text/plain', isText: false, fileExtension: 'txt' };
	await openSession(f.bucket, id, now());
	await f.bucket.put(`${id}/${file.fileId}`, '0123456789');
	const code = await finalizeChest(f.bucket, id, { createdAt: now(), expiresAt: null, validityDays: -1, files: [file] });
	const chest = await f.retrieve(code);
	const grant = f.cookie(await f.authorize(chest.chestToken, file.fileId));
	const part = await f.download(file.fileId, grant, { Range: 'bytes=2-5' });
	assert.equal(part.status, 206);
	assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
	assert.equal(await part.text(), '2345');
	const end = await f.download(file.fileId, grant, { Range: 'bytes=-2' });
	assert.equal(await end.text(), '89');
	const wrong = await f.download(file.fileId, grant, { Range: 'bytes=2-5', 'If-Range': '"unrelated"' });
	assert.equal(wrong.status, 200);
	assert.equal(await wrong.text(), '0123456789');
	const invalid = await f.download(file.fileId, grant, { Range: 'bytes=100-' });
	assert.equal(invalid.status, 416);
	assert.equal(invalid.headers.get('content-range'), 'bytes */10');
	const head = await routes.handleDownloadFile(
		new Request(`https://filego.test/api/download/${file.fileId}`, { method: 'HEAD', headers: { Cookie: grant } }),
		f.env,
		file.fileId,
	);
	assert.equal(head.status, 200);
	assert.equal(head.headers.get('content-length'), '10');
	assert.equal(await head.text(), '');
});
