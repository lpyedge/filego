import { describe, it, expect, vi, afterEach } from 'vitest';
import { filesApi, type FileOperationView } from '../../src/web/shared/lib/files-api';

/** The browser advances every signed continuation until completion. */
afterEach(() => {
	vi.restoreAllMocks();
});

function operation(state: string): FileOperationView {
	return {
		operationId: 'op-1',
		kind: 'copy',
		source: 'a.bin',
		target: 'b.bin',
		size: 100,
		state,
		copiedBytes: 0,
		error: null,
		...(state === 'continue' ? { cursor: 'signed-cursor' } : {}),
	};
}

describe('filesApi.transferStep', () => {
	it('posts one bounded step to the transfer endpoint of its kind and returns the operation view', async () => {
		const calls: { url: string; body: Record<string, unknown> }[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init?: RequestInit) => {
				calls.push({ url, body: JSON.parse(String(init?.body)) });
				return new Response(JSON.stringify(operation('continue')), { status: 200, headers: { 'Content-Type': 'application/json' } });
			}),
		);
		const view = await filesApi.transferStep('csrf', {
			kind: 'move',
			storageId: 'r2',
			targetStorageId: 'r2b',
			source: 'a.bin',
			target: 'b.bin',
			expectedVersion: 'v1',
			cursor: 'c',
		});
		expect(view.state).toBe('continue');
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe('/api/admin/files/move');
		expect(calls[0].body).toMatchObject({
			storageId: 'r2',
			targetStorageId: 'r2b',
			source: 'a.bin',
			target: 'b.bin',
			expectedVersion: 'v1',
			cursor: 'c',
		});
		expect(calls[0].body).not.toHaveProperty('kind');
	});

	it('surfaces a refused request as a FilesRequestError with the server code', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(JSON.stringify({ code: 'PATH_CONFLICT' }), { status: 409 })),
		);
		await expect(
			filesApi.transferStep('csrf', { kind: 'copy', storageId: 'r2', targetStorageId: 'r2', source: 'a', target: 'b' }),
		).rejects.toMatchObject({ status: 409, code: 'PATH_CONFLICT' });
	});
});
