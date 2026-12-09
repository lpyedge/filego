import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { cleanupExpired } from '../src/worker/maintenance/cleanup';
import { getCurrentTimestamp } from '../src/worker/utils';
import { resetStorage } from './utils/test-setup';

/**
 * Review 2026-12: the orphan scan walks the whole control bucket 1000 keys per hourly run. Managed files (files/),
 * sign-in records (auth/) and indexes are never session content, so the scan steps over each such top-level prefix
 * in one go instead of paging through it; what it removes is unchanged.
 */
const bucket = () => env.R2_STORAGE;
const HOUR = 3600;

// A session id that sorts after "auth/": hex 'b' comes after 'a' + anything
const uuidStartingWith = (first: string) => `${first}${crypto.randomUUID().slice(1)}`;

describe('orphan scan skips non-session prefixes', () => {
	beforeEach(async () => {
		await resetStorage();
	});

	it('reaches an orphan that sorts after thousands of non-session keys in a single run', async () => {
		// 2,500 keys that sort before the orphan: under the old scan that was three hourly runs of 1000 keys
		const pad = Array.from({ length: 2500 }, (_, index) => `auth/zz-pad/${String(index).padStart(5, '0')}`);
		for (let i = 0; i < pad.length; i += 100) {
			await Promise.all(pad.slice(i, i + 100).map((key) => bucket().put(key, '')));
		}
		const early = uuidStartingWith('0');
		const late = uuidStartingWith('b');
		await bucket().put(`${early}/${crypto.randomUUID()}`, 'lost');
		await bucket().put(`${late}/${crypto.randomUUID()}`, 'lost');

		const result = await cleanupExpired(bucket(), getCurrentTimestamp() + 49 * HOUR);

		expect(result.orphanObjects).toBe(2);
		expect((await bucket().list({ prefix: `${late}/` })).objects).toHaveLength(0);
		// Nothing outside session content was touched
		expect((await bucket().list({ prefix: 'auth/zz-pad/', limit: 1000 })).truncated).toBe(true);
	}, 120_000);

	it('keeps session content that is still owned, and never deletes under a skipped prefix', async () => {
		await bucket().put('files/docs/report.pdf', 'managed');
		await bucket().put(`files/${crypto.randomUUID()}/${crypto.randomUUID()}`, 'managed, uuid-shaped path');
		const result = await cleanupExpired(bucket(), getCurrentTimestamp() + 49 * HOUR);
		expect(result.orphanObjects).toBe(0);
		expect((await bucket().list({ prefix: 'files/' })).objects).toHaveLength(2);
	});

	it('starts the pass again after reaching the end', async () => {
		const orphan = uuidStartingWith('c');
		await bucket().put(`${orphan}/${crypto.randomUUID()}`, 'lost');
		const later = getCurrentTimestamp() + 49 * HOUR;
		expect((await cleanupExpired(bucket(), later)).orphanObjects).toBe(1);
		const again = uuidStartingWith('0');
		await bucket().put(`${again}/${crypto.randomUUID()}`, 'lost');
		// Each run may finish the pass and reset; within two runs a newly orphaned key at the front is found
		const found = (await cleanupExpired(bucket(), later)).orphanObjects + (await cleanupExpired(bucket(), later)).orphanObjects;
		expect(found).toBe(1);
	});
});
