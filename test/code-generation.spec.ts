import { describe, it, expect } from 'vitest';
import { generateRetrievalCode, isValidRetrievalCode } from '../src/worker/utils';

describe('Code Generation', () => {
	it('should not generate codes containing letter "O"', () => {
		// Generate many codes to ensure "O" is never used
		const codes: string[] = [];
		for (let i = 0; i < 1000; i++) {
			codes.push(generateRetrievalCode());
		}

		// Check that no code contains the letter "O"
		const codesWithO = codes.filter((code) => code.includes('O'));
		expect(codesWithO).toHaveLength(0);
	});

	it('should still generate codes containing number "0"', () => {
		// Generate many codes to increase probability of getting "0"
		const codes: string[] = [];
		for (let i = 0; i < 1000; i++) {
			codes.push(generateRetrievalCode());
		}

		// Check that at least some codes contain the number "0"
		// With 1000 attempts and 6 characters each, we should get some "0"s
		const codesWith0 = codes.filter((code) => code.includes('0'));
		expect(codesWith0.length).toBeGreaterThan(0);
	});

	it('should generate codes with exactly 8 characters', () => {
		for (let i = 0; i < 100; i++) {
			const code = generateRetrievalCode();
			expect(code).toHaveLength(8);
		}
	});

	it('should never use "I" or "O", which read as 1 and 0', () => {
		const joined = Array.from({ length: 1000 }, () => generateRetrievalCode()).join('');
		expect(joined).not.toMatch(/[IO]/);
	});

	it('uses every allowed character with roughly equal frequency', () => {
		const counts = new Map<string, number>();
		for (let i = 0; i < 4000; i++) {
			for (const char of generateRetrievalCode()) counts.set(char, (counts.get(char) ?? 0) + 1);
		}
		expect(counts.size).toBe(34);
		const expected = (4000 * 8) / 34;
		for (const count of counts.values()) {
			expect(count).toBeGreaterThan(expected * 0.75);
			expect(count).toBeLessThan(expected * 1.25);
		}
	});

	it('should generate codes using only allowed characters', () => {
		const allowedChars = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789'; // Note: no "I" and no "O"

		for (let i = 0; i < 100; i++) {
			const code = generateRetrievalCode();
			for (const char of code) {
				expect(allowedChars).toContain(char);
			}
		}
	});
});

describe('Code Validation', () => {
	it('should validate 8-character codes from the alphabet as valid', () => {
		expect(isValidRetrievalCode('ABC123XY')).toBe(true);
		expect(isValidRetrievalCode('XYZ45678')).toBe(true);
		expect(isValidRetrievalCode('00000000')).toBe(true);
		expect(isValidRetrievalCode('A0B0C0D1')).toBe(true);
	});

	it('should reject codes containing "I" or "O": they are never issued', () => {
		expect(isValidRetrievalCode('ABCODE12')).toBe(false);
		expect(isValidRetrievalCode('ABCIDE12')).toBe(false);
	});

	it('should reject codes with wrong length, including the old 6-character format', () => {
		expect(isValidRetrievalCode('ABC123')).toBe(false); // old format, no longer accepted
		expect(isValidRetrievalCode('ABC1234')).toBe(false);
		expect(isValidRetrievalCode('ABC123456')).toBe(false);
		expect(isValidRetrievalCode('')).toBe(false);
	});

	it('should reject codes with lowercase letters', () => {
		expect(isValidRetrievalCode('abc123xy')).toBe(false);
		expect(isValidRetrievalCode('ABc123XY')).toBe(false);
	});
});
