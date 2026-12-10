import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { createTestSession, ownerSignIn, postRetrieve, setupTestEnvironment, testFetch, TEST_ORIGIN } from './utils/test-setup';

async function makeShare(name: string, validityDays = 7, title?: string) {
	const { sessionId, uploadToken } = await createTestSession();
	const form = new FormData();
	form.append('files', new File([`content of ${name}`], name, { type: 'text/plain' }));
	const uploaded = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${sessionId}/files`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${uploadToken}` },
		body: form,
	});
	const fileIds = ((await uploaded.json()) as any).uploadedFiles.map((f: any) => f.fileId);
	const done = await testFetch(`${TEST_ORIGIN}/api/upload-sessions/${sessionId}/complete`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ fileIds, validityDays, ...(title !== undefined ? { title } : {}) }),
	});
	expect(done.status).toBe(200);
	return { code: ((await done.json()) as any).retrievalCode as string, sessionId };
}

async function patchShare(sessionId: string, body: unknown) {
	const owner = await ownerSignIn();
	return testFetch(`${TEST_ORIGIN}/api/admin/shares/${sessionId}`, {
		method: 'PATCH',
		headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
}

async function listShares() {
	const owner = await ownerSignIn();
	const response = await testFetch(`${TEST_ORIGIN}/api/admin/shares?limit=50`, {
		headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie },
	});
	expect(response.status).toBe(200);
	return (await response.json()) as { shares: any[] };
}

async function manifestTitle(code: string) {
	const object = await env.R2_STORAGE.get(`codes/${code}`);
	return ((await object?.json()) as any)?.title ?? null;
}

describe('share titles', () => {
	beforeEach(async () => {
		await setupTestEnvironment();
	});

	it('a title given at creation shows on retrieval and in the records list', async () => {
		const share = await makeShare('a.txt', 7, 'Trip photos');
		const retrieved = await postRetrieve(share.code);
		expect(retrieved.status).toBe(200);
		expect(((await retrieved.json()) as any).title).toBe('Trip photos');

		const { shares } = await listShares();
		expect(shares.find((item) => item.retrievalCode === share.code)?.title).toBe('Trip photos');
	});

	it('shares without a title read back null, and whitespace trims to untitled', async () => {
		const plain = await makeShare('a.txt');
		const retrieved = await postRetrieve(plain.code);
		expect(((await retrieved.json()) as any).title).toBeNull();

		const spaced = await makeShare('b.txt', 7, '   ');
		expect(await manifestTitle(spaced.code)).toBeNull();

		const { shares } = await listShares();
		expect(shares.find((item) => item.retrievalCode === plain.code)?.title).toBeNull();
	});

	it('renaming a share touches only its label, never its expiry', async () => {
		const share = await makeShare('a.txt', 7);
		const before = new Date(((await (await postRetrieve(share.code)).json()) as any).expiryDate).getTime();

		const response = await patchShare(share.sessionId, { title: 'Family album' });
		expect(response.status).toBe(200);
		expect(((await response.json()) as any).title).toBe('Family album');
		expect(await manifestTitle(share.code)).toBe('Family album');

		const after = (await listShares()).shares.find((item) => item.sessionId === share.sessionId);
		expect(after?.title).toBe('Family album');
		expect(new Date(((await (await postRetrieve(share.code)).json()) as any).expiryDate).getTime()).toBe(before);
	});

	it('title and expiry can move together, and unknown shares are 404', async () => {
		const share = await makeShare('a.txt', 1);
		const response = await patchShare(share.sessionId, { validityDays: 30, title: 'Long-lived' });
		expect(response.status).toBe(200);
		const body = (await response.json()) as any;
		expect(body.title).toBe('Long-lived');
		expect(body.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));

		expect((await patchShare('00000000-0000-4000-8000-000000000000', { title: 'Ghost' })).status).toBe(404);
		expect((await patchShare(share.sessionId, {})).status).toBe(400);
	});
});
