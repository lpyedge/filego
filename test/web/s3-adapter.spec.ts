import { afterEach, describe, expect, it, vi } from 'vitest';
import { createS3Bucket } from '../../src/worker/s3';

const CONFIG = {
	endpoint: 'https://s3.example.test',
	region: 'eu-west-1',
	bucket: 'archive',
	pathStyle: true,
	accessKeyId: 'AKIDEXAMPLE',
	secretAccessKey: 'secret-example',
};

interface Seen {
	url: string;
	method: string;
	headers: Headers;
	body?: unknown;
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

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('S3 adapter', () => {
	it('signs requests with SigV4 and builds path-style URLs', async () => {
		const seen = stubFetch(
			() =>
				new Response(null, {
					status: 200,
					headers: { 'content-length': '3', etag: '"abc"', 'last-modified': 'Wed, 02 Dec 2026 00:00:00 GMT' },
				}),
		);
		const bucket = createS3Bucket(CONFIG);
		const head = await bucket.head('files/a b.txt');
		expect(head?.size).toBe(3);
		expect(head?.etag).toBe('"abc"');
		expect(seen[0].url).toBe('https://s3.example.test/archive/files/a%20b.txt');
		expect(seen[0].headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/s3\/aws4_request/);
	});

	it('builds virtual-hosted URLs for AWS when no endpoint is configured', async () => {
		const seen = stubFetch(() => new Response(null, { status: 404 }));
		const bucket = createS3Bucket({ region: 'us-east-1', bucket: 'mybucket', pathStyle: false, accessKeyId: 'A', secretAccessKey: 'S' });
		expect(await bucket.head('x/y.txt')).toBeNull();
		expect(seen[0].url).toBe('https://mybucket.s3.us-east-1.amazonaws.com/x/y.txt');
	});

	it('parses ListObjectsV2 pages with prefixes and a continuation token', async () => {
		stubFetch(
			() =>
				new Response(
					`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>true</IsTruncated><NextContinuationToken>tok-2</NextContinuationToken><Contents><Key>files/a.txt</Key><Size>5</Size><ETag>"e1"</ETag><LastModified>2026-12-02T00:00:00.000Z</LastModified></Contents><CommonPrefixes><Prefix>files/docs/</Prefix></CommonPrefixes></ListBucketResult>`,
					{ status: 200, headers: { 'content-type': 'application/xml' } },
				),
		);
		const bucket = createS3Bucket(CONFIG);
		const page = await bucket.list({ prefix: 'files/', delimiter: '/', limit: 50 });
		expect(page.objects).toHaveLength(1);
		expect(page.objects[0]).toMatchObject({ key: 'files/a.txt', size: 5, etag: '"e1"' });
		expect(page.delimitedPrefixes).toEqual(['files/docs/']);
		expect(page.truncated).toBe(true);
		expect(page.cursor).toBe('tok-2');
	});

	it('maps a 412 conditional put to null (no overwrite)', async () => {
		stubFetch(() => new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 }));
		const bucket = createS3Bucket(CONFIG);
		const stored = await bucket.put('files/new.txt', 'data', { onlyIf: new Headers({ 'If-None-Match': '*' }) });
		expect(stored).toBeNull();
	});

	it('sends If-None-Match on conditional creates and answers from the PUT response', async () => {
		const seen = stubFetch((request) => {
			if (request.method === 'PUT') return new Response(null, { status: 200, headers: { etag: '"v1"' } });
			return new Response(null, { status: 200, headers: { 'content-length': '4', etag: '"v1"' } });
		});
		const bucket = createS3Bucket(CONFIG);
		const stored = await bucket.put('files/new.txt', 'data', { onlyIf: new Headers({ 'If-None-Match': '*' }) });
		expect(seen[0].headers.get('if-none-match')).toBe('*');
		expect(stored?.etag).toBe('"v1"');
		expect(stored?.size).toBe(4);
		// No follow-up HEAD: the PUT response already carries the etag, and the size is known
		expect(seen).toHaveLength(1);
	});

	it('reads the stored head back after a streamed put (unknown size)', async () => {
		const seen = stubFetch((request) => {
			if (request.method === 'PUT') return new Response(null, { status: 200, headers: { etag: '"v2"' } });
			return new Response(null, { status: 200, headers: { 'content-length': '7', etag: '"v2"' } });
		});
		const bucket = createS3Bucket(CONFIG);
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('stream!'));
				controller.close();
			},
		});
		const stored = await bucket.put('files/stream.txt', stream);
		expect(seen.map((entry) => entry.method)).toEqual(['PUT', 'HEAD']);
		expect(stored?.size).toBe(7);
	});

	it('refuses a 206 range answer that carries no Content-Range as a version change', async () => {
		stubFetch(() => new Response('partial', { status: 206, headers: { 'content-length': '4', etag: '"e9"' } }));
		const bucket = createS3Bucket(CONFIG);
		await expect(bucket.get('files/big.bin', { range: { offset: 2, length: 4 } })).rejects.toThrow(/changed while it was being read/);
	});

	it('reports a 416 to a ranged read as a version change, not an internal error', async () => {
		stubFetch(() => new Response(null, { status: 416, headers: { 'content-range': 'bytes */10' } }));
		const bucket = createS3Bucket(CONFIG);
		await expect(bucket.get('files/shrunk.bin', { range: { offset: 8, length: 4 } })).rejects.toMatchObject({
			code: 'FILE_VERSION_CHANGED',
		});
	});

	it('escapes closing brackets in multi-object delete keys', async () => {
		const seen = stubFetch(() => new Response('<DeleteResult></DeleteResult>', { status: 200 }));
		const bucket = createS3Bucket(CONFIG);
		await bucket.delete(['files/a]]>b.txt', 'files/c.txt']);
		const body = String(seen[0]?.body ?? '');
		expect(body).toContain('a]]&gt;b.txt');
		expect(body).not.toContain('a]]>b.txt');
	});

	it('reports the full size for a 206 range read and flags an ignored range honestly', async () => {
		stubFetch(
			() =>
				new Response('partial', {
					status: 206,
					headers: { 'content-range': 'bytes 2-5/100', 'content-length': '4', etag: '"e9"' },
				}),
		);
		const bucket = createS3Bucket(CONFIG);
		const object = await bucket.get('files/big.bin', { range: { offset: 2, length: 4 } });
		expect(object?.size).toBe(100);
		expect(object?.rangeIgnored).toBeUndefined();

		stubFetch(() => new Response('0123456789', { status: 200, headers: { 'content-length': '10', etag: '"e9"' } }));
		const ignored = await bucket.get('files/big.bin', { range: { offset: 2, length: 4 } });
		expect(ignored?.rangeIgnored).toBe(true);
	});

	it('runs a multipart upload: create, part, complete, abort', async () => {
		const seen = stubFetch((request) => {
			const url = new URL(request.url);
			if (request.method === 'POST' && url.searchParams.has('uploads')) {
				return new Response('<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>', { status: 200 });
			}
			if (request.method === 'PUT' && url.searchParams.has('partNumber')) {
				return new Response(null, { status: 200, headers: { etag: '"p1"' } });
			}
			if (request.method === 'POST' && url.searchParams.has('uploadId')) {
				return new Response('<CompleteMultipartUploadResult></CompleteMultipartUploadResult>', { status: 200 });
			}
			return new Response(null, { status: 204 });
		});
		const bucket = createS3Bucket(CONFIG);
		const upload = await bucket.createMultipartUpload('files/big.bin', { httpMetadata: { contentType: 'application/octet-stream' } });
		expect(upload.uploadId).toBe('up-1');
		const part = await upload.uploadPart(1, new Uint8Array([1, 2, 3]));
		expect(part.etag).toBe('"p1"');
		await upload.complete([part]);
		const completeCall = seen.find((entry) => entry.method === 'POST' && entry.url.includes('uploadId=up-1'));
		expect(String(completeCall?.body)).toContain('<ETag>"p1"</ETag>');
		await bucket.resumeMultipartUpload('files/big.bin', 'up-1').abort();
		expect(seen.some((entry) => entry.method === 'DELETE' && entry.url.includes('uploadId=up-1'))).toBe(true);
	});

	it('sends a sized streamed S3 part without hashing or buffering the whole payload', async () => {
		const seen = stubFetch(() => new Response(null, { status: 200, headers: { etag: '"stream"' } }));
		const upload = createS3Bucket(CONFIG).resumeMultipartUpload('files/big.bin', 'up-stream');
		expect(await upload.uploadPartSized!(1, new Response('abcdef').body!, 6)).toMatchObject({ etag: '"stream"' });
		expect(seen[0].headers.get('content-length')).toBe('6');
		expect(seen[0].headers.get('x-amz-content-sha256')).toBe('UNSIGNED-PAYLOAD');
		expect(seen[0].body).toBe('abcdef');
	});

	it('treats a 200 complete response carrying an error document as a failure', async () => {
		stubFetch((request) => {
			const url = new URL(request.url);
			if (request.method === 'POST' && url.searchParams.has('uploads')) {
				return new Response('<InitiateMultipartUploadResult><UploadId>up-2</UploadId></InitiateMultipartUploadResult>', { status: 200 });
			}
			return new Response('<Error><Code>InternalError</Code></Error>', { status: 200 });
		});
		const bucket = createS3Bucket(CONFIG);
		const upload = await bucket.createMultipartUpload('files/big.bin');
		await expect(upload.complete([{ partNumber: 1, etag: '"x"' }])).rejects.toThrow(/InternalError/);
	});
});
