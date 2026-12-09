import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { ensureTestR2Provider, ownerSignIn, setupTestEnvironment, testFetch, TEST_ORIGIN, userBucket } from './utils/test-setup';

const MiB = 1024 * 1024;

describe('streaming multipart managed uploads', () => {
	beforeEach(setupTestEnvironment);

	it('uploads three streamed parts, leaves the session ETag unchanged, publishes R2 bytes', async () => {
		const owner = await ownerSignIn();
		await ensureTestR2Provider(owner);
		const created = await testFetch(`${TEST_ORIGIN}/api/upload-sessions`, {
			method: 'POST',
			headers: { Origin: TEST_ORIGIN, Cookie: owner.cookie, 'X-FileGo-CSRF': owner.csrfToken, 'Content-Type': 'application/json' },
			body: JSON.stringify({ target: { kind: 'files', storageId: 'r2', directory: '' } }),
		});
		expect(created.status).toBe(200);
		const { sessionId, uploadToken } = (await created.json()) as { sessionId: string; uploadToken: string };
		const root = `${TEST_ORIGIN}/api/upload-sessions/${sessionId}`;
		const declaredSize = 21 * MiB;
		const create = await testFetch(`${root}/multipart/create`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ filename: 'streamed.bin', mimeType: 'application/octet-stream', fileSize: declaredSize }),
		});
		expect(create.status).toBe(200);
		const { fileId, uploadId } = (await create.json()) as { fileId: string; uploadId: string };
		const before = await env.R2_STORAGE.head(`sessions/${sessionId}`);
		const parts: { partNumber: number; etag: string }[] = [];
		for (const [index, size] of [10 * MiB, 10 * MiB, MiB].entries()) {
			const response = await testFetch(`${root}/multipart/${fileId}/parts/${index + 1}`, {
				method: 'PUT',
				headers: { Authorization: `Bearer ${uploadId}`, 'Content-Length': String(size) },
				body: new Uint8Array(size).fill(index + 1),
			});
			expect(response.status).toBe(200);
			parts.push((await response.json()) as { partNumber: number; etag: string });
		}
		expect(before).not.toBeNull();
		expect((await env.R2_STORAGE.head(`sessions/${sessionId}`))?.etag).toBe(before?.etag);
		const complete = await testFetch(`${root}/multipart/${fileId}/complete`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${uploadId}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ parts }),
		});
		expect(complete.status).toBe(200);
		await complete.text();
		const publish = await testFetch(`${root}/complete`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ fileIds: [fileId] }),
		});
		expect(publish.status).toBe(200);
		await publish.text();
		expect((await userBucket().head('mounts/r2/streamed.bin'))?.size).toBe(declaredSize);
		for (const [offset, value] of [
			[0, 1],
			[10 * MiB, 2],
			[20 * MiB, 3],
		]) {
			const bytes = await userBucket().get('mounts/r2/streamed.bin', { range: { offset, length: 1 } });
			expect(new Uint8Array(await bytes!.arrayBuffer())[0]).toBe(value);
		}
		expect(await userBucket().head(`${sessionId}/${fileId}`)).toBeNull();
	});
});
