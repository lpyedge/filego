// The optional extension must refuse install, update and enable unless it is permitted (config.json rclone: true).
/* global process, URL */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Transpile production TS to CJS: the strip-only loader
// cannot parse parameter properties used by src/worker/errors.ts.
const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = fileURLToPath(new URL('../../', import.meta.url));
const compiled = await mkdtemp(path.join(tmpdir(), 'filego-rc-gate-compiled-'));
async function compile(relative) {
	const file = path.join(compiled, relative.replace(/\.ts$/, '.js'));
	await mkdir(path.dirname(file), { recursive: true });
	await writeFile(
		file,
		ts.transpileModule(await readFile(path.join(root, relative), 'utf8'), {
			compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
		}).outputText,
	);
}
async function compileTree(relative) {
	for (const item of await readdir(path.join(root, relative), { withFileTypes: true })) {
		if (item.isDirectory()) await compileTree(`${relative}/${item.name}`);
		else if (item.name.endsWith('.ts') && !item.name.endsWith('.d.ts')) await compile(`${relative}/${item.name}`);
	}
}
await compileTree('src/worker');
for (const name of ['rclone', 'rclone-runtime']) await compile(`server/${name}.ts`);
const { createNodeRcloneRuntime, RC_CANDIDATE_VERSION } = require(path.join(compiled, 'server/rclone-runtime.js'));
process.on('exit', () => void rm(compiled, { recursive: true, force: true }));

function gatedRoot() {
	return path.join(compiled, `root-${Math.random().toString(36).slice(2)}`);
}

async function codeOf(task) {
	try {
		await task;
		return undefined;
	} catch (error) {
		return error.code;
	}
}

test('rclone install/update/enable refuse without deployment opt-in', async () => {
	const backend = createNodeRcloneRuntime(gatedRoot());
	const status = await backend.status();
	assert.equal(status.permitted, false);
	assert.equal(status.enabled, false);
	assert.equal(await codeOf(backend.install(RC_CANDIDATE_VERSION)), 'STORAGE_UNAVAILABLE');
	assert.equal(await codeOf(backend.update()), 'STORAGE_UNAVAILABLE');
	assert.equal(await codeOf(backend.enable()), 'STORAGE_UNAVAILABLE');
});
