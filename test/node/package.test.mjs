import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));

test('source package is repeatable and its Worker dependencies bundle after extraction', async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), 'filego-package-test-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	for (const entry of ['package.json', 'package-lock.json', 'wrangler.jsonc', 'LICENSE', 'vite.config.ts', 'src', 'public', 'scripts']) {
		await cp(path.join(root, entry), path.join(dir, entry), { recursive: true });
	}
	await symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
	const version = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')).version;
	const archive = path.join(dir, 'dist', 'releases', `filego-${version}.zip`);
	const hash = async () =>
		createHash('sha256')
			.update(await readFile(archive))
			.digest('hex');
	await run('npm', ['run', 'package'], { cwd: dir, maxBuffer: 4 * 1024 * 1024 });
	const first = await hash();
	await run('npm', ['run', 'package'], { cwd: dir, maxBuffer: 4 * 1024 * 1024 });
	assert.equal(await hash(), first, 'repeated packaging should produce identical bytes');
	const unpacked = path.join(dir, 'unpacked');
	await run('unzip', ['-q', archive, '-d', unpacked]);
	await symlink(path.join(root, 'node_modules'), path.join(unpacked, 'node_modules'), 'dir');
	await run(path.join(root, 'node_modules', '.bin', 'esbuild'), [
		path.join(unpacked, 'src', 'worker', 'index.ts'),
		'--bundle',
		'--platform=browser',
		`--outfile=${path.join(dir, 'worker.js')}`,
	]);
});
