/**
 * WebDAV driver: the file-manager operations for a WebDAV storage, over fetch with a small
 * bounded XML parser. Deliberately conservative, per the storage's declared capabilities:
 * - Listings are PROPFIND Depth:1 only; paging is an offset over the sorted listing (a WebDAV
 *   server has no listing cursor, and none is faked at the protocol level - the offset is this
 *   driver's own page token over one fresh listing per page).
 * - Reads send a Range only for an explicit satisfiable range and believe a 206 only when its
 *   Content-Range matches; a 200 answer is returned as a full read, never dressed up as a range.
 * - Writes use create-only PUT. Large uploads are assembled in private temporary storage and sent
 *   as a whole PUT. Explicit replacement writes a temporary sibling and uses MOVE with Overwrite: T.
 * - COPY/MOVE use Overwrite: F for ordinary transfers; 412 indicates a destination conflict, and 405/501
 *   (not offered) makes the caller fall back to a streamed copy.
 * - hrefs in a PROPFIND answer are believed only when they stay under the configured endpoint and
 *   root; anything else is skipped, and a response is size- and entry-bounded before parsing.
 */
import { XMLParser } from 'fast-xml-parser';
import { ApiError } from './errors';
import type { FileEntry, FilePage, FileRead, RangeResult } from './files/model';
import { LIMITS } from './limits';
import { validatePath } from './files/paths';
import { sendSizedStream } from './storage/stream';
import type { FileDriver, WebDavDriverConfig } from './files/model';

const MAX_PROPFIND_BYTES = 4 * 1024 * 1024;
const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8" ?>
<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getetag/><getlastmodified/><getcontenttype/></prop></propfind>`;

const xml = new XMLParser({
	ignoreAttributes: true,
	// Only the five predefined XML entities are expanded (hrefs legitimately contain &amp;);
	// fast-xml-parser never resolves external or DTD-defined entities, so there is no XXE surface
	processEntities: true,
	removeNSPrefix: true,
	isArray: (name) => name === 'response' || name === 'propstat',
});

function base64(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function unavailable(message: string): ApiError {
	return new ApiError(503, 'STORAGE_UNAVAILABLE', message);
}

interface DavEntry {
	path: string;
	isDirectory: boolean;
	size?: number;
	etag?: string;
	modified?: string;
	contentType?: string;
}

export class WebDavDriverImpl implements FileDriver {
	private readonly baseUrl: string;
	private readonly basePath: string;
	private readonly encodedRoot: string;
	private readonly authorization: string | null;

	constructor(private readonly config: WebDavDriverConfig) {
		const endpoint = config.endpoint.endsWith('/') ? config.endpoint : `${config.endpoint}/`;
		this.baseUrl = endpoint;
		this.encodedRoot = config.root.split('/').map(encodeURIComponent).join('/');
		this.basePath = `${new URL(endpoint).pathname}${this.encodedRoot}`;
		if (config.token) {
			this.authorization = `Bearer ${config.token}`;
		} else if (config.username && config.password) {
			this.authorization = `Basic ${base64(new TextEncoder().encode(`${config.username}:${config.password}`))}`;
		} else {
			this.authorization = null;
		}
	}

	private urlFor(path: string, isDirectory: boolean): string {
		const segments = path === '' ? [] : path.split('/').map((segment) => encodeURIComponent(segment));
		let url = this.baseUrl + this.encodedRoot + segments.join('/');
		if (isDirectory && !url.endsWith('/')) url += '/';
		return url;
	}

	/** Maps a PROPFIND href back to a logical path, or null when it leaves the configured base. */
	private hrefToPath(href: string): string | null {
		let pathname: string;
		try {
			if (href.startsWith('http://') || href.startsWith('https://')) {
				const url = new URL(href);
				if (url.origin !== new URL(this.baseUrl).origin) return null;
				pathname = url.pathname;
			} else if (href.startsWith('/')) {
				pathname = href;
			} else {
				return null;
			}
		} catch {
			return null;
		}
		if (!pathname.startsWith(this.basePath)) return null;
		const rest = pathname.slice(this.basePath.length).replace(/\/$/, '');
		if (rest === '') return '';
		const segments: string[] = [];
		for (const raw of rest.split('/')) {
			let segment: string;
			try {
				segment = decodeURIComponent(raw);
			} catch {
				return null;
			}
			if (segment === '..' || segment === '.' || segment.includes('/')) return null;
			segments.push(segment);
		}
		return segments.join('/');
	}

	private async request(
		method: string,
		path: string,
		options: { directory?: boolean; headers?: Record<string, string>; body?: string | ReadableStream | null; timeoutMs?: number } = {},
	): Promise<Response> {
		// Sizes are verified against Content-Length downstream. Node's fetch advertises gzip
		// automatically and reports the compressed length while streaming decompressed bytes,
		// so every WebDAV request pins identity encoding unless the caller opts out.
		const headers: Record<string, string> = { 'Accept-Encoding': 'identity', ...(options.headers ?? {}) };
		if (this.authorization) headers.Authorization = this.authorization;
		let response: Response;
		try {
			const init: RequestInit & { duplex?: string } = {
				method,
				headers,
				body: options.body ?? null,
				redirect: 'manual',
				signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
			};
			// Node's fetch requires an explicit duplex for streamed bodies; workerd accepts it too
			if (options.body instanceof ReadableStream) init.duplex = 'half';
			response = await fetch(this.urlFor(path, options.directory ?? false), init);
		} catch {
			throw unavailable('The WebDAV storage could not be reached');
		}
		if (response.status === 401 || response.status === 403) {
			throw unavailable('The WebDAV storage refused the configured credentials');
		}
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel().catch(() => undefined);
			throw unavailable('The WebDAV storage redirected the authenticated request');
		}
		if (
			response.status >= 500 &&
			!(method === 'PUT' && response.status === 507) &&
			!(['COPY', 'MOVE'].includes(method) && response.status === 501)
		) {
			throw unavailable('The WebDAV storage answered with a server error');
		}
		return response;
	}

	private async propfind(path: string, depth: '0' | '1'): Promise<DavEntry[]> {
		// No trailing slash even for collections: a file addressed with one is a different
		// resource to strict servers, and collections answer PROPFIND either way
		const response = await this.request('PROPFIND', path, {
			directory: false,
			headers: { Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' },
			body: PROPFIND_BODY,
		});
		if (response.status === 404) return [];
		if (response.status !== 207) {
			throw unavailable(`The WebDAV storage answered PROPFIND with ${response.status}`);
		}
		const declared = Number(response.headers.get('Content-Length') ?? 0);
		if (declared > MAX_PROPFIND_BYTES) throw unavailable('The WebDAV listing is too large');
		// The cap is enforced while the body streams in: a chunked response carries no declared
		// length, and buffering it whole before checking would defeat the limit entirely
		let text = '';
		if (response.body) {
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let received = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				received += value?.byteLength ?? 0;
				if (received > MAX_PROPFIND_BYTES) {
					await reader.cancel().catch(() => undefined);
					throw unavailable('The WebDAV listing is too large');
				}
				text += decoder.decode(value, { stream: true });
			}
			text += decoder.decode();
		}
		let parsed: { multistatus?: { response?: unknown } };
		try {
			parsed = xml.parse(text) as typeof parsed;
		} catch {
			throw unavailable('The WebDAV storage answered with invalid XML');
		}
		const responses = (parsed.multistatus?.response ?? []) as Record<string, unknown>[];
		if (responses.length > LIMITS.maxRecursiveEntries + LIMITS.maxListEntries) {
			throw unavailable('The WebDAV listing has too many entries');
		}
		const entries: DavEntry[] = [];
		for (const item of responses) {
			const href = typeof item.href === 'string' ? item.href : '';
			const logical = this.hrefToPath(href);
			if (logical === null) continue;
			const propstats = (item.propstat ?? []) as Record<string, unknown>[];
			const ok = propstats.find((propstat) => String(propstat.status ?? '').includes(' 200 ')) ?? propstats[0];
			const prop = (ok?.prop ?? {}) as Record<string, unknown>;
			const resourceType = prop.resourcetype;
			const isDirectory = typeof resourceType === 'object' && resourceType !== null && 'collection' in resourceType;
			const length = Number(prop.getcontentlength);
			entries.push({
				path: logical,
				isDirectory,
				size: Number.isFinite(length) && !isDirectory ? length : undefined,
				etag: typeof prop.getetag === 'string' ? prop.getetag : undefined,
				modified: typeof prop.getlastmodified === 'string' ? prop.getlastmodified : undefined,
				contentType: typeof prop.getcontenttype === 'string' ? prop.getcontenttype : undefined,
			});
		}
		return entries;
	}

	private toFileEntry(entry: DavEntry): FileEntry {
		const name = entry.path === '' ? '' : (entry.path.split('/').pop() as string);
		return {
			path: entry.path,
			name,
			kind: entry.isDirectory ? 'directory' : 'file',
			size: entry.isDirectory ? undefined : entry.size,
			modifiedAt: entry.modified ? new Date(entry.modified).toISOString() : undefined,
			mimeType: entry.isDirectory ? undefined : entry.contentType,
			version: entry.etag,
		};
	}

	async list(path: string, cursor?: string, limit?: number): Promise<FilePage> {
		const entries = await this.propfind(path, '1');
		const childPrefix = path === '' ? '' : `${path}/`;
		const children = entries
			.filter((entry) => entry.path !== path && entry.path.startsWith(childPrefix) && !entry.path.slice(childPrefix.length).includes('/'))
			.map((entry) => this.toFileEntry(entry))
			.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		let offset = 0;
		if (cursor !== undefined) {
			offset = Number(cursor);
			if (!Number.isInteger(offset) || offset < 0 || offset > children.length) {
				throw new ApiError(400, 'INVALID_CURSOR', 'Invalid listing cursor');
			}
		}
		const pageSize = Math.min(Math.max(limit ?? 100, 1), LIMITS.maxListEntries);
		const page = children.slice(offset, offset + pageSize);
		const next = offset + page.length;
		return { entries: page, cursor: next < children.length ? String(next) : null };
	}

	async stat(path: string): Promise<FileEntry | null> {
		if (path === '') {
			const entries = await this.propfind('', '0');
			const root = entries.find((entry) => entry.path === '');
			return root ? this.toFileEntry(root) : { path: '', name: '', kind: 'directory' };
		}
		const entries = await this.propfind(path, '0');
		const found = entries.find((entry) => entry.path === path);
		return found ? this.toFileEntry(found) : null;
	}

	async head(path: string): Promise<FileEntry | null> {
		return this.stat(path);
	}

	async read(path: string, range: RangeResult): Promise<FileRead | null> {
		const headers: Record<string, string> = {};
		if (range.kind === 'range') {
			headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
		}
		const response = await this.request('GET', path, { headers });
		if (response.status === 404) return null;
		if (range.kind === 'range' && response.status === 416) {
			throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed while it was being read');
		}
		if (response.status === 206 && range.kind === 'range') {
			const contentRange = response.headers.get('Content-Range') ?? '';
			const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
			if (!match || Number(match[1]) !== range.offset || Number(match[2]) !== range.offset + range.length - 1) {
				throw unavailable('The WebDAV storage answered a range request with a mismatched range');
			}
			return {
				body: response.body,
				size: Number(match[3]),
				version: response.headers.get('ETag') ?? undefined,
				mimeType: response.headers.get('Content-Type') ?? undefined,
				range: { offset: Number(match[1]), length: Number(match[2]) - Number(match[1]) + 1 },
			};
		}
		if (response.status !== 200) {
			throw unavailable(`The WebDAV storage answered a read with ${response.status}`);
		}
		// A 200 to a range request is a full read; it is returned as one, never as a fake range.
		// A missing Content-Length (chunked transfer) is unknown length, not zero: fall back to
		// the PROPFIND size instead of reporting a 0-byte file with a body attached
		const rawLength = response.headers.get('Content-Length');
		const length = rawLength === null ? NaN : Number(rawLength);
		const entry = Number.isFinite(length) ? null : await this.stat(path);
		return {
			body: response.body,
			size: Number.isFinite(length) ? length : (entry?.size ?? 0),
			version: response.headers.get('ETag') ?? undefined,
			mimeType: response.headers.get('Content-Type') ?? undefined,
		};
	}

	async mkdir(path: string): Promise<void> {
		// Idempotent like the object-store driver: an existing directory is
		// accepted, only a file at the path conflicts.
		const existing = await this.stat(path);
		if (existing) {
			if (existing.kind !== 'directory') throw new ApiError(409, 'PATH_CONFLICT', 'A file or directory already exists at this path');
			return;
		}
		const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
		if (parent !== '') {
			const parentEntry = await this.stat(parent);
			if (!parentEntry) throw new ApiError(404, 'FILE_NOT_FOUND', 'The parent directory does not exist');
			if (parentEntry.kind !== 'directory') throw new ApiError(409, 'PATH_CONFLICT', 'The parent path is a file');
		}
		const response = await this.request('MKCOL', path, { directory: true });
		if (response.status === 405) throw new ApiError(409, 'PATH_CONFLICT', 'A file or directory already exists at this path');
		if (response.status === 409) throw new ApiError(404, 'FILE_NOT_FOUND', 'The parent directory does not exist');
		if (response.status !== 201 && response.status !== 200 && response.status !== 204) {
			throw unavailable(`The WebDAV storage answered MKCOL with ${response.status}`);
		}
	}

	async removeFile(path: string, expectedVersion?: string): Promise<void> {
		const headers: Record<string, string> = {};
		if (expectedVersion) {
			// Verified against Rclone: If-Match on DELETE is not honoured by every server, so the
			// version is compared here first; the header still goes out for servers that enforce it
			const current = await this.stat(path);
			if (!current || current.version === undefined || current.version !== expectedVersion) {
				throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed since it was read');
			}
			headers['If-Match'] = expectedVersion;
		}
		const response = await this.request('DELETE', path, { headers });
		if (response.status === 412) {
			throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed since it was read');
		}
		if (response.status !== 200 && response.status !== 204 && response.status !== 404) {
			throw unavailable(`The WebDAV storage answered DELETE with ${response.status}`);
		}
	}

	async listTreeKeys(path: string): Promise<string[]> {
		const keys = new Set<string>();
		const visited = new Set<string>();
		const walk = async (directory: string): Promise<void> => {
			// A hostile or buggy server could answer with cyclic listings; never walk a directory twice
			if (visited.has(directory)) return;
			visited.add(directory);
			const entries = await this.propfind(directory, '1');
			for (const entry of entries) {
				if (entry.path === directory) continue;
				// Only strict descendants of the walked root belong to its tree (the root itself is
				// deleted by removeTree, and a sub-listing that names the root again is a parent link)
				if (path !== '' && !entry.path.startsWith(`${path}/`)) continue;
				keys.add(entry.path);
				if (keys.size > LIMITS.maxRecursiveEntries) {
					throw new ApiError(413, 'DIRECTORY_TOO_LARGE', 'This directory is too large for one delete operation');
				}
				if (entry.isDirectory) await walk(entry.path);
			}
		};
		await walk(path);
		return [...keys];
	}

	async removeTree(path: string, keys: string[]): Promise<void> {
		const deepestFirst = [...keys].sort((a, b) => b.split('/').length - a.split('/').length);
		for (const key of deepestFirst) {
			await this.removeFile(key);
		}
		const response = await this.request('DELETE', path, { directory: true });
		if (response.status !== 200 && response.status !== 204 && response.status !== 404) {
			throw unavailable(`The WebDAV storage answered DELETE with ${response.status}`);
		}
	}

	async writeNew(path: string, body: ReadableStream | null, contentType?: string, expectedSize?: number): Promise<{ size: number }> {
		// Create-only is enforced by a pre-check as well as the conditional header: servers that
		// silently ignore If-None-Match (verified against Rclone) would otherwise overwrite. A race
		// remains on such servers - the configuration guidance covers verifying this per server.
		const existing = await this.stat(path);
		if (existing) throw new ApiError(409, 'PATH_CONFLICT', 'A different file already exists at the destination');
		const headers: Record<string, string> = { 'If-None-Match': '*' };
		if (contentType) headers['Content-Type'] = contentType;
		const put = async (payload: ReadableStream | null) => {
			const response = await this.request('PUT', path, { headers, body: payload, timeoutMs: 30 * 60_000 });
			if (response.status === 412) throw new ApiError(409, 'PATH_CONFLICT', 'A different file already exists at the destination');
			if (response.status === 409) throw new ApiError(404, 'FILE_NOT_FOUND', 'The destination directory does not exist');
			if ([411, 413, 415, 507].includes(response.status)) {
				await response.body?.cancel().catch(() => undefined);
				throw new ApiError(
					413,
					'STORAGE_UPLOAD_REJECTED',
					'The destination refused the upload; check its size limit, quota and proxy settings',
				);
			}
			if (![200, 201, 204].includes(response.status)) throw unavailable(`The WebDAV storage answered PUT with ${response.status}`);
			await response.body?.cancel().catch(() => undefined);
		};
		if (expectedSize !== undefined) {
			headers['Content-Length'] = String(expectedSize);
			if (expectedSize === 0) {
				await body?.cancel();
				await put(null);
			} else {
				if (!body) throw unavailable('The staged body is missing');
				await sendSizedStream(body, expectedSize, put);
			}
			return { size: expectedSize };
		}
		let size = 0;
		let payload: ReadableStream | null = null;
		if (body) {
			const counter = new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					size += chunk.byteLength;
					controller.enqueue(chunk);
				},
			});
			payload = body.pipeThrough(counter);
		} else {
			size = 0;
		}
		await put(payload);
		return { size };
	}

	async replaceFile(path: string, body: ReadableStream | null, contentType: string | undefined, size: number): Promise<void> {
		const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
		const temporary = validatePath(`${parent}.filego-replace-${crypto.randomUUID()}`);
		try {
			await this.writeNew(temporary, body, contentType, size);
			const staged = await this.stat(temporary);
			if (staged?.kind !== 'file' || staged.size !== size) throw unavailable('The staged replacement could not be verified');
			if ((await this.stat(path))?.kind === 'directory') throw new ApiError(409, 'PATH_CONFLICT', 'The destination is a directory');
			const response = await this.request('MOVE', temporary, {
				headers: { Destination: this.urlFor(path, false), Overwrite: 'T' },
				timeoutMs: 30 * 60_000,
			});
			await response.body?.cancel().catch(() => undefined);
			if (response.status === 405 || response.status === 501)
				throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'The server does not support replacement by MOVE');
			if (![200, 201, 204].includes(response.status))
				throw unavailable(`The WebDAV storage answered MOVE with ${response.status}; inspect the destination`);
		} finally {
			// Only the unique staging path is eligible for cleanup, never the destination.
			await this.removeFile(temporary).catch(() => undefined);
		}
	}

	async moveDirectory(source: string, target: string): Promise<boolean> {
		if (await this.stat(target)) throw new ApiError(409, 'PATH_CONFLICT', 'The destination already exists');
		const current = await this.stat(source);
		if (current?.kind !== 'directory') throw new ApiError(404, 'FILE_NOT_FOUND', 'Source directory not found');
		const response = await this.request('MOVE', source, {
			directory: true,
			headers: { Destination: this.urlFor(target, true), Overwrite: 'F' },
			timeoutMs: 30 * 60_000,
		});
		await response.body?.cancel().catch(() => undefined);
		if (response.status === 405 || response.status === 501) return false;
		if (response.status === 412) throw new ApiError(409, 'PATH_CONFLICT', 'The destination already exists');
		if (![200, 201, 204].includes(response.status))
			throw unavailable(`The WebDAV storage answered MOVE with ${response.status}; check both paths before retrying`);
		return true;
	}

	async copyMove(kind: 'copy' | 'move', source: string, target: string, expectedVersion?: string): Promise<void> {
		// Same pre-check as writeNew: Overwrite: F alone is not honoured by every server
		const existing = await this.stat(target);
		if (existing) throw new ApiError(409, 'PATH_CONFLICT', 'A file or directory already exists at the destination');
		const headers: Record<string, string> = { Destination: this.urlFor(target, false), Overwrite: 'F' };
		if (expectedVersion !== undefined) {
			// RFC 4918 evaluates If-Match on COPY/MOVE against the source; servers that ignore it
			// (Rclone does) are covered by this pre-check, exactly as for DELETE
			const current = await this.stat(source);
			if (!current || current.version === undefined || current.version !== expectedVersion) {
				throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed since it was read');
			}
			headers['If-Match'] = expectedVersion;
		}
		const response = await this.request(kind === 'copy' ? 'COPY' : 'MOVE', source, { headers });
		if (response.status === 404) {
			throw new ApiError(404, 'FILE_NOT_FOUND', 'Source file not found');
		}
		// The method is not offered: nothing happened, and the caller falls back to a streamed copy
		if (response.status === 405 || response.status === 501) {
			throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', `The server does not support ${kind === 'copy' ? 'COPY' : 'MOVE'}`);
		}
		if (response.status === 412) {
			throw new ApiError(409, 'PATH_CONFLICT', 'A file or directory already exists at the destination');
		}
		if (response.status === 409) {
			throw new ApiError(404, 'FILE_NOT_FOUND', 'The destination directory does not exist');
		}
		if (response.status !== 201 && response.status !== 200 && response.status !== 204) {
			throw unavailable(`The WebDAV storage answered ${kind === 'copy' ? 'COPY' : 'MOVE'} with ${response.status}`);
		}
	}
}
