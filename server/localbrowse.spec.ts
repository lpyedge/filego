import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { browseServerDir, mkdirServerDir } from './localbrowse';

/**
 * The local-provider path picker backend: read-only directory listing with a hard jail
 * around the control-plane state directory, filesystem roots when no path is given,
 * and a bounded entry count.
 */
describe('browseServerDir', () => {
	let dir: string;
	let stateDir: string;

	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pc-browse-'));
		stateDir = path.join(dir, 'state');
		await fsp.mkdir(path.join(dir, 'alpha', 'nested'), { recursive: true });
		await fsp.mkdir(path.join(dir, 'beta'), { recursive: true });
		await fsp.mkdir(stateDir, { recursive: true });
		await fsp.writeFile(path.join(dir, 'top.txt'), 'x');
	});
	afterEach(async () => {
		await fsp.rm(dir, { recursive: true, force: true });
	});

	it('lists only subdirectories of a server path, files excluded', async () => {
		const listing = await browseServerDir(dir, stateDir);
		expect(listing.path).toBe(dir);
		expect(listing.parent).toBe(path.dirname(dir));
		expect(listing.entries.map((entry) => entry.name).sort()).toEqual(['alpha', 'beta', 'state']);
		expect(listing.entries.every((entry) => entry.path.startsWith(`${dir}${path.sep}`))).toBe(true);
		expect(listing.truncated).toBe(false);
	});

	it('refuses the state directory and everything under it', async () => {
		await expect(browseServerDir(stateDir, stateDir)).rejects.toMatchObject({ status: 403 });
		await fsp.mkdir(path.join(stateDir, 'sessions'), { recursive: true });
		await expect(browseServerDir(path.join(stateDir, 'sessions'), stateDir)).rejects.toMatchObject({ status: 403 });
	});

	it('refuses relative paths, files and missing directories', async () => {
		await expect(browseServerDir('relative/path', stateDir)).rejects.toMatchObject({ status: 400 });
		await expect(browseServerDir(path.join(dir, 'top.txt'), stateDir)).rejects.toMatchObject({ status: 400 });
		await expect(browseServerDir(path.join(dir, 'missing'), stateDir)).rejects.toMatchObject({ status: 404 });
	});

	it('lists filesystem roots when no path is given', async () => {
		const listing = await browseServerDir(undefined, stateDir);
		expect(listing.parent).toBeNull();
		expect(listing.entries.length).toBeGreaterThan(0);
	});

	it('creates one subdirectory inside a listed parent', async () => {
		const created = await mkdirServerDir(stateDir, dir, 'clean');
		expect(created.path).toBe(path.join(dir, 'clean'));
		expect((await fsp.stat(path.join(dir, 'clean'))).isDirectory()).toBe(true);
		await expect(mkdirServerDir(stateDir, dir, 'clean')).rejects.toMatchObject({ status: 409 });
	});

	it('refuses jail breaks, bad names and missing parents when creating', async () => {
		await expect(mkdirServerDir(stateDir, stateDir, 'x')).rejects.toMatchObject({ status: 403 });
		await expect(mkdirServerDir(stateDir, path.join(stateDir, 'sessions'), 'x')).rejects.toMatchObject({ status: 403 });
		await expect(mkdirServerDir(stateDir, dir, '../escape')).rejects.toMatchObject({ status: 400 });
		await expect(mkdirServerDir(stateDir, path.join(dir, 'missing'), 'x')).rejects.toMatchObject({ status: 404 });
		await expect(mkdirServerDir(stateDir, 'relative/path', 'x')).rejects.toMatchObject({ status: 400 });
	});
});
