import { describe, it, expect } from 'vitest';
import { bytesToHex, sha256Hex } from '../src/worker/utils';

// The shared hashing helpers: every caller (session ids, lock scopes, storage fingerprints,
// content fingerprints) depends on exact, lower-case, padded hex.
describe('sha256Hex / bytesToHex', () => {
	it('encodes empty input to the published SHA-256 of nothing', async () => {
		expect(await sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
	});

	it('encodes a known string to its published digest', async () => {
		expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
	});

	it('emits lower-case, two-digit hex per byte', () => {
		expect(bytesToHex(new Uint8Array([0, 1, 10, 15, 16, 255]))).toBe('00010a0f10ff');
	});

	it('emits an empty string for no bytes', () => {
		expect(bytesToHex(new Uint8Array(0))).toBe('');
	});
});
