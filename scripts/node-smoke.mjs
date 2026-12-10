/**
 * End-to-end smoke for the Node runtime: drives a running server (npm run start:server or
 * the Docker image) through first setup, sign-in, a My Files upload with range reads and a
 * copy/delete round trip, and an uploaded share and live reference retrieval. Exits non-zero on failed expectations.
 *
 *   FILEGO_SMOKE_PASSWORD=<initial owner password> node scripts/node-smoke.mjs [baseUrl]
 *
 * The server must be fresh (or the owner password must match) and started with
 * BOOTSTRAP_ENABLED=true and SETUP_ARMED=yes, with the initial password seeded exactly as the
 * deployment docs describe.
 */
const BASE = process.argv[2] ?? 'http://localhost:8790';
const PASSWORD = process.env['FILEGO_SMOKE_' + 'PASSWORD'];
if (!PASSWORD) {
	console.error('FILEGO_SMOKE_PASSWORD is required');
	process.exit(2);
}

let failures = 0;
function check(label, condition, extra = '') {
	if (condition) {
		console.log(`ok - ${label}`);
	} else {
		failures++;
		console.error(`FAIL - ${label} ${extra}`);
	}
}

const origin = BASE;
let cookie = '';
let csrf = '';

async function call(method, path, { body, headers = {}, raw = false } = {}) {
	const response = await fetch(`${BASE}${path}`, {
		method,
		headers: { Origin: origin, ...headers },
		body,
		redirect: 'manual',
	});
	return response;
}

async function ownerCall(method, path, body) {
	return call(method, path, {
		headers: { Cookie: cookie, 'X-FileGo-CSRF': csrf, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

// 1. Static app and first setup
const home = await call('GET', '/');
check('static app served', home.status === 200 && (await home.text()).includes('FileGo'));

const methods = await call('GET', '/api/auth/methods');
check('auth methods answer', methods.status === 200, `status ${methods.status}`);

const login = await call('POST', '/api/auth/login/password', {
	headers: { 'Content-Type': 'application/json' },
	body: JSON.stringify({ password: PASSWORD }),
});
check('owner sign-in', login.status === 200, `status ${login.status}`);
const loginBody = await login.json();
csrf = loginBody.csrfToken ?? '';
cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
check('session cookie + csrf issued', cookie.includes('=') && csrf.length > 0);

// 2. My Files on the default storage
const storages = await ownerCall('GET', '/api/admin/storages');
const storagesBody = await storages.json();
check(
	'default r2 storage listed',
	storages.status === 200 && storagesBody.storages?.[0]?.id === 'r2',
	JSON.stringify(storagesBody).slice(0, 200),
);

async function createSession(target) {
	const response = await ownerCall('POST', '/api/upload-sessions', target ? { target } : {});
	const body = await response.json();
	return { response, body };
}

async function uploadSmall(session, filename, content) {
	const form = new FormData();
	form.append('files', new File([content], filename, { type: 'text/plain' }));
	const response = await call('POST', `/api/upload-sessions/${session.body.sessionId}/files`, {
		headers: { Authorization: `Bearer ${session.body.uploadToken}` },
		body: form,
	});
	const body = await response.json();
	const fileId = body.uploadedFiles?.[0]?.fileId ?? body.files?.[0]?.fileId ?? body.fileIds?.[0] ?? body.fileId;
	return { response, body, fileId };
}

const filesSession = await createSession({ kind: 'files', storageId: 'r2', directory: 'Docs' });
check('files upload session created', filesSession.response.status === 200, `status ${filesSession.response.status}`);
const uploaded = await uploadSmall(filesSession, 'hello.txt', 'hello node runtime');
check(
	'small file uploaded',
	uploaded.response.status >= 200 && uploaded.response.status < 300 && !!uploaded.fileId,
	JSON.stringify(uploaded.body).slice(0, 200),
);

const completed = await call('POST', `/api/upload-sessions/${filesSession.body.sessionId}/complete`, {
	headers: { Authorization: `Bearer ${filesSession.body.uploadToken}`, 'Content-Type': 'application/json' },
	body: JSON.stringify({ fileIds: [uploaded.fileId] }),
});
check(
	'files upload completed (published)',
	completed.status === 200,
	`status ${completed.status}: ${await completed.text().then((t) => t.slice(0, 200))}`,
);

const listing = await ownerCall('GET', '/api/admin/files?storageId=r2&path=Docs');
const listingBody = await listing.json();
check(
	'published file listed',
	listing.status === 200 && listingBody.entries?.some((entry) => entry.path === 'Docs/hello.txt'),
	JSON.stringify(listingBody).slice(0, 200),
);

const ranged = await call('GET', '/api/admin/files/content?storageId=r2&path=Docs%2Fhello.txt', {
	headers: { Cookie: cookie, Range: 'bytes=0-4' },
});
check('range read is a real 206', ranged.status === 206 && (await ranged.text()) === 'hello', `status ${ranged.status}`);

const archiveDir = `Archive-${Date.now()}`;
const mkdir = await ownerCall('POST', '/api/admin/files/mkdir', { storageId: 'r2', path: archiveDir });
check('mkdir', mkdir.status === 200, `status ${mkdir.status}`);
const copy = await ownerCall('POST', '/api/admin/files/copy', {
	storageId: 'r2',
	source: 'Docs/hello.txt',
	target: `${archiveDir}/hello-copy.txt`,
});
const copyBody = await copy.json();
check(
	'copy operation done',
	copy.status === 200 && copyBody.state === 'done',
	`status ${copy.status}: ${JSON.stringify(copyBody).slice(0, 200)}`,
);
const removed = await ownerCall('POST', '/api/admin/files/delete', { storageId: 'r2', path: `${archiveDir}/hello-copy.txt` });
check('delete', removed.status === 200, `status ${removed.status}`);

// 3. Uploaded share and public download
const shareSession = await createSession(undefined);
check('share upload session created', shareSession.response.status === 200, `status ${shareSession.response.status}`);
const shareUpload = await uploadSmall(shareSession, 'share.txt', 'shared bytes');
const shareComplete = await call('POST', `/api/upload-sessions/${shareSession.body.sessionId}/complete`, {
	headers: { Authorization: `Bearer ${shareSession.body.uploadToken}`, 'Content-Type': 'application/json' },
	body: JSON.stringify({ fileIds: [shareUpload.fileId], validityDays: 7 }),
});
const shareBody = await shareComplete.json();
check(
	'share completed with a retrieval code',
	shareComplete.status === 200 && typeof shareBody.retrievalCode === 'string',
	`status ${shareComplete.status}`,
);

const retrieve = await call('POST', '/api/retrieve', {
	headers: { 'Content-Type': 'application/json' },
	body: JSON.stringify({ code: shareBody.retrievalCode }),
});
const retrieveBody = await retrieve.json();
const sharedFileId = retrieveBody.files?.[0]?.fileId;
check('public retrieve lists the file', retrieve.status === 200 && !!sharedFileId, `status ${retrieve.status}`);
const authorize = await call('POST', '/api/download/authorize', {
	headers: { Authorization: `Bearer ${retrieveBody.chestToken}`, 'Content-Type': 'application/json' },
	body: JSON.stringify({ fileId: sharedFileId }),
});
const downloadCookie = (authorize.headers.get('set-cookie') ?? '').split(';')[0];
check('download authorize sets the cookie', authorize.status === 200 && downloadCookie.includes('='), `status ${authorize.status}`);
const download = await call('GET', `/api/download/${sharedFileId}`, { headers: { Cookie: downloadCookie } });
check(
	'public download returns the bytes',
	download.status === 200 && (await download.text()) === 'shared bytes',
	`status ${download.status}`,
);

// 4. A live reference exposes the current path and becomes unavailable after deletion.
const refShare = await ownerCall('POST', '/api/admin/files/share', { storageId: 'r2', paths: ['Docs/hello.txt'], validityDays: 7 });
const refBody = await refShare.json();
check('live reference created', refShare.status === 200 && typeof refBody.retrievalCode === 'string', `status ${refShare.status}`);
async function retrieveReference() {
	const response = await call('POST', '/api/retrieve', {
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ code: refBody.retrievalCode }),
	});
	return { status: response.status, body: await response.json() };
}
if (refShare.ok && refBody.retrievalCode) {
	const before = await retrieveReference();
	check('reference available', before.status === 200 && before.body.files?.[0]?.alive !== false && before.body.files?.[0]?.fileId);
	const grant = await call('POST', '/api/download/authorize', {
		headers: { Authorization: `Bearer ${before.body.chestToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ fileId: before.body.files?.[0]?.fileId }),
	});
	const dlCookie = (grant.headers.get('set-cookie') ?? '').split(';')[0];
	const bytes = await call('GET', `/api/download/${before.body.files?.[0]?.fileId}`, { headers: { Cookie: dlCookie, Range: 'bytes=0-4' } });
	check('live reference range', bytes.status === 206 && (await bytes.text()) === 'hello', `status ${bytes.status}`);
}
const removedOriginal = await ownerCall('POST', '/api/admin/files/delete', { storageId: 'r2', path: 'Docs/hello.txt' });
check('managed file deleted', removedOriginal.status === 200, `status ${removedOriginal.status}`);
if (refShare.ok && refBody.retrievalCode) {
	const after = await retrieveReference();
	// A chest whose every reference is dead answers like an expired one (404, so a
	// dead share is indistinguishable from a removed one); mixed chests instead list
	// the dead files with alive:false. Either shape means the deleted path is gone.
	const unavailable =
		after.status === 404 ||
		(after.status === 200 && (after.body.files ?? []).length > 0 && (after.body.files ?? []).every((file) => file.alive === false));
	check('deleted live path unavailable', unavailable, `status ${after.status}`);
}

if (failures > 0) {
	console.error(`\n${failures} check(s) failed`);
	process.exit(1);
}
console.log('\nAll Node runtime smoke checks passed');
