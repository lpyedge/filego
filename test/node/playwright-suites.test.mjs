import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import process from 'node:process';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const cli = require.resolve('@playwright/test/cli');

test('local and live Playwright suites are collected separately', async () => {
	const local = await run(process.execPath, [cli, 'test', '--list'], { maxBuffer: 2 * 1024 * 1024 });
	assert.match(local.stdout, /provider-form\.spec\.ts/);
	assert.equal(/live[/\\][^ ]+\.spec\.ts/.test(local.stdout), false, 'Exclude live/** from playwright.config.ts');

	const live = await run(process.execPath, [cli, 'test', '--list', '-c', 'playwright.live.config.ts'], {
		maxBuffer: 2 * 1024 * 1024,
	});
	assert.match(live.stdout, /live-00-setup\.spec\.ts/);
	assert.equal(/provider-form\.spec\.ts/.test(live.stdout), false, 'Keep the live config restricted to test/e2e/live');
});
