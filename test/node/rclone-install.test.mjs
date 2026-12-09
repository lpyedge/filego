// The real Node rclone installer against a local stub distribution server: version file,
// checksum file and a hand-built zip (one stored entry, no compression tricks), installed
// into a temp dir and executed for the version check. No network beyond localhost.
/* global Buffer */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createNodeRcloneBackend } from '../../server/rclone.ts';

const VERSION = 'v9.9.9';
const ASSET = `rclone-${VERSION}-linux-amd64.zip`;
const BINARY_NAME = `rclone-${VERSION}-linux-amd64/rclone`;
const FAKE_BINARY = '#!/bin/sh\necho "rclone v9.9.9"\n';

// Minimal zip: one stored local-header entry (the installer's reader walks local headers).
function buildZip(name, data) {
	const nameBytes = Buffer.from(name, 'utf8');
	const header = Buffer.alloc(30);
	header.writeUInt32LE(0x04034b50, 0);
	header.writeUInt16LE(20, 4);
	header.writeUInt16LE(0, 8);
	header.writeUInt32LE(0, 10);
	header.writeUInt32LE(0, 14);
	header.writeUInt32LE(data.length, 18);
	header.writeUInt32LE(data.length, 22);
	header.writeUInt16LE(nameBytes.length, 26);
	header.writeUInt16LE(0, 28);
	return Buffer.concat([header, nameBytes, data]);
}

function stubServer() {
	const zip = buildZip(BINARY_NAME, Buffer.from(FAKE_BINARY, 'utf8'));
	const sums = `${createHash('sha256').update(zip).digest('hex')}  ${ASSET}\n`;
	return new Promise((resolve) => {
		const server = createServer((req, res) => {
			if (req.url === '/version.txt') return void res.end(`rclone ${VERSION}\n`);
			if (req.url === `/${VERSION}/SHA256SUMS`) return void res.end(sums);
			if (req.url === `/${VERSION}/${ASSET}`) {
				res.setHeader('Content-Type', 'application/zip');
				return void res.end(zip);
			}
			res.statusCode = 404;
			res.end('no');
		});
		server.listen(0, '127.0.0.1', () => resolve(server));
	});
}

test('installs a verified release and reports no update when current', async () => {
	const server = await stubServer();
	const base = `http://127.0.0.1:${server.address().port}`;
	const dir = mkdtempSync(join(tmpdir(), 'filego-rclone-'));
	try {
		const backend = createNodeRcloneBackend(dir, 'linux', 'x64', base);
		assert.equal(backend.supported, true);
		assert.deepEqual(await backend.status(), { installed: false, version: null });
		const installed = await backend.install(VERSION);
		assert.deepEqual(installed, { version: VERSION, updated: true });
		assert.ok(existsSync(join(dir, 'rclone')));
		assert.equal(readFileSync(join(dir, 'version.txt'), 'utf8').trim(), VERSION);
		assert.deepEqual(await backend.status(), { installed: true, version: VERSION });
		assert.deepEqual(await backend.update(), { version: VERSION, updated: false });
	} finally {
		server.close();
	}
});

test('refuses a checksum mismatch', async () => {
	const bad = createServer((req, res) => {
		if (req.url === '/version.txt') return void res.end(`rclone ${VERSION}\n`);
		if (req.url === `/${VERSION}/SHA256SUMS`) return void res.end(`${'0'.repeat(64)}  ${ASSET}\n`);
		if (req.url === `/${VERSION}/${ASSET}`) return void res.end(Buffer.from('bogus'));
		res.statusCode = 404;
		res.end('no');
	});
	await new Promise((resolve) => bad.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${bad.address().port}`;
	const dir = mkdtempSync(join(tmpdir(), 'filego-rclone-'));
	try {
		const backend = createNodeRcloneBackend(dir, 'linux', 'x64', base);
		await assert.rejects(backend.install(VERSION), /checksum mismatch/);
		assert.ok(!existsSync(join(dir, 'rclone')));
	} finally {
		bad.close();
	}
});
