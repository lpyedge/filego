import { ApiError } from '../errors';
import { LIMITS } from '../limits';
import { statPath, headFile } from './browse';
import type { DataStore, DeleteResult } from './model';
import { fileObjectKey, directoryMarkerKey } from './paths';

export async function checkParents(store: DataStore, path: string): Promise<void> {
	const segments = path.split('/');
	for (let i = 1; i < segments.length; i++) {
		if (await headFile(store, segments.slice(0, i).join('/'))) throw new ApiError(409, 'PATH_CONFLICT', 'A parent path is a file');
	}
}

export async function createDirectory(store: DataStore, path: string): Promise<void> {
	if (!path) throw new ApiError(400, 'INVALID_PATH', 'The root directory already exists');
	await checkParents(store, path);
	const entry = await statPath(store, path);
	if (entry?.kind === 'file') throw new ApiError(409, 'PATH_CONFLICT', 'A file already exists at this path');
	if (entry?.kind === 'directory') return;
	const stored = await store.bucket.put(directoryMarkerKey(store, path), '', {
		httpMetadata: { contentType: 'application/x-directory' },
		onlyIf: new Headers({ 'If-None-Match': '*' }),
	});
	if (!stored) throw new ApiError(409, 'PATH_CONFLICT', 'The destination already exists');
}

export async function deletePath(
	store: DataStore,
	path: string,
	options: { expectedVersion?: string; recursive?: boolean },
): Promise<DeleteResult> {
	if (!path) throw new ApiError(400, 'INVALID_PATH', 'The root directory cannot be deleted');
	const entry = await statPath(store, path);
	if (!entry) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
	if (entry.kind === 'file') {
		const key = fileObjectKey(store, path);
		if (options.expectedVersion !== undefined) {
			if (entry.version !== options.expectedVersion) throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed since it was read');
			if (store.bucket.deleteIfVersion) {
				if (!(await store.bucket.deleteIfVersion(key, options.expectedVersion)))
					throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed since it was read');
				return { path, kind: 'file', removed: 1 };
			}
		}
		await store.bucket.delete(key);
		return { path, kind: 'file', removed: 1 };
	}
	const prefix = directoryMarkerKey(store, path);
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await store.bucket.list({ prefix, cursor, limit: 1000 });
		keys.push(...page.objects.map((object) => object.key));
		if (keys.length > LIMITS.maxRecursiveEntries)
			throw new ApiError(413, 'DIRECTORY_TOO_LARGE', 'This directory is too large for one delete operation');
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	if (!options.recursive && keys.some((key) => key !== prefix))
		throw new ApiError(409, 'DIRECTORY_NOT_EMPTY', 'The directory is not empty');
	for (let i = 0; i < keys.length; i += 1000) await store.bucket.delete(keys.slice(i, i + 1000));
	return { path, kind: 'directory', removed: keys.length };
}
