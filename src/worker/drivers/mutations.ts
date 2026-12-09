import { ApiError } from '../errors';
import { createDirectory, deletePath } from '../files/write';
import { headFile, statPath } from '../files/browse';
import { fileObjectKey, validatePath } from '../files/paths';
import type { DeleteResult } from '../files/model';
import { requireWritable, type ResolvedStorage } from '../storages';

export interface MutationDriver {
	mkdir(path: string): Promise<void>;
	delete(path: string, options: { expectedVersion?: string; recursive?: boolean }): Promise<DeleteResult>;
	saveText(path: string, expectedVersion: string, content: string | Uint8Array): Promise<{ etag: string; size: number }>;
}

export function mutationDriver(resolved: ResolvedStorage): MutationDriver {
	const { info, store, driver: remote } = resolved;
	const writable = (path: string) => {
		requireWritable(info);
		validatePath(path);
	};
	const objectStore = () => {
		if (!store) throw new ApiError(503, 'STORAGE_UNAVAILABLE', 'This storage is not available');
		return store;
	};
	return {
		async mkdir(path) {
			writable(path);
			if (remote) await remote.mkdir(path);
			else await createDirectory(objectStore(), path);
		},
		async delete(path, options) {
			writable(path);
			if (!remote) return deletePath(objectStore(), path, options);
			const entry = await remote.stat(path);
			if (!entry) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
			if (entry.kind === 'file') {
				if (options.expectedVersion !== undefined && entry.version !== options.expectedVersion)
					throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed since it was read');
				await remote.removeFile(path, options.expectedVersion);
				return { path, kind: 'file', removed: 1 };
			}
			const keys = await remote.listTreeKeys(path);
			if (!options.recursive && keys.length) throw new ApiError(409, 'DIRECTORY_NOT_EMPTY', 'The directory is not empty');
			await remote.removeTree(path, keys);
			return { path, kind: 'directory', removed: keys.length + 1 };
		},
		async saveText(path, expectedVersion, content) {
			writable(path);
			if (!store || !info.capabilities.conditionalWrite)
				throw new ApiError(501, 'CAPABILITY_NOT_SUPPORTED', 'This storage does not support version-checked writes');
			const entry = await statPath(store, path);
			if (!entry) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
			if (entry.kind !== 'file') throw new ApiError(400, 'INVALID_PATH', 'Only files can be overwritten');
			const current = await headFile(store, path);
			if (!current) throw new ApiError(404, 'FILE_NOT_FOUND', 'File not found');
			const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
			const stored = await store.bucket.put(fileObjectKey(store, path), bytes, {
				httpMetadata: { contentType: current.mimeType ?? 'text/plain' },
				onlyIf: { etagMatches: expectedVersion },
				plainData: true,
			});
			if (!stored) throw new ApiError(409, 'FILE_VERSION_CHANGED', 'The file changed since it was read');
			return stored;
		},
	};
}
