import { ApiError } from '../errors';
import { LIMITS } from '../limits';
import type { StoredObjectHead } from '../objectstore';
import { describeFailure } from '../utils';
import type { RangeResult, FileEntry, DataStore, FilePage, FileRead } from './model';
import { fileObjectKey, directoryMarkerKey } from './paths';

/**
 * Parses one Range header against a known size. A multi-range or a header this service does not
 * understand is ignored (the caller answers a full 200, never a fake 206); a well-formed range that
 * cannot be satisfied is a 416.
 */
export function parseRange(header: string | null, size: number): RangeResult {
	if (!header) return { kind: 'full' };
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return { kind: 'full' };
	const [, startText, endText] = match;
	if (startText === '' && endText === '') return { kind: 'full' };
	if (size === 0) return { kind: 'unsatisfiable' };
	if (startText === '') {
		const suffix = Number(endText);
		if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
		const length = Math.min(suffix, size);
		return { kind: 'range', offset: size - length, length };
	}
	const start = Number(startText);
	if (!Number.isSafeInteger(start) || start >= size) return { kind: 'unsatisfiable' };
	const end = endText === '' ? size - 1 : Math.min(Number(endText), size - 1);
	if (!Number.isSafeInteger(end) || end < start) return { kind: 'unsatisfiable' };
	return { kind: 'range', offset: start, length: end - start + 1 };
}

// --- Provider: list / stat / read ---
function entryFromObject(object: StoredObjectHead, path: string): FileEntry {
	return {
		path,
		name: path.split('/').pop() as string,
		kind: 'file',
		size: object.size,
		modifiedAt: object.uploaded.toISOString(),
		mimeType: object.httpMetadata?.contentType,
		version: object.etag,
	};
}

export async function listDirectory(store: DataStore, path: string, cursor?: string, limit?: number): Promise<FilePage> {
	const prefix = path === '' ? store.root : `${store.root}${path}/`;
	const pageSize = Math.min(Math.max(limit ?? 100, 1), LIMITS.maxListEntries);
	let page;
	try {
		page = await store.bucket.list({ prefix, delimiter: '/', cursor, limit: pageSize });
	} catch (error) {
		console.error('Listing failed:', describeFailure(error));
		// With a cursor, the only client-controlled input is at fault; without one the storage is
		if (cursor !== undefined) throw new ApiError(400, 'INVALID_CURSOR', 'Invalid listing cursor');
		throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'The storage could not be listed');
	}
	const entries: FileEntry[] = [];
	for (const prefixKey of page.delimitedPrefixes) {
		const name = prefixKey.slice(prefix.length).replace(/\/$/, '');
		if (name) entries.push({ path: path === '' ? name : `${path}/${name}`, name, kind: 'directory' });
	}
	for (const object of page.objects) {
		if (object.key === prefix) continue; // the directory's own marker
		const name = object.key.slice(prefix.length);
		if (name) entries.push(entryFromObject(object, path === '' ? name : `${path}/${name}`));
	}
	// Delimited prefixes carry no timestamp on their own: read each subdirectory's
	// marker for its display date. Best effort and concurrent; a missing marker
	// (implicitly created folders) simply leaves the date blank, never fails listing.
	await Promise.all(
		entries
			.filter((entry) => entry.kind === 'directory' && entry.modifiedAt === undefined)
			.map(async (entry) => {
				try {
					const marker = await store.bucket.head(directoryMarkerKey(store, entry.path));
					if (marker) entry.modifiedAt = marker.uploaded.toISOString();
				} catch {
					/* leave the date blank */
				}
			}),
	);
	entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1));
	return { entries, cursor: page.truncated ? (page.cursor ?? null) : null };
}

export async function statPath(store: DataStore, path: string): Promise<FileEntry | null> {
	if (path === '') {
		return { path: '', name: '', kind: 'directory' };
	}
	const object = await store.bucket.head(fileObjectKey(store, path));
	if (object) return entryFromObject(object, path);
	const marker = await store.bucket.head(directoryMarkerKey(store, path));
	if (marker) return { path, name: path.split('/').pop() as string, kind: 'directory', modifiedAt: marker.uploaded.toISOString() };
	const anyChild = await store.bucket.list({ prefix: directoryMarkerKey(store, path), limit: 1 });
	return anyChild.objects.length > 0 || anyChild.delimitedPrefixes.length > 0
		? { path, name: path.split('/').pop() as string, kind: 'directory' }
		: null;
}

/** Refuse a changed representation instead of sending inconsistent HTTP headers or a partial old range. */
export async function assertConsistentRead(head: FileEntry, read: FileRead, requested: RangeResult): Promise<void> {
	const wrongRange =
		read.range !== undefined &&
		(requested.kind !== 'range' ||
			read.range.offset !== requested.offset ||
			read.range.length !== requested.length ||
			read.range.offset + read.range.length > read.size);
	if (
		// A provider that cannot report a size up front (WebDAV without getcontentlength) must not
		// fail the read: the version and range checks still describe the bytes actually returned.
		(head.size !== undefined && head.size !== read.size) ||
		(head.version !== undefined && read.version !== undefined && head.version !== read.version) ||
		wrongRange
	) {
		await read.body?.cancel().catch(() => undefined);
		throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed while it was being read; please retry');
	}
}

/** Reads a file (or one range of it). The version returned is the version of the object actually read. */
export async function readFile(store: DataStore, path: string, range: RangeResult): Promise<FileRead | null> {
	const key = fileObjectKey(store, path);
	if (range.kind === 'range') {
		const object = await store.bucket.get(key, { range: { offset: range.offset, length: range.length } });
		if (!object) return null;
		if (object.rangeIgnored) {
			// The backend answered a full 200 to a range request: serve it whole, never as a fake 206
			return { body: object.body, size: object.size, version: object.etag, mimeType: object.httpMetadata?.contentType };
		}
		return { body: object.body, size: object.size, version: object.etag, mimeType: object.httpMetadata?.contentType, range };
	}
	const object = await store.bucket.get(key);
	if (!object) return null;
	return { body: object.body, size: object.size, version: object.etag, mimeType: object.httpMetadata?.contentType };
}

export async function headFile(store: DataStore, path: string): Promise<FileEntry | null> {
	const object = await store.bucket.head(fileObjectKey(store, path));
	return object ? entryFromObject(object, path) : null;
}
