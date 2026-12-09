import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localMountPolicy } from './local-mount-policy';

let base: string;
let system: string;
let shared: string;
beforeEach(async () => {
	base = await fsp.mkdtemp(path.join(os.tmpdir(), 'filego-mount-'));
	system = path.join(base, 'system');
	shared = path.join(base, 'mnt');
	await fsp.mkdir(path.join(system, 'state'), { recursive: true });
	await fsp.mkdir(path.join(shared, 'photos'), { recursive: true });
});
afterEach(() => fsp.rm(base, { recursive: true, force: true }));

describe('local mount policy', () => {
	it('accepts a directory under an allowed root', () => {
		const policy = localMountPolicy([shared], [system]);
		expect(policy.rejection(path.join(shared, 'photos'))).toBeNull();
	});

	it('refuses the system directory, anything below it and anything containing it, with the reason', () => {
		// The allowed root is the parent of both, so only the system protection can be what refuses these
		const policy = localMountPolicy([base], [system]);
		for (const target of [system, path.join(system, 'state'), base]) {
			expect(policy.rejection(target), target).toMatch(/system data/);
			expect(policy.canonicalRoot(target)).toBeNull();
		}
		expect(policy.rejection(path.join(base, 'mnt'))).toBeNull();
	});

	it('refuses to create a directory inside the system directory', async () => {
		const policy = localMountPolicy([base], [system]);
		await expect(policy.mkdir(system, 'x')).rejects.toThrow(/system data/);
	});

	it('says why a directory outside the allowed roots or a relative path is refused', async () => {
		const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'filego-outside-'));
		try {
			const policy = localMountPolicy([shared], [system]);
			expect(policy.rejection(outside)).toMatch(/allowed mount root/);
			expect(policy.rejection('photos')).toMatch(/absolute/);
		} finally {
			await fsp.rm(outside, { recursive: true, force: true });
		}
	});
});
