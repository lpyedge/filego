// Text encoding for the file editor: infer how a file was written, decode it, and encode it back the same way.
// Decoding uses the platform TextDecoder. TextEncoder only writes UTF-8, so the legacy encodings are encoded
// through a reverse table built from the decoder itself: no encoding tables are shipped.

export type CodecId =
	'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'gb18030' | 'big5' | 'shift_jis' | 'euc-jp' | 'euc-kr' | 'windows-1252';

export const CODEC_IDS: readonly CodecId[] = [
	'utf-8',
	'utf-8-bom',
	'utf-16le',
	'utf-16be',
	'gb18030',
	'big5',
	'shift_jis',
	'euc-jp',
	'euc-kr',
	'windows-1252',
];

export const CODEC_LABELS: Record<CodecId, string> = {
	'utf-8': 'UTF-8',
	'utf-8-bom': 'UTF-8 BOM',
	'utf-16le': 'UTF-16 LE',
	'utf-16be': 'UTF-16 BE',
	gb18030: 'GBK / GB18030',
	big5: 'Big5',
	shift_jis: 'Shift_JIS',
	'euc-jp': 'EUC-JP',
	'euc-kr': 'EUC-KR',
	'windows-1252': 'Windows-1252',
};

const DECODER_LABEL: Record<CodecId, string> = {
	'utf-8': 'utf-8',
	'utf-8-bom': 'utf-8',
	'utf-16le': 'utf-16le',
	'utf-16be': 'utf-16be',
	gb18030: 'gb18030',
	big5: 'big5',
	shift_jis: 'shift_jis',
	'euc-jp': 'euc-jp',
	'euc-kr': 'euc-kr',
	'windows-1252': 'windows-1252',
};

export class UnmappableCharacterError extends Error {
	constructor(
		readonly char: string,
		readonly codec: CodecId,
	) {
		super(`U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase()} cannot be written as ${CODEC_LABELS[codec]}`);
		this.name = 'UnmappableCharacterError';
	}
}

/** Decodes with a trailing incomplete sequence tolerated, for a prefix cut at an arbitrary byte. */
export function decodeBytes(bytes: Uint8Array, codec: CodecId, options: { partial?: boolean } = {}): string {
	return new TextDecoder(DECODER_LABEL[codec], { fatal: false }).decode(bytes, { stream: options.partial === true });
}

function strictUtf8(bytes: Uint8Array, partial: boolean): boolean {
	try {
		new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: partial });
		return true;
	} catch {
		return false;
	}
}

/** A NUL byte outside UTF-16 text marks a binary file. Only the sampled prefix is examined. */
export function looksBinary(bytes: Uint8Array): boolean {
	if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) return false;
	if (utf16WithoutBom(bytes)) return false;
	const sample = bytes.subarray(0, 8192);
	let control = 0;
	for (const byte of sample) {
		if (byte === 0) return true;
		if (byte < 9 || (byte > 13 && byte < 32 && byte !== 27)) control++;
	}
	return sample.length > 0 && control / sample.length > 0.1;
}

// ASCII-heavy UTF-16 without a BOM: NUL on every other byte
function utf16WithoutBom(bytes: Uint8Array): CodecId | null {
	const length = Math.min(bytes.length, 4096) & ~1;
	if (length < 16) return null;
	let evenZero = 0;
	let oddZero = 0;
	for (let i = 0; i < length; i += 2) {
		if (bytes[i] === 0) evenZero++;
		if (bytes[i + 1] === 0) oddZero++;
	}
	const pairs = length / 2;
	if (oddZero / pairs > 0.3 && evenZero / pairs < 0.05) return 'utf-16le';
	if (evenZero / pairs > 0.3 && oddZero / pairs < 0.05) return 'utf-16be';
	return null;
}

function plausible(codePoint: number, codec: CodecId): boolean {
	if (codePoint === 9 || codePoint === 10 || codePoint === 13) return true;
	if (codePoint >= 32 && codePoint < 127) return true;
	if (codePoint >= 0x4e00 && codePoint <= 0x9fff) return true;
	if (codePoint >= 0x3000 && codePoint <= 0x30ff) return true;
	if (codePoint >= 0xac00 && codePoint <= 0xd7a3) return true;
	if (codePoint >= 0x2000 && codePoint <= 0x206f) return true;
	if (codePoint >= 0xff01 && codePoint <= 0xff60) return true;
	if (codePoint >= 0xffe0 && codePoint <= 0xffe6) return true;
	if (codePoint >= 0x2460 && codePoint <= 0x25ff) return true; // enclosed digits, box drawing, geometric shapes
	if (codec === 'windows-1252' && codePoint >= 0xa0 && codePoint <= 0xff) return true;
	return false;
}

const LEGACY_ORDER: CodecId[] = ['gb18030', 'big5', 'shift_jis', 'euc-kr', 'euc-jp'];

/** The reader's first East Asian language among the browser's preferences (not the UI language: there is no Simplified UI), or ''. */
export function readingLanguage(languages: readonly string[]): string {
	return languages.find((tag) => /^(zh|ja|ko)\b/i.test(tag)) ?? '';
}

// The reader's language decides between encodings the bytes alone cannot tell apart: zh-CN/zh-Hans (and unknown) GBK, zh-TW/HK/MO/Hant Big5
function preferredOrder(lang: string): CodecId[] {
	const lower = lang.toLowerCase();
	const first: CodecId | null =
		lower.startsWith('zh-hant') || lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo'
			? 'big5'
			: lower.startsWith('ja')
				? 'shift_jis'
				: lower.startsWith('ko')
					? 'euc-kr'
					: null;
	return first ? [first, ...LEGACY_ORDER.filter((id) => id !== first)] : LEGACY_ORDER;
}

function score(text: string, codec: CodecId): number {
	let value = 0;
	let hangul = 0;
	let wide = 0;
	for (const char of text) {
		const codePoint = char.codePointAt(0) as number;
		if (codePoint === 0xfffd) return Number.NEGATIVE_INFINITY;
		if (codePoint > 0x7f) wide++;
		if (!plausible(codePoint, codec)) value -= 5;
		else if (codePoint >= 0x3040 && codePoint <= 0x30ff && (codec === 'shift_jis' || codec === 'euc-jp')) value += 2;
		else {
			if (codePoint >= 0xac00 && codePoint <= 0xd7a3) hangul++;
			value += 1;
		}
	}
	// Chinese bytes read as EUC-KR still give some hangul; only a text that is almost all hangul is Korean
	if (codec === 'euc-kr' && wide > 0 && hangul / wide >= 0.85) value += hangul;
	return value;
}

// In CJK double-byte text a high byte is nearly always followed by another high byte;
// in Latin text accents stand alone between ASCII letters.
function highBytePairRatio(bytes: Uint8Array): number {
	let high = 0;
	let paired = 0;
	for (let i = 0; i < bytes.length - 1; i++) {
		if (bytes[i] < 0x80) continue;
		high++;
		if (bytes[i + 1] >= 0x80) {
			paired++;
			i++;
		}
	}
	return high === 0 ? 0 : paired / high;
}

export interface DetectedEncoding {
	codec: CodecId;
	/** true when the bytes are pure ASCII or carry a BOM: nothing was guessed */
	certain: boolean;
}

/**
 * Infers the encoding of a file's bytes: BOM first, then strict UTF-8, then BOM-less UTF-16, then the
 * legacy encodings scored by how plausible the decoded text is. `partial` marks a prefix cut mid-character.
 */
export function detectEncoding(bytes: Uint8Array, options: { lang?: string; partial?: boolean } = {}): DetectedEncoding {
	if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { codec: 'utf-8-bom', certain: true };
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return { codec: 'utf-16le', certain: true };
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return { codec: 'utf-16be', certain: true };
	const wide = utf16WithoutBom(bytes);
	if (wide) return { codec: wide, certain: false };
	if (strictUtf8(bytes, options.partial === true)) return { codec: 'utf-8', certain: !bytes.some((byte) => byte >= 0x80) };

	const sample = bytes.subarray(0, 64 * 1024);
	const partial = options.partial === true || sample.length < bytes.length;
	// Isolated accents mean a single-byte text; paired high bytes mean a double-byte one
	if (highBytePairRatio(sample) < 0.3) return { codec: 'windows-1252', certain: false };
	let best: CodecId = 'windows-1252';
	let bestScore = Number.NEGATIVE_INFINITY;
	for (const codec of preferredOrder(options.lang ?? '')) {
		const value = score(decodeBytes(sample, codec, { partial }), codec);
		if (value > bestScore) {
			best = codec;
			bestScore = value;
		}
	}
	return { codec: best, certain: false };
}

// code point -> bytes, built once per encoding by decoding every one- and two-byte sequence
const reverseTables = new Map<CodecId, Map<string, number>>();

function reverseTable(codec: CodecId): Map<string, number> {
	const cached = reverseTables.get(codec);
	if (cached) return cached;
	const decoder = new TextDecoder(DECODER_LABEL[codec], { fatal: true });
	const table = new Map<string, number>();
	const add = (bytes: number[], value: number) => {
		try {
			const text = decoder.decode(Uint8Array.from(bytes));
			if (text.length > 0 && [...text].length === 1 && text !== '�' && !table.has(text)) table.set(text, value);
		} catch {
			// not a valid sequence in this encoding
		}
	};
	for (let byte = 0; byte < 256; byte++) add([byte], byte);
	if (codec !== 'windows-1252') {
		for (let lead = 0x81; lead <= 0xfe; lead++) {
			for (let trail = 0x40; trail <= 0xfe; trail++) add([lead, trail], (lead << 8) | trail);
		}
	}
	reverseTables.set(codec, table);
	return table;
}

/** Encodes text; a character the encoding cannot represent throws UnmappableCharacterError instead of being replaced. */
export function encodeText(text: string, codec: CodecId): Uint8Array {
	if (codec === 'utf-8') return new TextEncoder().encode(text);
	if (codec === 'utf-8-bom') {
		const body = new TextEncoder().encode(text);
		const out = new Uint8Array(body.length + 3);
		out.set([0xef, 0xbb, 0xbf]);
		out.set(body, 3);
		return out;
	}
	if (codec === 'utf-16le' || codec === 'utf-16be') {
		const little = codec === 'utf-16le';
		const out = new Uint8Array(2 + text.length * 2);
		const view = new DataView(out.buffer);
		view.setUint16(0, 0xfeff, little);
		for (let i = 0; i < text.length; i++) view.setUint16(2 + i * 2, text.charCodeAt(i), little);
		return out;
	}
	const table = reverseTable(codec);
	const out: number[] = [];
	for (const char of text) {
		const value = table.get(char);
		if (value === undefined) throw new UnmappableCharacterError(char, codec);
		if (value > 0xff) out.push(value >> 8, value & 0xff);
		else out.push(value);
	}
	return Uint8Array.from(out);
}

export type Eol = 'lf' | 'crlf' | 'cr';

/** The dominant line ending; LF for text without any line break. */
export function detectEol(text: string): Eol {
	let crlf = 0;
	let lf = 0;
	let cr = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 13) {
			if (text.charCodeAt(i + 1) === 10) {
				crlf++;
				i++;
			} else cr++;
		} else if (code === 10) lf++;
	}
	if (crlf >= lf && crlf >= cr && crlf > 0) return 'crlf';
	if (cr > lf && cr > crlf) return 'cr';
	return 'lf';
}

export const EOL_TEXT: Record<Eol, string> = { lf: '\n', crlf: '\r\n', cr: '\r' };

export function normalizeEol(text: string): string {
	return text.replace(/\r\n?/g, '\n');
}

export function applyEol(text: string, eol: Eol): string {
	return eol === 'lf' ? text : text.replace(/\n/g, EOL_TEXT[eol]);
}

export interface IndentStyle {
	/** the string one indentation level inserts */
	unit: string;
	label: string;
}

/** Tabs when most indented lines start with a tab; otherwise the most common step between indents (2, 4 or 8 spaces). */
export function detectIndent(text: string): IndentStyle {
	let tabs = 0;
	const steps = new Map<number, number>();
	let previous = 0;
	let lines = 0;
	for (const line of text.split('\n', 2000)) {
		if (line.trim() === '') continue;
		if (line[0] === '\t') {
			tabs++;
			continue;
		}
		const match = /^ +/.exec(line);
		const width = match ? match[0].length : 0;
		const step = Math.abs(width - previous);
		if (width > 0 && step > 0 && step <= 8) steps.set(step, (steps.get(step) ?? 0) + 1);
		previous = width;
		lines++;
	}
	const spaced = [...steps.values()].reduce((sum, count) => sum + count, 0);
	if (tabs > 0 && tabs >= spaced) return { unit: '\t', label: 'Tab' };
	let size = 4;
	let top = 0;
	for (const [step, count] of steps) {
		if (count > top || (count === top && step < size)) {
			size = step;
			top = count;
		}
	}
	if (lines === 0 || top === 0) return { unit: '    ', label: '4' };
	return { unit: ' '.repeat(size), label: String(size) };
}
