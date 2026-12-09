// Real temporary LocalObjectBucket integration, plus a fake RC transport (NOT live Rclone).
/* global Request, Response, URL, process, Buffer, FormData, File, Blob, ReadableStream, TextEncoder */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
// Transpile production TypeScript to CJS for the Node integration fixture.
const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = fileURLToPath(new URL('../../', import.meta.url));
const compiled = await mkdtemp(path.join(tmpdir(), 'filego-registry-compiled-'));
after(() => rm(compiled, { recursive: true, force: true }));
async function compile(relative) {
	const file = path.join(compiled, relative.replace(/\.ts$/, '.js'));
	await mkdir(path.dirname(file), { recursive: true });
	await writeFile(
		file,
		ts.transpileModule(await readFile(path.join(root, relative), 'utf8'), {
			compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
		}).outputText,
	);
}
async function compileTree(relative) {
	for (const item of await readdir(path.join(root, relative), { withFileTypes: true })) {
		if (item.isDirectory()) await compileTree(`${relative}/${item.name}`);
		else if (item.name.endsWith('.ts') && !item.name.endsWith('.d.ts')) await compile(`${relative}/${item.name}`);
	}
}
await compileTree('src/worker');
for (const name of ['localstore', 'localbrowse', 'local-mount-policy']) await compile(`server/${name}.ts`);
// Explicit offline-only import substitutes. They throw on every actual network/XML call.
// Normal npm test uses installed packages; these do not emulate S3/WebDAV behavior.
if (process.env.FILEGO_TEST_OFFLINE_IMPORT_STUBS === '1') {
	for (const [name, source] of Object.entries({
		aws4fetch: 'exports.AwsClient=class{fetch(){throw Error("Offline test: no S3 requests")}}',
		'fast-xml-parser': 'exports.XMLParser=class{parse(){throw Error("Offline test: no XML parsing")}}',
	})) {
		const dest = path.join(compiled, 'node_modules', name);
		await mkdir(dest, { recursive: true });
		await writeFile(path.join(dest, 'index.js'), source);
	}
} else {
	await symlink(path.join(root, 'node_modules'), path.join(compiled, 'node_modules'), 'junction');
}
const { LocalObjectBucket } = require(path.join(compiled, 'server/localstore.js'));
const { localMountPolicy } = require(path.join(compiled, 'server/local-mount-policy.js'));
const { resolveStorage, R2_CAPABILITIES } = require(path.join(compiled, 'src/worker/storages.js'));
const { loadRegistry, saveRegistry, REGISTRY_KEY } = require(path.join(compiled, 'src/worker/storage/registry.js'));
const { validateProviderEntry } = require(path.join(compiled, 'src/worker/storage/provider-entry.js'));
const { handleCreateProvider, handleUpdateProvider, handleDeleteProvider, handleGetProvider } = require(
	path.join(compiled, 'src/worker/files/providers.js'),
);
const { buildFirstOwner, storeFirstOwner } = require(path.join(compiled, 'src/worker/auth/owner.js'));
const { issueOwnerSession, markReauthenticated, OWNER_COOKIE } = require(path.join(compiled, 'src/worker/auth/sessions.js'));
const { createRcDriver, rcPath } = require(path.join(compiled, 'src/worker/rclone/driver.js'));
const { handleRcCreateSession, handleRcSession, handleRcProviders } = require(path.join(compiled, 'src/worker/rclone/config-session.js'));
const { handleRcloneStatus, handleRcloneInstall } = require(path.join(compiled, 'src/worker/rclone/manager.js'));
const secret = 'synthetic-test-root-secret-2026-filego';
const remote = 'fg_0123456789abcdef0123456789abcdef';
const localCaps = { ...R2_CAPABILITIES, versionBoundRead: false, conditionalDelete: true };
async function fixture(t) {
	const dir = await mkdtemp(path.join(tmpdir(), 'filego-registry-v2-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const control = new LocalObjectBucket(path.join(dir, 'state'));
	const files = new LocalObjectBucket(path.join(dir, 'files'));
	const env = {
		R2_STORAGE: control,
		R2_FILES: files,
		JWT_SECRET: secret,
		RUNTIME_SERVICES: { kind: 'node', builtinCapabilities: localCaps, builtinNamespace: `disk:${dir}/files` },
	};
	return { dir, control, files, env };
}
async function actor(env, reauth = true) {
	if (!(await env.R2_STORAGE.head('auth/owner.json')))
		await storeFirstOwner(
			env.R2_STORAGE,
			await buildFirstOwner('Synthetic!Password-1234', await require(path.join(compiled, 'src/worker/auth/keyring.js')).dataRoot(env)),
		);
	const session = await issueOwnerSession(env.R2_STORAGE, secret, 1);
	if (reauth) await markReauthenticated(env.R2_STORAGE, session.sid, Math.floor(Date.now() / 1000), 'password');
	return (method, body, url = '/api/admin/storages') =>
		new Request(`https://filego.test${url}`, {
			method,
			headers: {
				Cookie: `${OWNER_COOKIE}=${session.sid}`,
				Origin: 'https://filego.test',
				'X-FileGo-CSRF': session.csrfToken,
				'Content-Type': 'application/json',
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
}
const code = (code) => (error) => error.code === code;
test('N01/N02: local bytes, capabilities and binding survive; every provider deletable', async (t) => {
	const { env, files } = await fixture(t);
	const req = await actor(env);
	await handleCreateProvider(req('POST', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }), env);
	await files.put('mounts/r2/old.txt', 'old contents');
	const before = await resolveStorage(env, 'r2');
	await handleCreateProvider(req('POST', { id: 'second', type: 'r2', root: 'mounts/second/', readOnly: false }), env);
	const after = await resolveStorage(env, 'r2');
	assert.equal(after.info.id, before.info.id);
	assert.equal(after.store.root, before.store.root);
	assert.deepEqual(after.info.capabilities, localCaps);
	assert.equal(await (await after.store.bucket.get('mounts/r2/old.txt')).text(), 'old contents');
	assert.equal((await resolveStorage(env, 'second')).info.capabilities.versionBoundRead, false);
	await handleDeleteProvider(req('DELETE'), env, 'r2');
	await assert.rejects(resolveStorage(env, 'r2'), code('STORAGE_NOT_FOUND'));
});
test('N03/N04: S3 name-only PATCH keeps secrets, concurrent revisions cannot mix them', async (t) => {
	const { env, control } = await fixture(t);
	const req = await actor(env);
	await handleCreateProvider(
		req('POST', {
			id: 'archive',
			type: 's3',
			bucket: 'test-bucket',
			credentials: { ACCESS_KEY_ID: 'old-ak', SECRET_ACCESS_KEY: 'old-sk' },
		}),
		env,
	);
	const before = await loadRegistry(env);
	await handleUpdateProvider(req('PATCH', { name: 'New name', expectedRevision: before.revision }), env, 'archive');
	const next = await loadRegistry(env);
	assert.deepEqual(next.secrets.archive, before.secrets.archive);
	assert.equal((await resolveStorage(env, 'archive')).info.id, 'archive');
	const raw = await (await control.get(REGISTRY_KEY)).text();
	assert.ok(!raw.includes('old-sk') && !raw.includes('old-ak'));
	const response = await handleGetProvider(req('GET'), env, 'archive');
	assert.ok(!(await response.text()).includes('old-sk'));
	const replace = (key) =>
		handleUpdateProvider(
			req('PATCH', {
				expectedRevision: next.revision,
				credentials: { action: 'replace', value: { ACCESS_KEY_ID: `${key}-ak`, SECRET_ACCESS_KEY: `${key}-sk` } },
			}),
			env,
			'archive',
		);
	const outcomes = await Promise.allSettled([replace('a'), replace('b')]);
	assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
	assert.ok(outcomes.some((o) => o.status === 'rejected' && o.reason.code === 'CONFLICT'));
	const latest = await loadRegistry(env);
	assert.match(latest.secrets.archive.ACCESS_KEY_ID, /^[ab]-ak$/);
	assert.equal(latest.secrets.archive.ACCESS_KEY_ID[0], latest.secrets.archive.SECRET_ACCESS_KEY[0]);
	assert.equal((await resolveStorage(env, 'archive')).info.id, 'archive');
});
test('N05: registry storage failure is 503, old snapshot intact, corruption never reseeds', async (t) => {
	const { env, control } = await fixture(t);
	const current = await loadRegistry(env);
	const fail = new Proxy(control, {
		get(target, prop) {
			if (prop === 'put')
				return async () => {
					throw new Error('injected IO failure');
				};
			const v = Reflect.get(target, prop);
			return typeof v === 'function' ? v.bind(target) : v;
		},
	});
	await assert.rejects(
		saveRegistry({ ...env, R2_STORAGE: fail }, { ...current, entries: [{ id: 'r2', type: 'r2', root: 'mounts/r2/' }] }),
		code('STORAGE_UNAVAILABLE'),
	);
	assert.equal((await loadRegistry(env)).revision, current.revision);
	assert.deepEqual((await loadRegistry(env)).entries, current.entries);
	await control.put(REGISTRY_KEY, '{broken');
	await assert.rejects(loadRegistry(env), code('STORAGE_UNAVAILABLE'));
	assert.equal(await (await control.get(REGISTRY_KEY)).text(), '{broken');
});
test('fresh registry starts empty and reserved roots stay inaccessible', async (t) => {
	const { env, control } = await fixture(t);
	const [a, b] = await Promise.all([loadRegistry(env), loadRegistry(env)]);
	assert.equal(a.revision, 1);
	assert.equal(b.revision, 1);
	assert.equal(a.entries.length, 0);
	assert.ok(await control.head(REGISTRY_KEY));
	for (const root of ['storages/', 'auth/', 'sessions/', 'mounts/safe/../', ''])
		assert.ok(validateProviderEntry({ id: 'safe', type: 'r2', root }).error);
	// Ordinary prefixes are bindable, including legacy and arbitrary ones.
	for (const root of ['files/', 'files/sub/', 'aaa/bbb/', 'mounts/other/', 'mounts/r2/'])
		assert.equal(validateProviderEntry({ id: 'safe', type: 'r2', root }).error, undefined);
	const req = await actor(env);
	await handleCreateProvider(req('POST', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }), env);
	// Resolution is live by id: the same entry resolves on another runtime too.
	assert.equal(
		(await resolveStorage({ ...env, RUNTIME_SERVICES: { ...env.RUNTIME_SERVICES, builtinNamespace: 'disk:other' } }, 'r2')).info.id,
		'r2',
	);
});
test('N07: real POSIX canonical isolation rejects ancestors, protected targets, symlink aliases', async (t) => {
	const { dir } = await fixture(t);
	const allowed = path.join(dir, 'mounts');
	const safe = path.join(allowed, 'safe');
	const state = path.join(dir, 'state');
	await mkdir(safe, { recursive: true });
	await mkdir(state, { recursive: true });
	const policy = localMountPolicy([allowed, dir], [state]);
	assert.equal(policy.canonicalRoot(safe), safe);
	assert.equal(policy.canonicalRoot(dir), null);
	assert.equal(policy.canonicalRoot(state), null);
	if (process.platform !== 'win32') {
		const alias = path.join(allowed, 'alias');
		await symlink(state, alias);
		assert.equal(policy.canonicalRoot(alias), null);
	}
	assert.equal((await policy.mkdir(safe, 'new')).path, path.join(safe, 'new'));
	assert.ok(!validateProviderEntry({ id: 'win', type: 'local', root: 'C:/example' }).error); // structural only; not Windows IO
});
test('N08/R24: deleting and recreating the same ID resolves live', async (t) => {
	const { env } = await fixture(t);
	const req = await actor(env);
	const definition = { id: 'extra', type: 'r2', root: 'mounts/extra/' };
	await handleCreateProvider(req('POST', definition), env);
	assert.equal((await resolveStorage(env, 'extra')).info.id, 'extra');
	await handleDeleteProvider(req('DELETE'), env, 'extra');
	await assert.rejects(resolveStorage(env, 'extra'), code('STORAGE_NOT_FOUND'));
	await handleCreateProvider(req('POST', definition), env);
	assert.equal((await resolveStorage(env, 'extra')).info.id, 'extra');
	await handleUpdateProvider(req('PATCH', { root: 'mounts/extra/rebound/' }), env, 'extra');
	assert.equal((await resolveStorage(env, 'extra')).info.root, 'mounts/extra/rebound/');
});
function fakeTransport() {
	let calls = [];
	let failUpdate = false;
	let duplicate = false;
	const row = { Name: 'hello #%.txt', Path: 'hello #%.txt', IsDir: false, Size: 3, MimeType: 'text/plain' };
	const rc = {
		epoch: 'fake-epoch',
		async call(method, body) {
			calls.push({ method, body });
			if (method === 'config/providers') return { providers: [{ Name: 'drive' }, { Name: 'local' }, { Name: 's3' }] };
			if (method === 'config/listremotes') return { remotes: [] };
			if (method === 'config/create')
				return { State: 'opaque-state', Option: { Name: 'client_secret', IsPassword: true, Default: '', Type: 'string' }, Error: '' };
			if (method === 'config/update') {
				if (failUpdate) throw new Error('injected timeout');
				return { State: '', Error: '' };
			}
			if (method === 'operations/stat')
				return { item: body.remote === '' ? { IsDir: true, Size: -1 } : body.remote === row.Name ? row : null };
			if (method === 'operations/list') return { list: duplicate ? [row, row] : [row, { Name: 'z', Path: 'z', IsDir: false, Size: 2 }] };
			return {};
		},
		async read(name, objectPath, range) {
			assert.equal(name, remote);
			assert.equal(objectPath, 'hello #%.txt');
			if (range)
				return new Response('abc'.slice(range.offset, range.offset + range.length), {
					status: 206,
					headers: {
						'Content-Length': String(range.length),
						'Content-Range': `bytes ${range.offset}-${range.offset + range.length - 1}/3`,
					},
				});
			return new Response('abc', { headers: { 'Content-Length': '3' } });
		},
	};
	return {
		rc,
		calls,
		fail() {
			failUpdate = true;
		},
		duplicate() {
			duplicate = true;
		},
	};
}
test('R17-R21: fake RC listing cursor, duplicate/path refusal, verified stream size and path safety', async () => {
	const f = fakeTransport();
	const driver = createRcDriver(f.rc, remote, '');
	const p = await driver.list('', undefined, 1);
	assert.equal(p.entries.length, 1);
	assert.ok(p.cursor);
	assert.equal((await driver.list('', p.cursor, 1)).entries[0].path, 'z');
	const read = await driver.read('hello #%.txt', { kind: 'full' });
	assert.equal(await new Response(read.body).text(), 'abc');
	assert.equal(read.size, 3);
	const partial = await driver.read('hello #%.txt', { kind: 'range', offset: 1, length: 1 });
	assert.equal(await new Response(partial.body).text(), 'b');
	assert.deepEqual(partial.range, { offset: 1, length: 1 });
	await assert.rejects(driver.writeNew('x', null), code('CAPABILITY_NOT_SUPPORTED'));
	assert.throws(() => rcPath('../x'), code('INVALID_PATH'));
	assert.throws(() => rcPath('other:root'), code('INVALID_PATH'));
	f.duplicate();
	await assert.rejects(driver.list(''), code('STORAGE_UNAVAILABLE'));
});
test('N10/R05/R06/R10-R16/R21: fake RC wizard owner/step/duplicate/verify/commit checks (no reauth)', async (t) => {
	const { env, control } = await fixture(t);
	const req = await actor(env);
	await handleCreateProvider(req('POST', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }), env);
	const other = await actor(env);
	const noReauth = await actor(env, false);
	const f = fakeTransport();
	let versionRequests = 0;
	env.RCLONE_BACKEND = {
		supported: true,
		status: async () => ({ installed: true, version: 'v1.72.1', enabled: true }),
		latestVersion: async () => {
			versionRequests++;
			return 'v1.72.1';
		},
		install: async () => {
			throw new Error('not used');
		},
		update: async () => {
			throw new Error('not used');
		},
		client: () => f.rc,
		driver: (n, r) => createRcDriver(f.rc, n, r),
	};
	await handleRcloneStatus(req('GET'), env);
	assert.equal(versionRequests, 0);
	// No re-entry needed: a fresh session installs the same as a reauthed one
	// (the fake backend install throws, so both surface STORAGE_UNAVAILABLE).
	await assert.rejects(handleRcloneInstall(noReauth('POST', {}), env), code('STORAGE_UNAVAILABLE'));
	await assert.rejects(
		handleRcCreateSession(new Request('https://filego.test/api/admin/rclone/sessions', { method: 'POST', body: '{}' }), env),
		code('AUTH_REQUIRED'),
	);
	assert.deepEqual((await (await handleRcProviders(req('GET'), env)).json()).providers, [
		{ name: 'drive', experimental: true },
		{ name: 's3', experimental: true },
	]);
	await assert.rejects(handleRcCreateSession(req('POST', { backend: 'local', displayName: 'bad' }), env), code('INVALID_REQUEST'));
	const first = await (await handleRcCreateSession(req('POST', { backend: 'drive', displayName: 'Cloud' }), env)).json();
	assert.equal(first.phase, 'QUESTION');
	assert.equal(first.question.kind, 'password');
	assert.equal(first.state, undefined);
	assert.equal(first.question.safeDefault, undefined);
	await assert.rejects(handleRcSession(other('GET'), env, first.sessionId), code('STORAGE_NOT_FOUND'));
	const body = { requestId: 'request-one', expectedStep: first.step, revision: first.revision, value: 'synthetic-secret' };
	const updated = await (await handleRcSession(req('POST', body), env, first.sessionId, 'answer')).json();
	assert.equal(updated.phase, 'VERIFY');
	await assert.rejects(handleRcSession(req('POST', body), env, first.sessionId, 'answer'), code('CONFLICT'));
	assert.equal(f.calls.filter((x) => x.method === 'config/update').length, 1);
	await assert.rejects(handleRcSession(req('POST', { ...body, value: 'different' }), env, first.sessionId, 'answer'), code('CONFLICT'));
	assert.equal((await control.list({ prefix: 'storages/rclone-drafts/' })).objects.length, 0);
	await assert.rejects(handleRcSession(req('POST', { revision: updated.revision }), env, first.sessionId, 'commit'), code('CONFLICT'));
	const verified = await (
		await handleRcSession(req('POST', { revision: updated.revision, root: '' }), env, first.sessionId, 'verify')
	).json();
	assert.equal(verified.phase, 'READY');
	const connected = await (await handleRcSession(req('POST', { revision: verified.revision }), env, first.sessionId, 'commit')).json();
	assert.equal(connected.phase, 'CONNECTED');
	const again = await (await handleRcSession(req('POST', { revision: verified.revision }), env, first.sessionId, 'commit')).json();
	assert.equal(again.storageId, connected.storageId);
	const resolved = await resolveStorage(env, connected.storageId);
	assert.equal(resolved.info.readOnly, false);
	assert.equal(resolved.info.capabilities.versionBoundRead, false);
	await resolveStorage(env, 'r2');
	env.RCLONE_BACKEND = undefined;
	await assert.rejects(resolveStorage(env, connected.storageId), code('STORAGE_UNAVAILABLE'));
	assert.equal((await resolveStorage(env, 'r2')).info.id, 'r2');
});

// Round 3: use real local control and data buckets, authenticated handlers and byte streams.
const {
	handleCreateUploadSession,
	handleUploadFiles,
	handleCreateMultipartUpload,
	handleUploadPart,
	handleCompleteMultipartUpload,
	handleCancelUpload,
} = require(path.join(compiled, 'src/worker/uploads/routes.js'));
const { handleCompleteUpload } = require(path.join(compiled, 'src/worker/uploads/publish.js'));
const { handleCopyMove } = require(path.join(compiled, 'src/worker/files/routes.js'));
const { getSessionRecord } = require(path.join(compiled, 'src/worker/session.js'));
const { TRANSFER_LIMITS } = require(path.join(compiled, 'src/worker/files/transfer.js'));
const { createHash } = require('node:crypto');
const hash = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex');
const okLimiter = { limit: async () => ({ success: true }) };
const bearer = (token, body, method = 'POST', headers = {}) =>
	new Request('https://filego.test/api/upload-sessions', { method, headers: { Authorization: `Bearer ${token}`, ...headers }, body });
const jsonBearer = (token, data) => bearer(token, JSON.stringify(data), 'POST', { 'Content-Type': 'application/json' });
async function writableMount(env, req, id = 'second') {
	await handleCreateProvider(req('POST', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }), env);
	await handleCreateProvider(req('POST', { id, type: 'r2', root: `mounts/${id}/`, readOnly: false }), env);
}

test('direct managed-file upload: small PUT and 20 MiB+1 native multipart never stage data', async (t) => {
	const { env, control, files } = await fixture(t);
	const req = await actor(env);
	await handleCreateProvider(req('POST', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }), env);
	Object.assign(env, { UPLOAD_LIMITER: okLimiter, PART_LIMITER: okLimiter, PART_TOTAL_LIMITER: okLimiter });
	const start = await (
		await handleCreateUploadSession(req('POST', { target: { kind: 'files', storageId: 'r2', directory: '' } }), env)
	).json();
	const form = new FormData();
	form.append('files', new File(['small text'], 'small.txt', { type: 'text/plain' }));
	const regular = await (await handleUploadFiles(bearer(start.uploadToken, form), env, start.sessionId)).json();
	assert.equal(await (await files.get('mounts/r2/small.txt')).text(), 'small text');
	const payload = Buffer.alloc(20 * 1024 * 1024 + 1, 53);
	const large = await (
		await handleCreateMultipartUpload(
			jsonBearer(start.uploadToken, { filename: 'large.bin', mimeType: 'application/octet-stream', fileSize: payload.length }),
			env,
			start.sessionId,
		)
	).json();
	assert.equal((await getSessionRecord(control, start.sessionId)).record.multipartUploads[0].directPath, 'large.bin');
	await assert.rejects(
		handleUploadPart(bearer(large.uploadId, Buffer.alloc(0), 'PUT', { 'Content-Length': '0' }), env, start.sessionId, large.fileId, 1),
		code('SIZE_MISMATCH'),
	);
	// A partial parts list is refused after assembly fails verification, which consumes that
	// upload; the successful assembly below therefore uses a fresh multipart upload.
	const firstPart = await (
		await handleUploadPart(
			bearer(large.uploadId, payload.subarray(0, 20 * 1024 * 1024), 'PUT', { 'Content-Length': String(20 * 1024 * 1024) }),
			env,
			start.sessionId,
			large.fileId,
			1,
		)
	).json();
	await assert.rejects(
		handleCompleteMultipartUpload(
			jsonBearer(large.uploadId, { parts: [{ partNumber: 1, etag: firstPart.etag }] }),
			env,
			start.sessionId,
			large.fileId,
		),
		code('SIZE_MISMATCH'),
	);
	const large2 = await (
		await handleCreateMultipartUpload(
			jsonBearer(start.uploadToken, { filename: 'large2.bin', mimeType: 'application/octet-stream', fileSize: payload.length }),
			env,
			start.sessionId,
		)
	).json();
	const parts = [];
	for (let offset = 0; offset < payload.length; offset += 20 * 1024 * 1024) {
		const bytes = payload.subarray(offset, offset + 20 * 1024 * 1024);
		parts.push(
			await (
				await handleUploadPart(
					bearer(large2.uploadId, bytes, 'PUT', { 'Content-Length': String(bytes.length) }),
					env,
					start.sessionId,
					large2.fileId,
					parts.length + 1,
				)
			).json(),
		);
	}
	await handleCompleteMultipartUpload(jsonBearer(large2.uploadId, { parts }), env, start.sessionId, large2.fileId);
	assert.equal(hash(await (await files.get('mounts/r2/large2.bin')).arrayBuffer()), hash(payload));
	const response = await handleCompleteUpload(
		jsonBearer(start.uploadToken, { fileIds: [regular.uploadedFiles[0].fileId, large2.fileId] }),
		env,
		start.sessionId,
	);
	assert.equal((await response.json()).published, true);
	assert.equal((await files.list({ prefix: `${start.sessionId}/` })).objects.length, 0);
	assert.equal((await getSessionRecord(control, start.sessionId)).record.status, 'PUBLISHED');
});

test('native multipart cancellation and no silent overwrite of a racing destination', async (t) => {
	const { env, files } = await fixture(t);
	const req = await actor(env);
	await handleCreateProvider(req('POST', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }), env);
	Object.assign(env, { UPLOAD_LIMITER: okLimiter, PART_LIMITER: okLimiter, PART_TOTAL_LIMITER: okLimiter });
	const start = await (
		await handleCreateUploadSession(req('POST', { target: { kind: 'files', storageId: 'r2', directory: '' } }), env)
	).json();
	const large = await (
		await handleCreateMultipartUpload(
			jsonBearer(start.uploadToken, { filename: 'race.txt', mimeType: 'text/plain', fileSize: 3 }),
			env,
			start.sessionId,
		)
	).json();
	const part = await (
		await handleUploadPart(bearer(large.uploadId, 'new', 'PUT', { 'Content-Length': '3' }), env, start.sessionId, large.fileId, 1)
	).json();
	await files.put('mounts/r2/race.txt', 'existing');
	await assert.rejects(
		handleCompleteMultipartUpload(jsonBearer(large.uploadId, { parts: [part] }), env, start.sessionId, large.fileId),
		code('PATH_CONFLICT'),
	);
	await handleCancelUpload(jsonBearer(start.uploadToken, {}), env, start.sessionId);
	assert.equal(await (await files.get('mounts/r2/race.txt')).text(), 'existing');
	await assert.rejects(
		handleUploadPart(bearer(large.uploadId, 'new', 'PUT', { 'Content-Length': '3' }), env, start.sessionId, large.fileId, 1),
		code('SESSION_NOT_FOUND'),
	);
});

test('cross-storage copy/move is server-side and cursor continuation rejects tampering', async (t) => {
	const { env, files } = await fixture(t);
	const req = await actor(env);
	await writableMount(env, req);
	await files.put('mounts/r2/a.txt', 'hello');
	const call = (kind, body) => handleCopyMove(req('POST', { storageId: 'r2', targetStorageId: 'second', ...body }), env, kind);
	assert.equal((await (await call('copy', { source: 'a.txt', target: 'a.txt' })).json()).state, 'done');
	assert.equal(await (await files.get('mounts/second/a.txt')).text(), 'hello');
	assert.ok(await files.head('mounts/r2/a.txt'));
	await assert.rejects(call('move', { source: 'a.txt', target: 'a.txt' }), code('PATH_CONFLICT'));
	assert.ok(await files.head('mounts/r2/a.txt'));
	const old = { ...TRANSFER_LIMITS };
	Object.assign(TRANSFER_LIMITS, { singleWriteMaxBytes: 1, partBytes: 5 * 1024 * 1024, partsPerStep: 1 });
	t.after(() => Object.assign(TRANSFER_LIMITS, old));
	const bytes = Buffer.alloc(12 * 1024 * 1024, 71);
	await files.put('mounts/r2/b.bin', bytes);
	let response = await call('move', { source: 'b.bin', target: 'b.bin' });
	assert.equal(response.status, 202);
	let progress = await response.json();
	await assert.rejects(
		call('move', { source: 'b.bin', target: 'b.bin', operationId: progress.operationId, cursor: progress.cursor + 'x' }),
		code('INVALID_CURSOR'),
	);
	assert.ok(await files.head('mounts/r2/b.bin'));
	assert.equal(await files.head('mounts/second/b.bin'), null);
	while (progress.state === 'continue')
		progress = await (
			await call('move', { source: 'b.bin', target: 'b.bin', operationId: progress.operationId, cursor: progress.cursor })
		).json();
	assert.equal(progress.state, 'done');
	assert.equal(await files.head('mounts/r2/b.bin'), null);
	assert.equal(hash(await (await files.get('mounts/second/b.bin')).arrayBuffer()), hash(bytes));
});

test('cross-storage partial upload aborts when source changes; destination and old source are not removed', async (t) => {
	const { env, files } = await fixture(t);
	const req = await actor(env);
	await writableMount(env, req);
	const old = { ...TRANSFER_LIMITS };
	Object.assign(TRANSFER_LIMITS, { singleWriteMaxBytes: 1, partBytes: 5 * 1024 * 1024, partsPerStep: 1 });
	t.after(() => Object.assign(TRANSFER_LIMITS, old));
	await files.put('mounts/r2/a.bin', Buffer.alloc(6 * 1024 * 1024, 1));
	const call = (body) =>
		handleCopyMove(req('POST', { storageId: 'r2', targetStorageId: 'second', source: 'a.bin', target: 'a.bin', ...body }), env, 'move');
	const progress = await (await call({})).json();
	assert.equal(progress.state, 'continue');
	await files.put('mounts/r2/a.bin', Buffer.alloc(6 * 1024 * 1024, 2));
	await assert.rejects(call({ operationId: progress.operationId, cursor: progress.cursor }), code('FILE_VERSION_CHANGED'));
	assert.equal(await files.head('mounts/second/a.bin'), null);
	assert.ok(await files.head('mounts/r2/a.bin'));
});

test('editable writable providers update live and preserve files', async (t) => {
	const { env, files } = await fixture(t);
	const req = await actor(env);
	await writableMount(env, req);
	await files.put('mounts/second/keep.txt', 'keep');
	await handleUpdateProvider(req('PATCH', { readOnly: true }), env, 'second');
	assert.equal((await resolveStorage(env, 'second')).info.capabilities.writable, false);
	await handleUpdateProvider(req('PATCH', { readOnly: false, root: 'mounts/second/sub/' }), env, 'second');
	const rebound = await resolveStorage(env, 'second');
	assert.equal(rebound.info.root, 'mounts/second/sub/');
	assert.equal(rebound.info.capabilities.writable, true);
	await assert.rejects(handleUpdateProvider(req('PATCH', { type: 'webdav' }), env, 'second'), code('INVALID_REQUEST'));
	await handleDeleteProvider(req('DELETE'), env, 'second');
	assert.equal(await (await files.get('mounts/second/keep.txt')).text(), 'keep');
});

test('plain Local user files and native moves use real directories and keep the inode', async (t) => {
	const { dir, env } = await fixture(t);
	const req = await actor(env);
	const data = path.join(dir, 'plain');
	const bucket = new LocalObjectBucket(data, () => true);
	env.RUNTIME_SERVICES.builtinBucket = bucket;
	env.RUNTIME_SERVICES.builtinNamespace = `disk:${data}`;
	env.RUNTIME_SERVICES.builtinCapabilities.nativeDirectoryMove = true;
	await handleCreateProvider(req('POST', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }), env);
	const { resolveDriver } = require(path.join(compiled, 'src/worker/drivers/resolve.js'));
	const { handleCopyMove } = require(path.join(compiled, 'src/worker/files/routes.js'));
	const { driver } = await resolveDriver(env, 'r2');
	await driver.mkdir('dir');
	await driver.mkdir('empty');
	await driver.writeNew('dir/a.txt', new Response('local bytes').body, 11, 'text/plain');
	assert.equal((await driver.stat('empty')).kind, 'directory');
	assert.ok((await driver.list('')).entries.some((e) => e.path === 'empty'));
	assert.deepEqual(await readdir(path.join(data, 'dir')), ['a.txt']);
	const original = await stat(path.join(data, 'dir', 'a.txt'));
	const result = await handleCopyMove(
		req('POST', { storageId: 'r2', targetStorageId: 'r2', source: 'dir/a.txt', target: 'dir/b.txt' }),
		env,
		'move',
	);
	assert.equal((await result.json()).state, 'done');
	assert.equal((await stat(path.join(data, 'dir', 'b.txt'))).ino, original.ino);
	assert.deepEqual(await readdir(path.join(data, 'dir')), ['b.txt']);
	assert.equal(await readFile(path.join(data, 'dir', 'b.txt'), 'utf8'), 'local bytes');
	await driver.delete('dir/b.txt', { expectedVersion: (await driver.stat('dir/b.txt')).version });
	assert.equal(await driver.stat('dir/b.txt'), null);
	await driver.mkdir('dir/nested/empty');
	await driver.writeNew('dir/nested/file.txt', new Response('bytes').body, 5);
	const inode = (await stat(path.join(data, 'dir'))).ino;
	assert.equal(
		(await (await handleCopyMove(req('POST', { storageId: 'r2', source: 'dir', target: 'renamed' }), env, 'move')).json()).state,
		'done',
	);
	assert.equal((await stat(path.join(data, 'renamed'))).ino, inode);
	assert.equal(await driver.stat('dir'), null);
	assert.equal(await readFile(path.join(data, 'renamed/nested/file.txt'), 'utf8'), 'bytes');
	assert.equal((await driver.stat('renamed/nested/empty')).kind, 'directory');
});
test('data key envelope rotation preserves existing password, TOTP and provider credentials and rejects old sessions', async (t) => {
	const { env, control } = await fixture(t);
	const req = await actor(env);
	const { dataRoot, KEYRING_KEY } = require(path.join(compiled, 'src/worker/auth/keyring.js'));
	const { loginWithPassword } = require(path.join(compiled, 'src/worker/auth/login.js'));
	const { requireOwner } = require(path.join(compiled, 'src/worker/auth/sessions.js'));
	const { sealSeed, openSeed } = require(path.join(compiled, 'src/worker/auth/totp.js'));
	const seed = new Uint8Array([1, 2, 3, 4, 5]);
	const sealed = await sealSeed(seed, await dataRoot(env));
	await handleCreateProvider(
		req('POST', { id: 'backup', type: 's3', bucket: 'test-bucket', credentials: { ACCESS_KEY_ID: 'ak', SECRET_ACCESS_KEY: 'sk' } }),
		env,
	);
	const dataKey = await dataRoot(env);
	assert.notEqual(dataKey, secret);
	assert.ok(!(await (await control.get(KEYRING_KEY)).text()).includes(secret));
	const next = { ...env, JWT_SECRET: 'synthetic-new-signing-secret-2026', JWT_SECRET_PREVIOUS: secret };
	assert.equal(await dataRoot(next), dataKey);
	await assert.rejects(requireOwner(req('GET'), control, next.JWT_SECRET, { mutating: false }), code('AUTH_INVALID'));
	const after = { ...next, JWT_SECRET_PREVIOUS: undefined };
	const session = await loginWithPassword(after, 'Synthetic!Password-1234', Math.floor(Date.now() / 1000));
	assert.ok(session.sid);
	assert.deepEqual(await openSeed(sealed, await dataRoot(after)), seed);
	assert.equal((await loadRegistry(after)).secrets.backup.SECRET_ACCESS_KEY, 'sk');
	await assert.rejects(dataRoot({ ...env, JWT_SECRET: 'unknown-unrelated-secret' }), code('KEYRING_LOCKED'));
	assert.equal(await dataRoot(after), dataKey);
});

test('fresh Node layout isolates My Files from state and share-owned bytes; 101 MiB multipart is byte exact', async (t) => {
	const { env, dir, control, files: shares } = await fixture(t);
	const data = path.join(dir, 'myfiles');
	const user = new LocalObjectBucket(data, () => true);
	env.RUNTIME_SERVICES.builtinBucket = user;
	env.RUNTIME_SERVICES.builtinNamespace = `disk:${data}`;
	const req = await actor(env);
	await handleCreateProvider(req('POST', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }), env);
	const managed = await (
		await handleCreateUploadSession(req('POST', { target: { kind: 'files', storageId: 'r2', directory: '' } }), env)
	).json();
	const size = 101 * 1024 * 1024 + 7;
	const partBytes = 20 * 1024 * 1024;
	const started = await (
		await handleCreateMultipartUpload(
			jsonBearer(managed.uploadToken, { filename: 'large.bin', mimeType: 'application/octet-stream', fileSize: size }),
			env,
			managed.sessionId,
		)
	).json();
	const parts = [];
	const expected = createHash('sha256');
	for (let offset = 0; offset < size; offset += partBytes) {
		const part = Buffer.alloc(Math.min(partBytes, size - offset), parts.length + 1);
		expected.update(part);
		parts.push(
			await (
				await handleUploadPart(
					bearer(started.uploadId, part, 'PUT', { 'Content-Length': String(part.length) }),
					env,
					managed.sessionId,
					started.fileId,
					parts.length + 1,
				)
			).json(),
		);
	}
	assert.equal(parts.length, 6);
	await handleCompleteMultipartUpload(jsonBearer(started.uploadId, { parts }), env, managed.sessionId, started.fileId);
	await handleCompleteUpload(jsonBearer(managed.uploadToken, { fileIds: [started.fileId] }), env, managed.sessionId);
	const actual = createHash('sha256');
	const obj = await user.get('large.bin');
	assert.equal(obj.size, size);
	for await (const bytes of obj.body) actual.update(bytes);
	assert.equal(actual.digest('hex'), expected.digest('hex'));
	const share = await (await handleCreateUploadSession(req('POST', {}), env)).json();
	const form = new FormData();
	form.append('files', new File(['share bytes'], 'share.txt'));
	const result = await (await handleUploadFiles(bearer(share.uploadToken, form), env, share.sessionId)).json();
	const id = result.uploadedFiles[0].fileId;
	const complete = await (
		await handleCompleteUpload(jsonBearer(share.uploadToken, { fileIds: [id], validityDays: 7 }), env, share.sessionId)
	).json();
	assert.ok(complete.retrievalCode);
	assert.equal(await (await shares.get(`${share.sessionId}/${id}`)).text(), 'share bytes');
	assert.equal(await shares.head('large.bin'), null);
	assert.equal(await control.head('large.bin'), null);
	const { driver } = await require(path.join(compiled, 'src/worker/drivers/resolve.js')).resolveDriver(env, 'r2');
	assert.deepEqual(
		(await driver.list('')).entries.map((e) => e.name),
		['large.bin'],
	);
	assert.deepEqual(await readdir(data), ['large.bin']);
});

test('optional RC driver writes, copies, moves and deletes through a simulated RC peer', async () => {
	const entries = new Map();
	const meta = (p) => {
		const data = entries.get(p);
		return data === undefined
			? null
			: { Name: p.split('/').at(-1), Path: p, IsDir: data === null, Size: data?.length ?? -1, ModTime: '2026-12-06T00:00:00Z' };
	};
	const rc = {
		epoch: 'test',
		async call(method, args) {
			if (method === 'operations/stat') return { item: args.remote === '' ? { IsDir: true } : meta(args.remote) };
			if (method === 'operations/mkdir') {
				entries.set(args.remote, null);
				return {};
			}
			if (method === 'operations/list')
				return {
					list: [...entries.keys()]
						.filter(
							(p) => p.startsWith(args.remote ? `${args.remote}/` : '') && !p.slice(args.remote ? args.remote.length + 1 : 0).includes('/'),
						)
						.map((p) => ({ ...meta(p), Path: p.split('/').at(-1) })),
				};
			if (method === 'operations/copyfile' || method === 'operations/movefile') {
				entries.set(args.dstRemote, entries.get(args.srcRemote));
				if (method === 'operations/movefile') entries.delete(args.srcRemote);
				return {};
			}
			if (method === 'operations/deletefile' || method === 'operations/rmdir') {
				entries.delete(args.remote);
				return {};
			}
			throw Error(method);
		},
		async read(_name, p) {
			return new Response(entries.get(p));
		},
		async upload(_name, p, body, size) {
			const data = Buffer.from(await new Response(body).arrayBuffer());
			assert.equal(data.length, size);
			entries.set(p, data);
		},
	};
	const driver = createRcDriver(rc, remote, '');
	await driver.mkdir('dir');
	// Idempotent like the object-store driver: an existing directory is accepted.
	await driver.mkdir('dir');
	await driver.writeNew('dir/a.txt', new Response('bytes').body, 'text/plain', 5);
	// A file at the path still conflicts.
	await assert.rejects(driver.mkdir('dir/a.txt'), code('PATH_CONFLICT'));
	// Staged replacement overwrites the file without ever exposing a partial object.
	await driver.writeNew('dir/rep.txt', new Response('12345').body, 'text/plain', 5);
	await driver.replaceFile('dir/rep.txt', new Response('abcde').body, 'text/plain', 5);
	assert.equal(await new Response((await driver.read('dir/rep.txt', { kind: 'full' })).body).text(), 'abcde');
	await assert.rejects(driver.replaceFile('dir', new Response('x').body, 'text/plain', 1), code('PATH_CONFLICT'));
	await driver.removeFile('dir/rep.txt');
	assert.equal((await driver.list('dir')).entries[0].name, 'a.txt');
	assert.equal(await new Response((await driver.read('dir/a.txt', { kind: 'full' })).body).text(), 'bytes');
	await driver.copyMove('copy', 'dir/a.txt', 'dir/b.txt');
	await driver.copyMove('move', 'dir/b.txt', 'dir/c.txt');
	assert.equal(await driver.stat('dir/b.txt'), null);
	assert.equal(await new Response((await driver.read('dir/c.txt', { kind: 'full' })).body).text(), 'bytes');
	await driver.removeFile('dir/a.txt');
	await driver.removeFile('dir/c.txt');
	await driver.removeTree('dir', []);
	assert.equal(await driver.stat('dir'), null);
});

test('owner ZIP uses a short signed URL; the cookie and intact signature are required', async (t) => {
	const { env, files } = await fixture(t);
	const req = await actor(env);
	await handleCreateProvider(req('POST', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }), env);
	await files.put('mounts/r2/docs/a.txt', 'zip bytes');
	const { handleAuthorizeManagedBundle, handleDownloadManagedBundle } = require(path.join(compiled, 'src/worker/files/content.js'));
	const grant = await (await handleAuthorizeManagedBundle(req('POST', { storageId: 'r2', dir: 'docs' }), env)).json();
	await assert.rejects(handleDownloadManagedBundle(new Request(`https://filego.test${grant.url}`), env), code('AUTH_REQUIRED'));
	await assert.rejects(handleDownloadManagedBundle(req('GET', undefined, grant.url + 'x'), env), code('AUTH_INVALID'));
	const result = await handleDownloadManagedBundle(req('GET', undefined, grant.url), env);
	assert.equal(result.headers.get('content-type'), 'application/zip');
	const zip = Buffer.from(await result.arrayBuffer());
	assert.equal(zip.readUInt32LE(0), 0x04034b50);
	assert.ok(zip.includes(Buffer.from('zip bytes')));
});

test('native >5 GiB copy plans bounded UploadPartCopy calls, never downloads source bytes', async (t) => {
	const { env } = await fixture(t);
	const req = await actor(env);
	await handleCreateProvider(req('POST', { id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }), env);
	const size = 5 * 1024 ** 3 + 7;
	const copied = [];
	let completed = false;
	const head = (key) => ({ key, size, etag: 'synthetic-etag', uploaded: new Date('2026-12-06T00:00:00Z') });
	const bucket = {
		async head(key) {
			return key === 'large.bin' || (key === 'copy.bin' && completed) ? head(key) : null;
		},
		async list() {
			return { objects: [], delimitedPrefixes: [], truncated: false };
		},
		async get() {
			throw Error('must not fetch source bytes');
		},
		async transferObject() {
			return false;
		},
		async createMultipartUpload() {
			return { uploadId: 'synthetic-multipart' };
		},
		resumeMultipartUpload() {
			return {
				async complete(parts) {
					assert.equal(parts.length, 6);
					completed = true;
				},
				async abort() {
					throw Error('unexpected abort');
				},
			};
		},
		async copyPart(source, target, id, number, offset, length, version) {
			assert.equal(source, 'large.bin');
			assert.equal(target, 'copy.bin');
			assert.equal(id, 'synthetic-multipart');
			assert.equal(version, 'synthetic-etag');
			copied.push({ number, offset, length });
			return { partNumber: number, etag: `part-${number}` };
		},
	};
	env.RUNTIME_SERVICES.builtinBucket = bucket;
	const call = (body) => handleCopyMove(req('POST', { storageId: 'r2', source: 'large.bin', target: 'copy.bin', ...body }), env, 'copy');
	let view = await (await call({})).json();
	assert.equal(view.state, 'continue');
	assert.equal(copied.length, 4);
	while (view.state === 'continue') view = await (await call({ operationId: view.operationId, cursor: view.cursor })).json();
	assert.equal(view.state, 'done');
	assert.equal(copied.length, 6);
	assert.equal(copied.at(-1).length, 7);
	assert.equal(
		copied.reduce((n, p) => n + p.length, 0),
		size,
	);
});

test('failed sized replacement does not destroy an existing Local destination', async (t) => {
	const { env, files } = await fixture(t);
	const req = await actor(env);
	await writableMount(env, req);
	const { resolveDriver } = require(path.join(compiled, 'src/worker/drivers/resolve.js'));
	const { driver } = await resolveDriver(env, 'second');
	await files.put('mounts/second/replace.txt', 'original');
	const broken = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('short'));
			controller.close();
		},
	});
	await assert.rejects(driver.writeNew('replace.txt', broken, 20, 'text/plain', true));
	assert.equal(await (await files.get('mounts/second/replace.txt')).text(), 'original');
	const good = new Blob(['replacement']).stream();
	await driver.writeNew('replace.txt', good, 11, 'text/plain', true);
	assert.equal(await (await files.get('mounts/second/replace.txt')).text(), 'replacement');
});
