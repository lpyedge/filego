/**
 * Pure rclone release helpers shared by the Node installer and the Worker API surface:
 * platform triples, version parsing and comparison. No runtime imports, so both sides
 * stay honest about the same release lines.
 */

export interface RclonePlatform {
	os: string;
	arch: string;
	asset: string;
	binary: string;
}

/** Maps Node's platform/arch to an rclone release triple; null when unsupported. */
export function rcloneTriple(platform: string, arch: string): RclonePlatform | null {
	let os: string | null = null;
	if (platform === 'linux') os = 'linux';
	else if (platform === 'darwin') os = 'osx';
	else if (platform === 'win32') os = 'windows';
	let cpu: string | null = null;
	if (arch === 'x64') cpu = 'amd64';
	else if (arch === 'arm64') cpu = 'arm64';
	else if (arch === 'ia32') cpu = '386';
	else if (arch === 'arm') cpu = 'arm';
	if (!os || !cpu) return null;
	return { os, arch: cpu, asset: `${os}-${cpu}`, binary: platform === 'win32' ? 'rclone.exe' : 'rclone' };
}

/** True when `next` is a newer rclone version than `current` (both like v1.99.0). */
export function isNewerVersion(current: string | null, next: string): boolean {
	const parse = (value: string): number[] | null => {
		const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(value.trim());
		if (!match) return null;
		return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
	};
	const a = current ? parse(current) : null;
	const b = parse(next);
	if (!b) return false;
	if (!a) return true;
	for (let index = 0; index < 3; index++) {
		if (b[index] !== a[index]) return b[index] > a[index];
	}
	return false;
}

/** First line of `rclone version` output, e.g. "rclone v1.99.0". */
export function parseRcloneVersion(output: string): string | null {
	const match = /^rclone\s+(v\d+\.\d+(?:\.\d+)?)/m.exec(output);
	return match ? match[1] : null;
}
