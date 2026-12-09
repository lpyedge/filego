import { describe, it, expect, vi, afterEach } from 'vitest';
import { bytesToBase64, filesApi } from '../../src/web/shared/lib/files-api';
import { hexRow, parseOffset } from '../../src/web/shared/lib/hex';

afterEach(() => vi.restoreAllMocks());

const body = (values: number[]) => new Uint8Array(values);

describe('filesApi.readBytes', () => {
	it('asks for one byte range and returns the total from Content-Range', async () => {
		const fetchMock = vi.fn(async () => new Response(body([3, 4, 5]), { status: 206, headers: { 'Content-Range': 'bytes 3-5/100' } }));
		vi.stubGlobal('fetch', fetchMock);
		const result = await filesApi.readBytes('r2', 'a/b.bin', 3, 3);
		expect([...result.bytes]).toEqual([3, 4, 5]);
		expect(result.size).toBe(100);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toContain('path=a%2Fb.bin');
		expect(url).not.toContain('disposition');
		expect((init.headers as Record<string, string>).Range).toBe('bytes=3-5');
	});

	it('cuts the wanted window out of a full body when the server ignores Range', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(body([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), { status: 200, headers: { 'Content-Length': '10' } })),
		);
		const result = await filesApi.readBytes('r2', 'a.bin', 4, 3);
		expect([...result.bytes]).toEqual([4, 5, 6]);
		expect(result.size).toBe(10);
		const head = await filesApi.readBytes('r2', 'a.bin', 0, 4);
		expect([...head.bytes]).toEqual([0, 1, 2, 3]);
	});

	it('answers an empty page past the end of the file', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(null, { status: 416 })),
		);
		expect((await filesApi.readBytes('r2', 'a.bin', 999, 16)).bytes.length).toBe(0);
	});

	it('raises the server failure', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(JSON.stringify({ code: 'FILE_NOT_FOUND' }), { status: 404, headers: { 'Content-Type': 'application/json' } }),
			),
		);
		await expect(filesApi.readBytes('r2', 'gone.bin', 0, 16)).rejects.toBeTruthy();
	});
});

describe('filesApi.saveBytes', () => {
	it('sends the bytes as base64 with the expected version', async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ version: 'v2', size: 4 }), { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);
		const saved = await filesApi.saveBytes('csrf', 'r2', 'a.txt', 'v1', body([0xc4, 0xe3, 0xba, 0xc3]));
		expect(saved).toEqual({ version: 'v2', size: 4 });
		const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
		expect(JSON.parse(String(init.body))).toEqual({ storageId: 'r2', path: 'a.txt', expectedVersion: 'v1', contentBase64: 'xOO6ww==' });
	});

	it('reports a stale version by its stable code', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(JSON.stringify({ code: 'FILE_VERSION_CHANGED' }), { status: 409 })),
		);
		await expect(filesApi.saveBytes('csrf', 'r2', 'a.txt', 'old', body([1]))).rejects.toMatchObject({
			status: 409,
			code: 'FILE_VERSION_CHANGED',
		});
	});

	it('encodes a megabyte without overflowing the call stack', () => {
		expect(bytesToBase64(new Uint8Array(1024 * 1024)).length).toBe(Math.ceil((1024 * 1024) / 3) * 4);
	});
});

describe('hex dump', () => {
	it('formats offset, two groups of eight bytes and printable ASCII', () => {
		expect(hexRow(body([0x48, 0x69, 0x00, 0xff]), 0x10)).toMatch(/^00000010 {2}48 69 00 ff {2,}\|Hi\.\.\|$/);
	});

	it('pads a short last row so the ASCII column stays aligned', () => {
		const full = hexRow(body(Array.from({ length: 16 }, (_, i) => 0x41 + i)), 0);
		const short = hexRow(body([0x41]), 0);
		expect(full.indexOf('|')).toBe(short.indexOf('|'));
		expect(full).toBe('00000000  41 42 43 44 45 46 47 48  49 4a 4b 4c 4d 4e 4f 50  |ABCDEFGHIJKLMNOP|');
	});

	it('parses decimal and 0x offsets and nothing else', () => {
		expect(parseOffset('1024')).toBe(1024);
		expect(parseOffset(' 0x400 ')).toBe(1024);
		expect(parseOffset('0xZZ')).toBeNull();
		expect(parseOffset('-1')).toBeNull();
		expect(parseOffset('')).toBeNull();
	});
});
