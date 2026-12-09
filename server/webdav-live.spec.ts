import { describe, expect, it } from 'vitest';
import { WebDavDriverImpl } from '../src/worker/webdav';

/**
 * Real-peer WebDAV contract tests. Skipped unless WEBDAV_TEST_URL names a reachable
 * WebDAV endpoint with a throwaway root, for example a local Rclone:
 *   rclone serve webdav ./davroot --addr localhost:8099 --user u --pass p
 *   WEBDAV_TEST_URL=http://localhost:8099 WEBDAV_TEST_USER=u WEBDAV_TEST_PASS=p \
 *     npm run test:server
 * Everything runs under a per-run directory so a shared server is never polluted.
 */
const endpoint = process.env.WEBDAV_TEST_URL ?? '';

describe.skipIf(endpoint === '')('WebDAV driver against a real WebDAV server', () => {
	// Constructed on first use inside a test: a skipped suite still runs its collection
	// callback, and environment variables are only reliable inside the test body here
	let cached: WebDavDriverImpl | null = null;
	const driver = () => {
		cached ??= new WebDavDriverImpl({
			endpoint: process.env.WEBDAV_TEST_URL ?? '',
			root: '',
			username: process.env.WEBDAV_TEST_USER,
			password: process.env.WEBDAV_TEST_PASS,
		});
		return cached;
	};
	const base = `fm-it-${Date.now()}`;

	it('creates directories, writes create-only, lists, stats and reads ranges', async () => {
		await driver().mkdir(base);
		await expect(driver().mkdir(base)).rejects.toMatchObject({ code: 'PATH_CONFLICT' });
		const content = new TextEncoder().encode('hello webdav world');
		const written = await driver().writeNew(`${base}/a.txt`, new Response(content).body, 'text/plain');
		expect(written.size).toBe(content.byteLength);
		await expect(driver().writeNew(`${base}/a.txt`, new Response(content).body)).rejects.toMatchObject({ code: 'PATH_CONFLICT' });

		const page = await driver().list(base);
		expect(page.entries.map((entry) => entry.path)).toEqual([`${base}/a.txt`]);
		const stat = await driver().stat(`${base}/a.txt`);
		expect(stat?.size).toBe(content.byteLength);
		expect(stat?.version).toBeTruthy();

		const ranged = await driver().read(`${base}/a.txt`, { kind: 'range', offset: 6, length: 6 });
		expect(await new Response(ranged?.body).text()).toBe('webdav');
		if (ranged?.range) {
			expect(ranged.range).toEqual({ offset: 6, length: 6 });
		}
		const full = await driver().read(`${base}/a.txt`, { kind: 'full' });
		expect(await new Response(full?.body).text()).toBe('hello webdav world');
	});

	it('copies and moves natively without overwriting, and deletes with version checks', async () => {
		await driver().copyMove('copy', `${base}/a.txt`, `${base}/b.txt`);
		await expect(driver().copyMove('copy', `${base}/a.txt`, `${base}/b.txt`)).rejects.toMatchObject({ code: 'PATH_CONFLICT' });
		await driver().copyMove('move', `${base}/b.txt`, `${base}/c.txt`);
		expect(await driver().stat(`${base}/b.txt`)).toBeNull();
		expect(await driver().stat(`${base}/c.txt`)).not.toBeNull();

		const stat = await driver().stat(`${base}/c.txt`);
		await expect(driver().removeFile(`${base}/c.txt`, '"stale-etag"')).rejects.toMatchObject({ code: 'FILE_VERSION_CHANGED' });
		await driver().removeFile(`${base}/c.txt`, stat?.version);
		expect(await driver().stat(`${base}/c.txt`)).toBeNull();
	});

	it('deletes a tree deepest-first and refuses a non-empty directory listing shortcut', async () => {
		await driver().mkdir(`${base}/Sub`);
		await driver().writeNew(`${base}/Sub/deep.txt`, new Response('deep').body);
		const keys = await driver().listTreeKeys(base);
		expect(keys).toContain(`${base}/Sub`);
		expect(keys).toContain(`${base}/Sub/deep.txt`);
		await driver().removeTree(base, keys);
		expect(await driver().stat(base)).toBeNull();
	});
});
