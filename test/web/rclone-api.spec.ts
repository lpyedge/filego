import { describe, it, expect, vi, afterEach } from 'vitest';
import { rcApi } from '../../src/web/shared/lib/files-api';
import { downloadTextFile } from '../../src/web/shared/lib/download';

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

// Frontend must send POST + CSRF for rclone export/import (GET without CSRF
// was the "click does nothing / NOT_FOUND" bug), and the download helper must
// append the anchor so Firefox keeps the file.
describe('rclone frontend wiring (no manual clicks)', () => {
	it('export sends POST with CSRF and storageId', async () => {
		const seen: { url: string; init?: RequestInit }[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init?: RequestInit) => {
				seen.push({ url, init });
				return new Response(JSON.stringify({ filename: 'My_Drive.conf', content: '[My_Drive]\ntype = drive\n', remotes: ['x'] }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				});
			}),
		);
		const out = await rcApi.export('csrf-123', 'rc-abc');
		expect(out.filename).toBe('My_Drive.conf');
		expect(seen).toHaveLength(1);
		expect(seen[0].url).toBe('/api/admin/rclone/config/export');
		expect(seen[0].init?.method).toBe('POST');
		expect((seen[0].init?.headers as Record<string, string>)['X-FileGo-CSRF']).toBe('csrf-123');
		expect(JSON.parse(seen[0].init?.body as string)).toEqual({ storageId: 'rc-abc' });
	});

	it('import sends POST with CSRF and pasted content', async () => {
		const seen: { url: string; init?: RequestInit }[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init?: RequestInit) => {
				seen.push({ url, init });
				return new Response(JSON.stringify({ storageIds: ['rc-new'] }), {
					status: 201,
					headers: { 'Content-Type': 'application/json' },
				});
			}),
		);
		await rcApi.import('csrf-456', { content: '[a]\ntype = s3\n', displayName: 'A' });
		expect(seen[0].url).toBe('/api/admin/rclone/config/import');
		expect(seen[0].init?.method).toBe('POST');
		expect((seen[0].init?.headers as Record<string, string>)['X-FileGo-CSRF']).toBe('csrf-456');
	});

	it('download appends anchor, clicks, removes and revokes', async () => {
		vi.useFakeTimers();
		const click = vi.fn();
		const remove = vi.fn();
		const appendChild = vi.fn();
		const createObjectURL = vi.fn(() => 'blob:fake');
		const revokeObjectURL = vi.fn();
		vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
		const anchor = { href: '', download: '', click, remove } as unknown as HTMLAnchorElement;
		vi.stubGlobal('document', { createElement: vi.fn(() => anchor), body: { appendChild } });

		downloadTextFile('My_Drive.conf', '[My_Drive]\ntype = drive\n');

		expect(createObjectURL).toHaveBeenCalledOnce();
		expect(anchor.download).toBe('My_Drive.conf');
		expect(appendChild).toHaveBeenCalledWith(anchor);
		expect(click).toHaveBeenCalledOnce();
		expect(remove).toHaveBeenCalledOnce();
		// Revoke happens after a tick so the click is never racing it.
		expect(revokeObjectURL).not.toHaveBeenCalled();
		await vi.runAllTimersAsync();
		expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake');
		vi.useRealTimers();
	});
});
