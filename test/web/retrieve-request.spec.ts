import { describe, it, expect, vi, afterEach } from 'vitest';
import { FileGoAPI } from '../../src/web/shared/lib/api';
import { cleanCodeInput, normalizeRetrievalCode, parseCodeFromHash } from '../../src/web/shared/lib/share';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('retrieving a chest', () => {
	it('posts the code in the JSON body, and the URL does not contain it', async () => {
		const calls: { url: string; init: RequestInit }[] = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
			calls.push({ url: String(url), init: init as RequestInit });
			return new Response(JSON.stringify({ files: [], chestToken: 't', expiryDate: null }), { status: 200 });
		});

		await new FileGoAPI('').retrieveChest('ABC123XY');

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe('/api/retrieve');
		expect(calls[0].url).not.toContain('ABC123XY');
		expect(calls[0].init.method).toBe('POST');
		expect(JSON.parse(calls[0].init.body as string)).toEqual({ code: 'ABC123XY' });
	});

	it('maps a 404 to a readable error', async () => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ code: 'CHEST_NOT_FOUND' }), { status: 404 }));

		await expect(new FileGoAPI('').retrieveChest('ABC123XY')).rejects.toMatchObject({ key: 'error.codeNotFound' });
	});
});

describe('reading the code from the page fragment', () => {
	it('reads a valid code from the fragment', () => {
		expect(parseCodeFromHash('#ABC123XY')).toBe('ABC123XY');
		expect(parseCodeFromHash('#abc123xy')).toBe('ABC123XY');
	});

	it('reads I and O as 1 and 0, and ignores spaces and dashes people add', () => {
		expect(parseCodeFromHash('#ABCD-1234')).toBe('ABCD1234');
		expect(normalizeRetrievalCode(' oi23 45ab ')).toBe('012345AB');
	});

	it('ignores the old ?code= form: only the fragment is read', () => {
		expect(parseCodeFromHash('')).toBeNull();
	});

	it('does not throw on malformed percent-encoding', () => {
		expect(() => parseCodeFromHash('#%ZZ')).not.toThrow();
		expect(parseCodeFromHash('#%ZZ')).toBeNull();
		expect(parseCodeFromHash('#%E4%')).toBeNull();
	});

	it('rejects codes of the wrong length or characters', () => {
		expect(parseCodeFromHash('#ABC123')).toBeNull(); // the old 6-character format
		expect(parseCodeFromHash('#ABC1234')).toBeNull();
		expect(parseCodeFromHash('#ABC123456')).toBeNull(); // too long is refused, never cut down
		expect(parseCodeFromHash('#ABC1234!')).toBeNull();
		expect(normalizeRetrievalCode('  xyz789ab ')).toBe('XYZ789AB');
	});

	it('keeps the text field to code characters and a code length', () => {
		expect(cleanCodeInput('ab-cd 12!34xyz')).toBe('ABCD1234');
		expect(cleanCodeInput('o')).toBe('0');
	});
});
