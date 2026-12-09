import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalObjectBucket } from './localstore';

// The cleanup's orphan scan lists the control bucket with `startAfter` to step over whole top-level prefixes
// (review 2026-12). On Node the control bucket is this store, so it must honour the option like R2 does.
describe('LocalObjectBucket list startAfter', () => {
	let dir: string;
	let bucket: LocalObjectBucket;

	beforeEach(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pc-localstore-sa-'));
		bucket = new LocalObjectBucket(dir);
		for (const key of ['a/1', 'auth/x', 'auth/y', 'b/1', 'files/deep/f']) await bucket.put(key, 'v');
	});
	afterEach(async () => {
		await fsp.rm(dir, { recursive: true, force: true });
	});

	it('returns only keys strictly after the given key', async () => {
		const page = await bucket.list({ startAfter: 'auth/x' });
		expect(page.objects.map((object) => object.key)).toEqual(['auth/y', 'b/1', 'files/deep/f']);
	});

	it('steps over a whole prefix with "<prefix>0"', async () => {
		const page = await bucket.list({ startAfter: 'auth0' });
		expect(page.objects.map((object) => object.key)).toEqual(['b/1', 'files/deep/f']);
	});

	it('pages on from there with the cursor', async () => {
		const first = await bucket.list({ startAfter: 'a/1', limit: 1 });
		expect(first.objects.map((object) => object.key)).toEqual(['auth/x']);
		const next = await bucket.list({ cursor: first.cursor, limit: 10 });
		expect(next.objects.map((object) => object.key)).toEqual(['auth/y', 'b/1', 'files/deep/f']);
	});
});
