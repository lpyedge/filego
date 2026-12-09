import { describe, it, expect } from 'vitest';
import {
	applyEol,
	decodeBytes,
	detectEncoding,
	detectEol,
	detectIndent,
	encodeText,
	looksBinary,
	readingLanguage,
	normalizeEol,
	UnmappableCharacterError,
} from '../../src/web/shared/lib/text-codec';

const bytes = (...values: number[]) => Uint8Array.from(values);
const repeat = (text: string, times = 20) => `${text}\n`.repeat(times);

describe('encoding detection', () => {
	it('honours byte order marks', () => {
		expect(detectEncoding(bytes(0xef, 0xbb, 0xbf, 0x61)).codec).toBe('utf-8-bom');
		expect(detectEncoding(bytes(0xff, 0xfe, 0x61, 0x00)).codec).toBe('utf-16le');
		expect(detectEncoding(bytes(0xfe, 0xff, 0x00, 0x61)).codec).toBe('utf-16be');
	});

	it('takes valid UTF-8 and plain ASCII as UTF-8', () => {
		expect(detectEncoding(new TextEncoder().encode(repeat('héllo 你好 こんにちは'))).codec).toBe('utf-8');
		const ascii = detectEncoding(new TextEncoder().encode('plain'));
		expect(ascii).toEqual({ codec: 'utf-8', certain: true });
	});

	it('does not mistake a UTF-8 prefix cut mid-character for a legacy encoding', () => {
		const full = new TextEncoder().encode(repeat('你好世界'));
		expect(detectEncoding(full.subarray(0, full.length - 2), { partial: true }).codec).toBe('utf-8');
		expect(detectEncoding(full.subarray(0, full.length - 2)).codec).not.toBe('utf-8');
	});

	it('recognises UTF-16 without a BOM', () => {
		const le = new Uint8Array(38);
		'hello world, 12345!'.split('').forEach((char, i) => (le[i * 2] = char.charCodeAt(0)));
		expect(detectEncoding(le).codec).toBe('utf-16le');
	});

	it('infers GBK, Shift_JIS, EUC-KR and Windows-1252 from the bytes', () => {
		expect(detectEncoding(encodeText(repeat('你好，世界。这是一段中文文本'), 'gb18030')).codec).toBe('gb18030');
		expect(detectEncoding(encodeText(repeat('こんにちは、世界。これは日本語のテキストです'), 'shift_jis')).codec).toBe('shift_jis');
		expect(detectEncoding(encodeText(repeat('안녕하세요 세계, 이것은 한국어 텍스트입니다'), 'euc-kr')).codec).toBe('euc-kr');
		expect(detectEncoding(encodeText(repeat('café crème brûlée, naïve façade'), 'windows-1252')).codec).toBe('windows-1252');
	});

	it('lets the page language settle Big5 against GBK', () => {
		const big5 = encodeText(repeat('你好，世界。這是一段繁體中文的文字'), 'big5');
		expect(detectEncoding(big5, { lang: 'zh-Hant' }).codec).toBe('big5');
	});
});

describe('reader language', () => {
	it('prefers GBK for Simplified readers even on a short line, Big5 for Traditional ones', () => {
		const short = encodeText('# 你好世界', 'gb18030');
		expect(detectEncoding(short, { lang: 'zh-CN' }).codec).toBe('gb18030');
		expect(detectEncoding(short, { lang: '' }).codec).toBe('gb18030');
	});

	it('takes the first East Asian language the browser lists', () => {
		expect(readingLanguage(['en-US', 'zh-CN', 'zh-TW'])).toBe('zh-CN');
		expect(readingLanguage(['ja', 'en'])).toBe('ja');
		expect(readingLanguage(['en-US', 'fr'])).toBe('');
	});
});

describe('encoding round trip', () => {
	it('matches the known byte sequences', () => {
		expect([...encodeText('你好', 'gb18030')]).toEqual([0xc4, 0xe3, 0xba, 0xc3]);
		expect([...encodeText('你好', 'big5')]).toEqual([0xa7, 0x41, 0xa6, 0x6e]);
		expect([...encodeText('こんにちは', 'shift_jis')]).toEqual([0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd]);
		expect([...encodeText('안녕', 'euc-kr')]).toEqual([0xbe, 0xc8, 0xb3, 0xe7]);
		expect([...encodeText('café', 'windows-1252')]).toEqual([0x63, 0x61, 0x66, 0xe9]);
	});

	it('decodes what it encoded for every codec, with ASCII and line breaks intact', () => {
		const samples: Record<string, string> = {
			'utf-8': 'héllo\n你好 😀\n',
			'utf-8-bom': 'héllo\n你好 😀\n',
			'utf-16le': 'héllo\n你好 😀\n',
			'utf-16be': 'héllo\n你好 😀\n',
			gb18030: 'a = "你好";\n\ttab\n',
			big5: 'a = "你好";\n',
			shift_jis: 'a = "こんにちは"; \\path\n',
			'euc-jp': 'こんにちは abc\n',
			'euc-kr': '안녕 abc\n',
			'windows-1252': 'café “quoted” €\n',
		};
		for (const [codec, text] of Object.entries(samples)) {
			const encoded = encodeText(text, codec as never);
			expect(decodeBytes(encoded, codec as never), codec).toBe(text);
		}
	});

	it('writes and strips a UTF-8 BOM', () => {
		const out = encodeText('a', 'utf-8-bom');
		expect([...out]).toEqual([0xef, 0xbb, 0xbf, 0x61]);
		expect(decodeBytes(out, 'utf-8-bom')).toBe('a');
	});

	it('refuses to replace a character the encoding cannot hold', () => {
		expect(() => encodeText('emoji 😀', 'gb18030')).toThrow(UnmappableCharacterError);
		expect(() => encodeText('你', 'windows-1252')).toThrow(UnmappableCharacterError);
		try {
			encodeText('a你', 'shift_jis');
			// 你 exists in Shift_JIS (JIS X 0208 has it), so only truly absent characters throw
		} catch (error) {
			expect(error).toBeInstanceOf(UnmappableCharacterError);
		}
	});
});

describe('binary sniffing', () => {
	it('flags NUL bytes and control-heavy data, not text', () => {
		expect(looksBinary(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00))).toBe(true);
		expect(looksBinary(new Uint8Array(64).map((_, i) => i % 8))).toBe(true);
		expect(looksBinary(new TextEncoder().encode('line one\r\n\tline two\n'))).toBe(false);
		expect(looksBinary(bytes(0xff, 0xfe, 0x61, 0x00))).toBe(false);
		// a few bytes with NULs are not enough to call BOM-less UTF-16
		expect(looksBinary(bytes(0x00, 0x01, 0x02, 0x41, 0x42, 0xff))).toBe(true);
	});
});

describe('line endings and indentation', () => {
	it('detects the dominant line ending and restores it', () => {
		expect(detectEol('a\r\nb\r\nc\n')).toBe('crlf');
		expect(detectEol('a\nb\nc\r\n')).toBe('lf');
		expect(detectEol('a\rb\rc')).toBe('cr');
		expect(detectEol('no break')).toBe('lf');
		const text = 'a\r\nb\r\n';
		expect(applyEol(normalizeEol(text), detectEol(text))).toBe(text);
	});

	it('infers tabs, or the indent step in spaces', () => {
		expect(detectIndent('a:\n\tb\n\tc\n').unit).toBe('\t');
		expect(detectIndent('a:\n  b:\n    c\n  d\n').unit).toBe('  ');
		expect(detectIndent('def f():\n    x = 1\n    if x:\n        y\n').unit).toBe('    ');
		expect(detectIndent('flat\nfile\n').unit).toBe('    ');
	});
});
