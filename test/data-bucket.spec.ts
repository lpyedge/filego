import { describe, expect, it } from 'vitest';
import { dataBucket } from '../src/worker/storage/buckets';
import type { Env } from '../src/worker/types';

/**
 * Bucket split: user bytes (files/ trees, share and staging content) live in R2_FILES
 * when it is configured, and every control-plane key stays in R2_STORAGE. Without
 * R2_FILES the single-bucket layout behaves exactly as before.
 */
describe('dataBucket', () => {
	it('falls back to the control bucket on single-bucket deployments', () => {
		const control = {} as unknown as R2Bucket;
		expect(dataBucket({ R2_STORAGE: control } as unknown as Env)).toBe(control);
	});

	it('prefers the files bucket when one is configured', () => {
		const control = { name: 'control' } as unknown as R2Bucket;
		const files = { name: 'files' } as unknown as R2Bucket;
		expect(dataBucket({ R2_STORAGE: control, R2_FILES: files } as unknown as Env)).toBe(files);
	});
});
