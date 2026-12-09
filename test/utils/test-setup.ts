import { env } from 'cloudflare:test';
import { dataRoot } from '../../src/worker/auth/keyring';
import { createOwnerOnce, loadOwner } from '../../src/worker/auth/owner';

// Test environment setup
export const TEST_JWT_SECRET = 'test-jwt-secret-for-vitest-only';
export const TEST_ORIGIN = 'https://example.com';
export const TEST_OWNER_PASSWORD = 'test-owner-password-0123456789';

// The owner record as stored; a test that calls this expects an owner to exist
export async function ownerRecord() {
	const loaded = await loadOwner(env.R2_STORAGE);
	if (!loaded) {
		throw new Error('Owner record is missing');
	}
	return loaded.owner;
}

// Text of a stored object; a test that calls this expects the object to exist
export async function objectText(key: string): Promise<string> {
	const object = await env.R2_STORAGE.get(key);
	if (!object) {
		throw new Error(`Missing object ${key}`);
	}
	return object.text();
}

// The user-data bucket under test (files/ trees and session content). Mirrors the
// worker's dataBucket(): a bound R2_FILES when the deployment splits the stores,
// otherwise the single shared bucket.
export function userBucket(): R2Bucket {
	return (env.R2_FILES ?? env.R2_STORAGE) as unknown as R2Bucket;
}

// Removes every object from both buckets so each test starts from empty storage
export async function resetStorage() {
	for (const bucket of [env.R2_STORAGE, env.R2_FILES].filter(Boolean)) {
		let cursor: string | undefined;
		do {
			const page = await (bucket as R2Bucket).list({ cursor });
			if (page.objects.length > 0) {
				await (bucket as R2Bucket).delete(page.objects.map((object) => object.key));
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}
}

export async function setupTestEnvironment() {
	// Set environment variables for each test
	env.JWT_SECRET = TEST_JWT_SECRET;

	await resetStorage();
}

// Wrapper for fetch that ensures proper environment variable handling
// Every test request gets its own client address, so the per-address limits of one test never affect another.
// Tests that exercise limits pass their own address explicitly.
export function randomClientIp(): string {
	const octet = () => Math.floor(Math.random() * 254) + 1;
	return `198.51.${octet()}.${octet()}`;
}

export async function testFetch(url: string, init?: RequestInit): Promise<Response> {
	const { env, createExecutionContext, waitOnExecutionContext } = await import('cloudflare:test');
	const worker = (await import('../../src/worker/index')).default;

	const headers = new Headers(init?.headers);
	if (!headers.has('CF-Connecting-IP')) {
		headers.set('CF-Connecting-IP', randomClientIp());
	}
	const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
	const request = new IncomingRequest(url, { ...init, headers } as RequestInit<IncomingRequestCfProperties>);

	const ctx = createExecutionContext();
	const response = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);

	return response;
}

// Signs the test owner in through the real password endpoint, creating the owner first if the bucket has none
export async function ownerSignIn(): Promise<{ cookie: string; csrfToken: string }> {
	await createOwnerOnce(env.R2_STORAGE, TEST_OWNER_PASSWORD, await dataRoot(env));
	const response = await testFetch(`${TEST_ORIGIN}/api/auth/login/password`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN },
		body: JSON.stringify({ password: TEST_OWNER_PASSWORD }),
	});
	if (response.status !== 200) {
		throw new Error(`Owner sign-in failed with ${response.status}`);
	}
	const cookie = (response.headers.get('Set-Cookie') ?? '').split(';')[0];
	const { csrfToken } = (await response.json()) as { csrfToken: string };
	return { cookie, csrfToken };
}

// Creates the suite's ordinary `r2` mount (mounts/r2/) through the admin API, so tests
// exercise the same explicit-provider path a real deployment uses. The fresh registry
// is empty; nothing is auto-seeded.
export async function ensureTestR2Provider(owner: { cookie: string; csrfToken: string }): Promise<void> {
	const response = await testFetch(`${TEST_ORIGIN}/api/admin/storages`, {
		method: 'POST',
		headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
		body: JSON.stringify({ id: 'r2', type: 'r2', root: 'mounts/r2/', readOnly: false }),
	});
	if (response.status !== 201) {
		throw new Error(`Test provider setup failed with ${response.status}: ${await response.text()}`);
	}
}
// Starts an upload session the way the upload page does: as the signed-in owner, with CSRF
export async function createTestSession() {
	const owner = await ownerSignIn();
	const createResponse = await testFetch(`${TEST_ORIGIN}/api/upload-sessions`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Origin: TEST_ORIGIN,
			Cookie: owner.cookie,
			'X-FileGo-CSRF': owner.csrfToken,
		},
		body: JSON.stringify({}),
	});
	if (createResponse.status !== 200) {
		throw new Error(`Upload session creation failed with ${createResponse.status}`);
	}

	const createData = (await createResponse.json()) as any;
	return {
		sessionId: createData.sessionId,
		uploadToken: createData.uploadToken,
	};
}

// Retrieval uses POST with the code in the JSON body, so it never appears in a URL
export async function postRetrieve(code: unknown, init: { rawBody?: string } = {}): Promise<Response> {
	return testFetch('https://example.com/api/retrieve', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: init.rawBody ?? JSON.stringify({ code }),
	});
}

// Downloads one file the way the browser does: authorize with the retrieval token, then GET with the file's cookie
export async function fetchDownload(chestToken: string, fileId: string): Promise<Response> {
	const authorized = await testFetch('https://example.com/api/download/authorize', {
		method: 'POST',
		headers: { Authorization: `Bearer ${chestToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ fileId }),
	});
	if (authorized.status !== 200) {
		return authorized;
	}
	const cookie = (authorized.headers.get('Set-Cookie') ?? '').split(';')[0];
	await authorized.text();
	return testFetch(`https://example.com/api/download/${fileId}`, { headers: { Cookie: cookie } });
}
