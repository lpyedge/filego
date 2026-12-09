import { describe, expect, it } from 'vitest';
import { defaultPasskeyLabel } from '../../src/web/shared/lib/passkey-label';

describe('defaultPasskeyLabel', () => {
	it('suggests a distinguishable Passkey-XXXX name', () => {
		const label = defaultPasskeyLabel((count) => new Uint32Array(count).fill(0));
		expect(label).toBe('Passkey-AAAA');
	});

	it('varies across calls with real randomness', () => {
		const labels = new Set(Array.from({ length: 20 }, () => defaultPasskeyLabel()));
		expect(labels.size).toBeGreaterThan(1);
		for (const label of labels) expect(label).toMatch(/^Passkey-[A-Z2-9]{4}$/);
	});
});
