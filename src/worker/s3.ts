/**
 * S3-compatible ObjectBucket adapter: one implementation for AWS S3, MinIO, R2's S3 API and
 * other compatible services, on Workers and Node alike - it is only `fetch` plus SigV4 signing
 * (aws4fetch) and a restricted XML reader (fast-xml-parser, which never resolves external or
 * DTD-defined entities; only the five predefined XML entities are expanded, which object keys
 * containing '&' rely on). The adapter
 * speaks the same object contract as the R2 binding, so the file manager's paths, publishing and
 * copy/move operations work unchanged. Service differences stay visible: an ETag is an opaque
 * version, never a content hash, and a range request the service answers with a full 200 is flagged
 * `rangeIgnored` instead of being presented as a partial read.
 */
import { AwsClient } from 'aws4fetch';
import { XMLParser } from 'fast-xml-parser';
import { ApiError } from './errors';
import type {
	ObjectBucket,
	ObjectPutOptions,
	StoredMultipartUpload,
	StoredObjectBody,
	StoredObjectHead,
	StoredObjectsPage,
} from './objectstore';

export interface S3Config {
	endpoint?: string;
	region: string;
	bucket: string;
	pathStyle: boolean;
	accessKeyId: string;
	secretAccessKey: string;
	sessionToken?: string;
}

const xml = new XMLParser({
	ignoreAttributes: true,
	parseTagValue: false,
	// Some S3-compatible servers serialize quoted ETags as numeric XML references (&#34;).
	htmlEntities: true,
	// S3 list/ multipart responses repeat elements; the fields read here must always be arrays
	isArray: (name) => name === 'Contents' || name === 'CommonPrefixes' || name === 'Error',
});

function encodeKey(key: string): string {
	return key.split('/').map(encodeURIComponent).join('/');
}

function asText(value: unknown): string {
	if (typeof value === 'string') return value;
	if (typeof value === 'number') return String(value);
	return '';
}

class S3Error extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
	) {
		super(`S3 ${status} ${code}`);
	}
}

async function xmlText(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return '';
	const decoder = new TextDecoder();
	let size = 0;
	let text = '';
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) return text + decoder.decode();
			size += chunk.value.byteLength;
			if (size > 8 * 1024 * 1024) throw new S3Error(502, 'ResponseTooLarge');
			text += decoder.decode(chunk.value, { stream: true });
		}
	} catch (error) {
		await reader.cancel().catch(() => undefined);
		throw error;
	}
}
async function errorCode(response: Response): Promise<string> {
	const text = await xmlText(response).catch(() => '');
	try {
		const parsed = xml.parse(text) as { Error?: { Code?: unknown } | { Code?: unknown }[] };
		const error = Array.isArray(parsed.Error) ? parsed.Error[0] : parsed.Error;
		return asText(error?.Code) || 'Unknown';
	} catch {
		return 'Unknown';
	}
}

class S3Object implements StoredObjectBody {
	body: ReadableStream | null = null;
	rangeIgnored?: boolean;
	constructor(
		readonly key: string,
		readonly size: number,
		readonly etag: string,
		readonly uploaded: Date,
		readonly httpMetadata?: { contentType?: string },
		readonly customMetadata?: Record<string, string>,
		private readonly raw?: ArrayBuffer,
	) {}
	async json(): Promise<unknown> {
		const buffer = this.raw ?? (await this.arrayBuffer());
		return JSON.parse(new TextDecoder().decode(buffer)) as unknown;
	}
	async text(): Promise<string> {
		const buffer = this.raw ?? (await this.arrayBuffer());
		return new TextDecoder().decode(buffer);
	}
	async arrayBuffer(): Promise<ArrayBuffer> {
		if (this.raw) return this.raw;
		if (!this.body) return new ArrayBuffer(0);
		return new Response(this.body).arrayBuffer();
	}
}

export function createS3Bucket(config: S3Config): ObjectBucket {
	const client = new AwsClient({
		accessKeyId: config.accessKeyId,
		secretAccessKey: config.secretAccessKey,
		sessionToken: config.sessionToken,
		region: config.region,
		service: 's3',
		retries: 0,
	});

	function signedFetch(url: string, init: RequestInit, timeoutMs = 120_000): Promise<Response> {
		return client.fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
	}

	function urlFor(key: string, query?: Record<string, string>): string {
		let base: string;
		if (config.endpoint) {
			const endpoint = config.endpoint.replace(/\/$/, '');
			if (config.pathStyle) {
				base = `${endpoint}/${config.bucket}`;
			} else {
				const parsed = new URL(endpoint);
				parsed.hostname = `${config.bucket}.${parsed.hostname}`;
				base = parsed.toString().replace(/\/$/, '');
			}
		} else if (config.pathStyle) {
			base = `https://s3.${config.region}.amazonaws.com/${config.bucket}`;
		} else {
			base = `https://${config.bucket}.s3.${config.region}.amazonaws.com`;
		}
		const url = new URL(key === '' ? `${base}/` : `${base}/${encodeKey(key)}`);
		if (query) {
			for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
		}
		return url.toString();
	}

	function headFrom(key: string, headers: Headers, sizeOverride?: number): StoredObjectHead {
		const metadata: Record<string, string> = {};
		headers.forEach((value, name) => {
			if (name.startsWith('x-amz-meta-')) metadata[name.slice('x-amz-meta-'.length)] = value;
		});
		return {
			key,
			size: sizeOverride ?? Number(headers.get('content-length') ?? 0),
			etag: headers.get('etag') ?? '',
			uploaded: new Date(headers.get('last-modified') ?? Date.now()),
			httpMetadata: { contentType: headers.get('content-type') ?? undefined },
			customMetadata: Object.keys(metadata).length > 0 ? metadata : undefined,
		};
	}

	async function mustOk(response: Response): Promise<Response> {
		if (!response.ok) throw new S3Error(response.status, await errorCode(response));
		return response;
	}

	const bucket: ObjectBucket = {
		async transferObject(kind, source, target, expectedVersion) {
			if (kind !== 'copy') return false;
			const current = await bucket.head(source);
			if (!current) throw new ApiError(404, 'FILE_NOT_FOUND', 'Source file not found');
			if (expectedVersion !== undefined && expectedVersion !== current.etag)
				throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The source file changed');
			// Larger copies use UploadPartCopy through the common transfer cursor. A compatible endpoint
			// may not implement CopyObject; only a definite unsupported response may fall back.
			if (current.size > 5 * 1024 ** 3) return false;
			if (await bucket.head(target)) throw new ApiError(409, 'PATH_CONFLICT', 'The destination already exists');
			const response = await signedFetch(
				urlFor(target),
				{
					method: 'PUT',
					headers: {
						'x-amz-copy-source': `/${config.bucket}/${encodeKey(source)}`,
						'x-amz-copy-source-if-match': current.etag,
					},
				},
				30 * 60_000,
			);
			if (response.status === 405 || response.status === 501) {
				await response.body?.cancel();
				return false;
			}
			if (response.status === 412) {
				await response.body?.cancel();
				throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The source file changed');
			}
			await mustOk(response);
			// CopyObject can report a failure in a successful HTTP response.
			const result = xml.parse(await xmlText(response)) as { CopyObjectResult?: { ETag?: unknown }; Error?: unknown };
			if (result.Error || !asText(result.CopyObjectResult?.ETag))
				throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The copy could not be verified; check the destination before retrying');
			return true;
		},
		async copyPart(source, target, uploadId, partNumber, offset, length, expectedVersion) {
			const headers = new Headers({
				'x-amz-copy-source': `/${config.bucket}/${encodeKey(source)}`,
				'x-amz-copy-source-range': `bytes=${offset}-${offset + length - 1}`,
			});
			if (expectedVersion) headers.set('x-amz-copy-source-if-match', expectedVersion);
			const response = await signedFetch(
				urlFor(target, { uploadId, partNumber: String(partNumber) }),
				{ method: 'PUT', headers },
				30 * 60_000,
			);
			if (response.status === 405 || response.status === 501) {
				await response.body?.cancel();
				throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'This S3 endpoint does not implement UploadPartCopy');
			}
			if (response.status === 412) {
				await response.body?.cancel();
				throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The source file changed');
			}
			await mustOk(response);
			const result = xml.parse(await xmlText(response)) as { CopyPartResult?: { ETag?: unknown }; Error?: unknown };
			const etag = asText(result.CopyPartResult?.ETag);
			if (result.Error || !etag) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The S3 copy part could not be verified');
			return { partNumber, etag };
		},
		async head(key) {
			const response = await signedFetch(urlFor(key), { method: 'HEAD' });
			if (response.status === 404) return null;
			await mustOk(response);
			return headFrom(key, response.headers);
		},

		async get(key, options) {
			const headers = new Headers();
			const range = options?.range;
			if (range) {
				if ('suffix' in range) headers.set('Range', `bytes=-${range.suffix}`);
				else if (range.length !== undefined) headers.set('Range', `bytes=${range.offset}-${range.offset + range.length - 1}`);
				else headers.set('Range', `bytes=${range.offset}-`);
			}
			const response = await signedFetch(urlFor(key), { method: 'GET', headers });
			if (response.status === 404) return null;
			// A 416 to a range this adapter asked for means the object no longer has that range:
			// the same conflict the WebDAV driver and the R2 read path report, never an internal error.
			if (range && response.status === 416) {
				await response.body?.cancel().catch(() => undefined);
				throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed while it was being read; please retry');
			}
			await mustOk(response);
			let size = Number(response.headers.get('content-length') ?? 0);
			let rangeIgnored = false;
			if (range) {
				const contentRange = response.headers.get('content-range');
				if (response.status === 206) {
					// A partial answer is believed only when its Content-Range is exactly the range
					// that was asked for: a shifted or shortened window means the object changed
					// under the read (or the service is not honouring ranges), and dressing either
					// up as the requested bytes would corrupt copies and downloads.
					if (!contentRange) throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed while it was being read; please retry');
					const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
					if (!match) throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed while it was being read; please retry');
					const start = Number(match[1]);
					const end = Number(match[2]);
					const total = Number(match[3]);
					let expectStart: number;
					let expectEnd: number;
					if ('suffix' in range) {
						expectStart = Math.max(0, total - range.suffix);
						expectEnd = total - 1;
					} else if (range.length !== undefined) {
						expectStart = range.offset;
						expectEnd = range.offset + range.length - 1;
					} else {
						expectStart = range.offset;
						expectEnd = total - 1;
					}
					if (start !== expectStart || end !== expectEnd)
						throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed while it was being read; please retry');
					size = total;
				} else {
					rangeIgnored = true;
				}
			}
			const object = new S3Object(
				key,
				size,
				response.headers.get('etag') ?? '',
				new Date(response.headers.get('last-modified') ?? Date.now()),
				{ contentType: response.headers.get('content-type') ?? undefined },
			);
			object.body = response.body;
			if (rangeIgnored) object.rangeIgnored = true;
			return object;
		},

		async put(key, value, options: ObjectPutOptions = {}) {
			const headers = new Headers();
			if (options.httpMetadata?.contentType) headers.set('Content-Type', options.httpMetadata.contentType);
			for (const [name, metaValue] of Object.entries(options.customMetadata ?? {})) {
				headers.set(`x-amz-meta-${name}`, metaValue);
			}
			if (options.onlyIf instanceof Headers) {
				const noneMatch = options.onlyIf.get('If-None-Match');
				const match = options.onlyIf.get('If-Match');
				if (noneMatch) headers.set('If-None-Match', noneMatch);
				if (match) headers.set('If-Match', match);
			} else if (options.onlyIf) {
				headers.set('If-Match', options.onlyIf.etagMatches);
			}
			const body = value === null ? undefined : value;
			if (body instanceof ReadableStream && options.contentLength !== undefined) {
				headers.set('Content-Length', String(options.contentLength));
				headers.set('x-amz-content-sha256', 'UNSIGNED-PAYLOAD');
			}
			const response = await signedFetch(
				urlFor(key),
				{
					method: 'PUT',
					headers,
					body: body as BodyInit | undefined,
					duplex: body instanceof ReadableStream ? 'half' : undefined,
				} as RequestInit,
				body instanceof ReadableStream ? 30 * 60_000 : 120_000,
			);
			if (response.status === 412) return null;
			await mustOk(response);
			await response.body?.cancel().catch(() => undefined);
			// The result is built from the PUT response itself: a follow-up HEAD costs a round trip
			// and, on an eventually consistent service, could report a successful write as a conflict.
			// Only a streamed body has an unknown size and still needs the HEAD.
			const etag = response.headers.get('etag');
			const knownSize =
				value === null
					? 0
					: typeof value === 'string'
						? new TextEncoder().encode(value).byteLength
						: value instanceof ArrayBuffer || value instanceof Uint8Array
							? value.byteLength
							: null;
			if (etag && knownSize !== null) {
				return {
					key,
					size: knownSize,
					etag,
					uploaded: new Date(),
					httpMetadata: options.httpMetadata?.contentType ? { contentType: options.httpMetadata.contentType } : undefined,
					customMetadata: options.customMetadata,
				};
			}
			return bucket.head(key);
		},

		async deleteIfVersion(key, etag) {
			const response = await signedFetch(urlFor(key), { method: 'DELETE', headers: { 'If-Match': etag } });
			if (response.status === 412 || response.status === 404) {
				await response.body?.cancel().catch(() => undefined);
				return false;
			}
			await mustOk(response);
			await response.body?.cancel().catch(() => undefined);
			return true;
		},

		async delete(keys) {
			const list = Array.isArray(keys) ? keys : [keys];
			if (list.length === 0) return;
			if (list.length === 1) {
				const response = await signedFetch(urlFor(list[0]), { method: 'DELETE' });
				await mustOk(response);
				await response.body?.cancel().catch(() => undefined);
				return;
			}
			const body = `<?xml version="1.0" encoding="UTF-8"?><Delete>${list
				.map((key) => `<Object><Key>${key.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</Key></Object>`)
				.join('')}<Quiet>true</Quiet></Delete>`;
			const response = await signedFetch(urlFor('', { delete: '' }), {
				method: 'POST',
				headers: { 'Content-Type': 'application/xml' },
				body,
			});
			await mustOk(response);
			const parsed = xml.parse(await xmlText(response)) as { DeleteResult?: { Error?: { Code?: unknown }[] } };
			const errors = parsed.DeleteResult?.Error ?? [];
			if (errors.length > 0) throw new S3Error(500, asText(errors[0].Code) || 'DeleteFailed');
		},

		async list(options): Promise<StoredObjectsPage> {
			const query: Record<string, string> = { 'list-type': '2', 'max-keys': String(options.limit ?? 1000) };
			if (options.prefix) query.prefix = options.prefix;
			if (options.delimiter) query.delimiter = options.delimiter;
			if (options.cursor) query['continuation-token'] = options.cursor;
			const response = await mustOk(await signedFetch(urlFor('', query), { method: 'GET' }));
			const parsed = xml.parse(await xmlText(response)) as {
				ListBucketResult?: {
					Contents?: { Key?: unknown; Size?: unknown; ETag?: unknown; LastModified?: unknown }[];
					CommonPrefixes?: { Prefix?: unknown }[];
					IsTruncated?: unknown;
					NextContinuationToken?: unknown;
				};
			};
			if (!parsed.ListBucketResult) throw new S3Error(502, 'InvalidListResponse');
			const result = parsed.ListBucketResult;
			const objects: StoredObjectHead[] = (result.Contents ?? []).map((item) => ({
				key: asText(item.Key),
				size: Number(item.Size ?? 0),
				etag: asText(item.ETag),
				uploaded: new Date(asText(item.LastModified) || Date.now()),
				httpMetadata: undefined,
			}));
			const delimitedPrefixes = (result.CommonPrefixes ?? []).map((item) => asText(item.Prefix)).filter(Boolean);
			const truncated = result.IsTruncated === true || result.IsTruncated === 'true';
			const cursor = asText(result.NextContinuationToken);
			// A truncated page without its continuation token would silently restart the listing
			// at page one for the caller - refuse instead of looping or dropping the tail.
			if (truncated && !cursor) throw new S3Error(502, 'MissingContinuationToken');
			return { objects, delimitedPrefixes, truncated, cursor };
		},

		async createMultipartUpload(key, options) {
			const headers = new Headers();
			if (options?.httpMetadata?.contentType) headers.set('Content-Type', options.httpMetadata.contentType);
			const response = await mustOk(await signedFetch(urlFor(key, { uploads: '' }), { method: 'POST', headers }));
			const parsed = xml.parse(await xmlText(response)) as { InitiateMultipartUploadResult?: { UploadId?: unknown } };
			const uploadId = asText(parsed.InitiateMultipartUploadResult?.UploadId);
			if (!uploadId) throw new S3Error(500, 'MissingUploadId');
			return multipart(key, uploadId, options?.createOnly === true);
		},

		resumeMultipartUpload(key, uploadId, options) {
			return multipart(key, uploadId, options?.createOnly === true);
		},
	};

	function multipart(key: string, uploadId: string, createOnly: boolean): StoredMultipartUpload {
		async function uploadPart(partNumber: number, value: ArrayBuffer | Uint8Array | string | ReadableStream, size?: number) {
			const streaming = value instanceof ReadableStream;
			const headers = new Headers();
			if (streaming) {
				if (size === undefined) throw new Error('A streamed S3 part requires a known length');
				headers.set('Content-Length', String(size));
				headers.set('x-amz-content-sha256', 'UNSIGNED-PAYLOAD');
			}
			const response = await signedFetch(
				urlFor(key, { partNumber: String(partNumber), uploadId }),
				{
					method: 'PUT',
					headers,
					body: value as BodyInit,
					...(streaming ? { duplex: 'half' } : {}),
				},
				streaming ? 30 * 60_000 : 120_000,
			);
			if (response.status === 413 || response.status === 507) {
				await response.body?.cancel().catch(() => undefined);
				throw new ApiError(413, 'STORAGE_UPLOAD_REJECTED', 'The S3 destination refused the upload; check its upload size limit and quota');
			}
			await mustOk(response);
			await response.body?.cancel().catch(() => undefined);
			return { partNumber, etag: response.headers.get('etag') ?? '' };
		}
		return {
			uploadId,
			uploadPart: (partNumber, value) => uploadPart(partNumber, value),
			uploadPartSized: (partNumber, body, size) => uploadPart(partNumber, body, size),
			async complete(parts) {
				const body = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${parts
					.map(
						(part) =>
							`<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${part.etag.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</ETag></Part>`,
					)
					.join('')}</CompleteMultipartUpload>`;
				const response = await mustOk(
					await signedFetch(urlFor(key, { uploadId }), {
						method: 'POST',
						headers: { 'Content-Type': 'application/xml', ...(createOnly ? { 'If-None-Match': '*' } : {}) },
						body,
					}),
				);
				const text = await xmlText(response);
				// S3 can answer a completed-looking 200 that carries an error document
				if (text.includes('<Error>')) {
					const parsed = xml.parse(text) as { Error?: { Code?: unknown } | { Code?: unknown }[] };
					const error = Array.isArray(parsed.Error) ? parsed.Error[0] : parsed.Error;
					throw new S3Error(500, asText(error?.Code) || 'CompleteFailed');
				}
			},
			async abort() {
				const response = await signedFetch(urlFor(key, { uploadId }), { method: 'DELETE' });
				// Aborting an upload that no longer exists (NoSuchUpload, surfaced as 404)
				// has already reached the desired end state - it is not a failure, or a
				// terminal record could never finish cleaning up
				if (response.status === 404) {
					await response.body?.cancel().catch(() => undefined);
					return;
				}
				await mustOk(response);
				await response.body?.cancel().catch(() => undefined);
			},
		};
	}

	return bucket;
}
