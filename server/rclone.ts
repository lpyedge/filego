/**
 * Node-only rclone binary manager (rclone is never bundled: the image stays small and the
 * operator picks when to fetch it). Downloads the official release, verifies the SHA-256
 * against the published SHA256SUMS, extracts the single binary with a minimal stored/deflate
 * zip reader (no new dependencies), and records the installed version. Used through the
 * worker's registered backend seam; workerd has no child processes, so it stays unavailable
 * there. All network reads are bounded in time and bytes.
 */
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { isNewerVersion, parseRcloneVersion, rcloneTriple } from '../src/worker/rclone/versions';

const execFileAsync = promisify(execFile);

const DIST_BASE = 'https://downloads.rclone.org';
const MAX_VERSION_BYTES = 64;
const MAX_SUMS_BYTES = 64 * 1024;
const MAX_ZIP_BYTES = 128 * 1024 * 1024;
const MAX_ENTRY_BYTES = 300 * 1024 * 1024;
const MAX_ENTRIES = 200;

async function boundedText(url: string, maxBytes: number, timeoutMs: number): Promise<string> {
	const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
	if (!response.ok) throw new Error(`download failed with ${response.status}`);
	const reader = response.body?.getReader();
	if (!reader) throw new Error('download has no body');
	const chunks: Uint8Array[] = [];
	let received = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		received += value.byteLength;
		if (received > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw new Error('download is larger than expected');
		}
		chunks.push(value);
	}
	const merged = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(merged);
}

async function boundedBytes(url: string, maxBytes: number, timeoutMs: number): Promise<Uint8Array> {
	const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
	if (!response.ok) throw new Error(`download failed with ${response.status}`);
	const reader = response.body?.getReader();
	if (!reader) throw new Error('download has no body');
	const chunks: Uint8Array[] = [];
	let received = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		received += value.byteLength;
		if (received > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw new Error('download is larger than expected');
		}
		chunks.push(value);
	}
	const merged = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return merged;
}

function readU16(view: DataView, offset: number): number {
	return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
	return view.getUint32(offset, true);
}

/**
 * Extracts one file from a zip that uses stored or deflate entries (what the rclone release
 * zips use). Walks local headers only and inflates just the wanted entry, with entry-count
 * and size caps against zip bombs. Returns null when the entry is absent.
 */
export function extractZipEntry(zip: Uint8Array, wanted: string): Uint8Array | null {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	let offset = 0;
	let seen = 0;
	for (;;) {
		if (offset + 30 > zip.length) break;
		if (readU32(view, offset) !== 0x04034b50) break;
		if (++seen > MAX_ENTRIES) throw new Error('zip has too many entries');
		const method = readU16(view, offset + 8);
		const compressedSize = readU32(view, offset + 18);
		const nameLength = readU16(view, offset + 26);
		const extraLength = readU16(view, offset + 28);
		const nameStart = offset + 30;
		const dataStart = nameStart + nameLength + extraLength;
		if (dataStart + compressedSize > zip.length) throw new Error('zip entry runs past the end');
		const name = new TextDecoder().decode(zip.subarray(nameStart, nameStart + nameLength));
		if (name === wanted || name.endsWith(`/${wanted}`)) {
			if (compressedSize > MAX_ENTRY_BYTES) throw new Error('zip entry is too large');
			const data = zip.subarray(dataStart, dataStart + compressedSize);
			if (method === 0) return new Uint8Array(data);
			if (method === 8) {
				const inflated = inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
				return new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
			}
			throw new Error('unsupported zip compression');
		}
		offset = dataStart + compressedSize;
	}
	return null;
}

export interface NodeRclonePaths {
	rootDir: string;
	binaryPath: string;
	versionPath: string;
}

export function rclonePaths(rootDir: string, binary: string): NodeRclonePaths {
	return { rootDir, binaryPath: path.join(rootDir, binary), versionPath: path.join(rootDir, 'version.txt') };
}

async function installedVersion(paths: NodeRclonePaths): Promise<string | null> {
	try {
		const text = await fsp.readFile(paths.versionPath, 'utf8');
		return text.trim() || null;
	} catch {
		return null;
	}
}

async function binaryVersion(binaryPath: string): Promise<string | null> {
	try {
		const { stdout } = await execFileAsync(binaryPath, ['version'], { timeout: 10_000 });
		return parseRcloneVersion(stdout);
	} catch {
		return null;
	}
}

/** Creates the Node rclone backend rooted at rootDir (for example <data>/rclone). */
export function createNodeRcloneBackend(
	rootDir: string,
	platform: string = process.platform,
	arch: string = process.arch,
	distBase: string = DIST_BASE,
) {
	const triple = rcloneTriple(platform, arch);
	const paths = triple ? rclonePaths(rootDir, triple.binary) : null;

	async function latestVersion(): Promise<string> {
		// version.txt holds one line like "rclone v1.76.0": take the version token, not the first word
		const text = await boundedText(`${distBase}/version.txt`, MAX_VERSION_BYTES, 15_000);
		const match = /\bv\d+\.\d+(?:\.\d+)?\b/.exec(text);
		if (!match) throw new Error('unexpected version file');
		return match[0];
	}

	async function install(version: string): Promise<{ version: string; updated: boolean }> {
		if (!triple || !paths) throw new Error('this platform is not supported');
		const asset = `rclone-${version}-${triple.asset}.zip`;
		const [zip, sums] = await Promise.all([
			boundedBytes(`${distBase}/${version}/${asset}`, MAX_ZIP_BYTES, 300_000),
			boundedText(`${distBase}/${version}/SHA256SUMS`, MAX_SUMS_BYTES, 30_000),
		]);
		const digest = createHash('sha256').update(zip).digest('hex');
		const wanted = sums
			.split('\n')
			.map((line) => line.trim().split(/\s+/))
			.find((parts) => parts[1] === asset);
		if (!wanted || wanted[0].toLowerCase() !== digest) throw new Error('checksum mismatch');
		const binary = extractZipEntry(zip, triple.binary);
		if (!binary) throw new Error('binary not found in the release zip');
		await fsp.mkdir(paths.rootDir, { recursive: true, mode: 0o700 });
		const staging = path.join(paths.rootDir, `.rclone-${crypto.randomUUID()}-${triple.binary}`);
		await fsp.writeFile(staging, binary, { mode: 0o755 });
		try {
			if ((await binaryVersion(staging)) !== version) throw new Error('staged version mismatch');
			await fsp.rename(staging, paths.binaryPath);
		} catch {
			await fsp.rm(staging, { force: true });
			throw new Error('could not install the binary');
		}
		const reported = await binaryVersion(paths.binaryPath);
		if (!reported) throw new Error('the installed binary does not run');
		await fsp.writeFile(paths.versionPath, `${reported}\n`, { mode: 0o600 });
		return { version: reported, updated: true };
	}

	return {
		supported: triple !== null,
		async status(): Promise<{ installed: boolean; version: string | null }> {
			if (!paths) return { installed: false, version: null };
			const recorded = await installedVersion(paths);
			if (!recorded) return { installed: false, version: null };
			const live = await binaryVersion(paths.binaryPath);
			if (!live) return { installed: false, version: null };
			if (live !== recorded) await fsp.writeFile(paths.versionPath, `${live}\n`, { mode: 0o600 });
			return { installed: true, version: live };
		},
		latestVersion,
		install,
		async update(): Promise<{ version: string | null; updated: boolean }> {
			if (!paths) throw new Error('this platform is not supported');
			const [current, latest] = await Promise.all([
				installedVersion(paths).then(async (recorded) => recorded ?? (await binaryVersion(paths.binaryPath))),
				latestVersion(),
			]);
			if (!isNewerVersion(current, latest)) return { version: current, updated: false };
			return install(latest);
		},
	};
}
