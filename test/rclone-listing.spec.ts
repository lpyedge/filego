import { describe, expect, it } from 'vitest';
import { createRcDriver } from '../src/worker/rclone/driver';
import type { RcMethod, RcTransport } from '../src/worker/rclone/transport';

/**
 * The RC daemon's `operations/list` reports each item's Path relative to the fs
 * root (the `rclone lsjson` CLI strips the queried prefix itself), e.g. listing
 * "upload" yields `{ Path: 'upload/sftp-x.txt', Name: 'sftp-x.txt' }` — captured
 * from a real `rclone rcd` v1.72.1 against sftp and webdav remotes. The driver
 * used to require `Path === Name` for every non-recursive listing, so every
 * subdirectory listing failed with STORAGE_UNAVAILABLE even though the remote
 * was healthy.
 */
function fakeRc(lists: Record<string, Array<Record<string, unknown>>>): RcTransport {
	return {
		epoch: 'listing-test-epoch',
		async call(method: RcMethod, body: Record<string, unknown>): Promise<unknown> {
			if (method !== 'operations/list') throw new Error(`unexpected call ${method}`);
			const list = lists[body.remote as string];
			if (!list) {
				const error = new Error('directory not found') as Error & { code?: string; status?: number };
				error.code = 'STORAGE_UNAVAILABLE';
				error.status = 503;
				throw error;
			}
			return { list };
		},
		async read(): Promise<Response> {
			throw new Error('not used');
		},
	};
}

const REMOTE = `fg_${'0'.repeat(32)}`;

describe('RC driver directory listings', () => {
	it('lists a nested directory whose RC paths are root-relative', async () => {
		const rc = fakeRc({
			'': [{ Path: 'upload', Name: 'upload', IsDir: true, Size: -1 }],
			upload: [{ Path: 'upload/sftp-x.txt', Name: 'sftp-x.txt', IsDir: false, Size: 3, MimeType: 'text/plain' }],
		});
		const driver = createRcDriver(rc, REMOTE, '');
		const root = await driver.list('', undefined, 100);
		expect(root.entries.map((e) => e.path)).toEqual(['upload']);
		const nested = await driver.list('upload', undefined, 100);
		expect(nested.entries.length).toBe(1);
		expect(nested.entries[0].path).toBe('upload/sftp-x.txt');
		expect(nested.entries[0].name).toBe('sftp-x.txt');
		expect(nested.entries[0].kind).toBe('file');
		expect(nested.entries[0].size).toBe(3);
	});

	it('still accepts the bare Path === Name shape', async () => {
		const rc = fakeRc({
			'': [
				{ Path: 'a.txt', Name: 'a.txt', IsDir: false, Size: 1 },
				{ Path: 'z', Name: 'z', IsDir: true, Size: -1 },
			],
		});
		const driver = createRcDriver(rc, REMOTE, '');
		const page = await driver.list('', undefined, 100);
		expect(page.entries.map((e) => e.path)).toEqual(['a.txt', 'z']);
	});

	it('resolves recursive keys without doubling the queried prefix', async () => {
		const rc = fakeRc({
			'dir/sub': [
				{ Path: 'dir/sub/deep.txt', Name: 'deep.txt', IsDir: false, Size: 1 },
				{ Path: 'dir/sub/nested/file.txt', Name: 'file.txt', IsDir: false, Size: 2 },
			],
		});
		const driver = createRcDriver(rc, REMOTE, '');
		await expect(driver.listTreeKeys('dir/sub')).resolves.toEqual(['dir/sub/deep.txt', 'dir/sub/nested/file.txt']);
	});

	it('rejects listings that point outside the queried directory', async () => {
		const rc = fakeRc({
			upload: [{ Path: 'other/evil.txt', Name: 'evil.txt', IsDir: false, Size: 1 }],
		});
		const driver = createRcDriver(rc, REMOTE, '');
		await expect(driver.list('upload', undefined, 100)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
	});

	it('rejects duplicate child names', async () => {
		const row = { Path: 'upload/dup.txt', Name: 'dup.txt', IsDir: false, Size: 1 };
		const rc = fakeRc({ upload: [row, { ...row }] });
		const driver = createRcDriver(rc, REMOTE, '');
		await expect(driver.list('upload', undefined, 100)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
	});
});
