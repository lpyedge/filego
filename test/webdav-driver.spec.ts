import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebDavDriverImpl } from '../src/worker/webdav';

/**
 * WebDAV driver wire tests: a stubbed fetch records requests and answers canned DAV
 * responses, pinning URL building, href validation, range honesty and error mapping.
 */
interface Seen {
	url: string;
	method: string;
	headers: Headers;
	body?: string;
}

function multistatus(entries: string): string {
	return `<?xml version="1.0" encoding="utf-8" ?><d:multistatus xmlns:d="DAV:">${entries}</d:multistatus>`;
}

function responseEntry(href: string, { dir = false, size, etag }: { dir?: boolean; size?: number; etag?: string } = {}): string {
	return `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype>${dir ? '<d:collection/>' : ''}</d:resourcetype>${
		size !== undefined ? `<d:getcontentlength>${size}</d:getcontentlength>` : ''
	}${etag ? `<d:getetag>${etag}</d:getetag>` : ''}<d:getcontenttype>text/plain</d:getcontenttype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

function stubFetch(handler: (seen: Seen) => Response | Promise<Response>) {
	const seen: Seen[] = [];
	const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input as RequestInfo, init);
		const entry: Seen = {
			url: request.url,
			method: request.method,
			headers: request.headers,
			body: request.body ? await request.clone().text() : undefined,
		};
		seen.push(entry);
		return handler(entry);
	});
	vi.stubGlobal('fetch', fn);
	return seen;
}

const driver = () => new WebDavDriverImpl({ endpoint: 'https://dav.example.com/dav/', root: 'personal/', username: 'u', password: 'p' });

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('WebDavDriverImpl', () => {
	it('lists one directory from PROPFIND Depth 1, skipping foreign hrefs', async () => {
		const seen = stubFetch(
			async () =>
				new Response(
					multistatus(
						responseEntry('/dav/personal/', { dir: true }) +
							responseEntry('/dav/personal/a.txt', { size: 3, etag: '"e1"' }) +
							responseEntry('/dav/personal/Docs/', { dir: true }) +
							responseEntry('https://evil.example.com/dav/personal/stolen.txt', { size: 1 }) +
							responseEntry('/dav/other-root.txt', { size: 1 }),
					),
					{ status: 207 },
				),
		);
		const page = await driver().list('');
		expect(seen[0].method).toBe('PROPFIND');
		expect(seen[0].headers.get('Depth')).toBe('1');
		expect(seen[0].headers.get('Authorization')).toMatch(/^Basic /);
		expect(page.entries.map((entry) => [entry.path, entry.kind])).toEqual([
			['Docs', 'directory'],
			['a.txt', 'file'],
		]);
		expect(page.entries.find((entry) => entry.path === 'a.txt')?.version).toBe('"e1"');
		expect(page.cursor).toBeNull();
	});

	it('pages a listing with its own offset token', async () => {
		stubFetch(async () => {
			const entries = Array.from({ length: 5 }, (_, i) => responseEntry(`/dav/personal/f${i}.txt`, { size: i })).join('');
			return new Response(multistatus(responseEntry('/dav/personal/', { dir: true }) + entries), { status: 207 });
		});
		const first = await driver().list('', undefined, 2);
		expect(first.entries).toHaveLength(2);
		expect(first.cursor).toBe('2');
		const second = await driver().list('', first.cursor ?? undefined, 2);
		expect(second.entries.map((entry) => entry.path)).toEqual(['f2.txt', 'f3.txt']);
		await expect(driver().list('', 'bogus')).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
	});

	it('stats with PROPFIND Depth 0 and answers null on 404', async () => {
		const seen = stubFetch(async (entry) => {
			if (entry.url.endsWith('missing.txt')) return new Response('nope', { status: 404 });
			return new Response(multistatus(responseEntry('/dav/personal/a.txt', { size: 3, etag: '"e1"' })), { status: 207 });
		});
		expect((await driver().stat('a.txt'))?.size).toBe(3);
		expect(seen[0].headers.get('Depth')).toBe('0');
		expect(await driver().stat('missing.txt')).toBeNull();
	});

	it('believes a 206 only when Content-Range matches, and never fakes one from a 200', async () => {
		stubFetch(async (entry) => {
			if (entry.method === 'PROPFIND') {
				return new Response(multistatus(responseEntry('/dav/personal/a.txt', { size: 10, etag: '"e1"' })), { status: 207 });
			}
			if (entry.headers.get('Range')) {
				return new Response('234', { status: 206, headers: { 'Content-Range': 'bytes 2-4/10', ETag: '"e1"' } });
			}
			return new Response('0123456789');
		});
		const ranged = await driver().read('a.txt', { kind: 'range', offset: 2, length: 3 });
		expect(ranged?.range).toEqual({ offset: 2, length: 3 });
		expect(ranged?.size).toBe(10);
		expect(await new Response(ranged?.body).text()).toBe('234');
	});

	it('returns a 200 answer to a range request as a full read', async () => {
		stubFetch(async () => new Response('0123456789', { headers: { 'Content-Length': '10' } }));
		const read = await driver().read('a.txt', { kind: 'range', offset: 2, length: 3 });
		expect(read?.range).toBeUndefined();
		expect(read?.size).toBe(10);
	});

	it('writes create-only with If-None-Match and maps 412 to a conflict', async () => {
		const seen = stubFetch(async (entry) => {
			if (entry.method === 'PROPFIND') return new Response('missing', { status: 404 });
			return new Response('', { status: 412 });
		});
		await expect(driver().writeNew('Docs/new.txt', new Response('data').body, 'text/plain')).rejects.toMatchObject({
			code: 'PATH_CONFLICT',
		});
		const put = seen.find((entry) => entry.method === 'PUT');
		expect(put?.headers.get('If-None-Match')).toBe('*');
		expect(put?.url).toBe('https://dav.example.com/dav/personal/Docs/new.txt');
	});

	it('refuses to write over an existing file even before the PUT', async () => {
		stubFetch(async () => new Response(multistatus(responseEntry('/dav/personal/Docs/new.txt', { size: 4 })), { status: 207 }));
		await expect(driver().writeNew('Docs/new.txt', new Response('data').body)).rejects.toMatchObject({ code: 'PATH_CONFLICT' });
	});

	it('copies and moves natively with Overwrite: F and an absolute Destination', async () => {
		const seen = stubFetch(async (entry) => {
			if (entry.method === 'PROPFIND') return new Response('missing', { status: 404 });
			return new Response('', { status: 201 });
		});
		await driver().copyMove('move', 'a.txt', 'Docs/a.txt');
		const move = seen.find((entry) => entry.method === 'MOVE');
		expect(move?.headers.get('Overwrite')).toBe('F');
		expect(move?.headers.get('Destination')).toBe('https://dav.example.com/dav/personal/Docs/a.txt');
	});

	it('reports a server without COPY or MOVE as unsupported, so the caller can stream the bytes instead', async () => {
		for (const status of [405, 501]) {
			stubFetch(async (entry) => (entry.method === 'PROPFIND' ? new Response('missing', { status: 404 }) : new Response('', { status })));
			await expect(driver().copyMove('copy', 'a.txt', 'Docs/a.txt')).rejects.toMatchObject({ code: 'CAPABILITY_NOT_SUPPORTED' });
			await expect(driver().copyMove('move', 'a.txt', 'Docs/a.txt')).rejects.toMatchObject({ code: 'CAPABILITY_NOT_SUPPORTED' });
		}
	});

	it('guards deletes with If-Match and maps 412 to a version change', async () => {
		const seen = stubFetch(async (entry) => {
			if (entry.method === 'PROPFIND') {
				return new Response(multistatus(responseEntry('/dav/personal/a.txt', { size: 3, etag: '"e1"' })), { status: 207 });
			}
			return new Response('', { status: 412 });
		});
		await expect(driver().removeFile('a.txt', '"e1"')).rejects.toMatchObject({ code: 'FILE_VERSION_CHANGED' });
		expect(seen.find((entry) => entry.method === 'DELETE')?.headers.get('If-Match')).toBe('"e1"');
		await expect(driver().removeFile('a.txt', '"other"')).rejects.toMatchObject({ code: 'FILE_VERSION_CHANGED' });
	});

	it('accepts mkdir over an existing directory, refuses it over a file, and deletes trees deepest-first', async () => {
		const calls: string[] = [];
		stubFetch(async (entry) => {
			calls.push(`${entry.method} ${new URL(entry.url).pathname}`);
			if (entry.method === 'PROPFIND' && entry.headers.get('Depth') === '0') {
				if (entry.url.endsWith('a.txt')) {
					return new Response(multistatus(responseEntry('/dav/personal/a.txt', { size: 1 })), { status: 207 });
				}
				if (entry.url.endsWith('/New')) {
					return new Response('missing', { status: 404 });
				}
				return new Response(multistatus(responseEntry('/dav/personal/Docs/', { dir: true })), { status: 207 });
			}
			if (entry.method === 'PROPFIND') {
				return new Response(
					multistatus(
						responseEntry('/dav/personal/Docs/', { dir: true }) +
							responseEntry('/dav/personal/Docs/a.txt', { size: 1 }) +
							responseEntry('/dav/personal/Docs/Sub/', { dir: true }) +
							responseEntry('/dav/personal/Docs/Sub/b.txt', { size: 1 }),
					),
					{ status: 207 },
				);
			}
			return new Response('', { status: 204 });
		});
		// Existing directory: accepted without another MKCOL.
		await driver().mkdir('Docs');
		expect(calls.some((call) => call.startsWith('MKCOL'))).toBe(false);
		// New directory: created.
		await driver().mkdir('New');
		expect(calls.some((call) => call === 'MKCOL /dav/personal/New/')).toBe(true);
		// Existing file: still a conflict.
		await expect(driver().mkdir('a.txt')).rejects.toMatchObject({ code: 'PATH_CONFLICT' });
		const keys = await driver().listTreeKeys('Docs');
		expect(keys.sort()).toEqual(['Docs/Sub', 'Docs/Sub/b.txt', 'Docs/a.txt']);
		await driver().removeTree('Docs', keys);
		const deletes = calls.filter((call) => call.startsWith('DELETE'));
		expect(deletes[0]).toContain('Sub/b.txt');
		expect(deletes[deletes.length - 1]).toContain('/Docs/');
	});
});
